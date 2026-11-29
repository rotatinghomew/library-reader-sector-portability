import {readFile} from 'node:fs/promises';
import {createJsonServer, httpError, listen} from '../lib/http.mjs';
import {signJwt, verifyJwt} from '../lib/jwt.mjs';
import {buildRegistry} from '../lib/registry.mjs';
import {pairwiseSubject} from '../lib/identity.mjs';
import {verifyProof} from '../lib/proofs.mjs';
import {HandoverStore} from '../lib/handover.mjs';
import {randomToken, nowSeconds, safeEqual} from '../lib/util.mjs';
import {call} from '../lib/http.mjs';

export async function createBroker({config, registrySource, trust, idpBase}) {
  const registry = buildRegistry(registrySource, config);
  const store = new HandoverStore();
  const loginSessions = new Map(); // nonce → {clientId, redirectUri, at}
  const authCodes = new Map(); // code → {clientId, person, subject, at}
  const serviceTokens = new Set(); // 中介调用旧应用内部接口时使用的一次性服务令牌

  function authenticateApp(req) {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) throw httpError(401, 'missing_token', '缺少访问令牌');
    let claims;
    try {
      claims = verifyJwt(header.slice(7), config.broker.masterKey);
    } catch (error) {
      throw httpError(401, 'invalid_token', error.message);
    }
    if (claims.typ !== 'app') throw httpError(403, 'wrong_token_type', '需要应用访问令牌');
    const client = registry.get(claims.client_id);
    const provided = req.headers['x-client-secret'];
    if (!client.secret || typeof provided !== 'string' || !safeEqual(provided, client.secret)) {
      throw httpError(401, 'client_auth_failed', '应用身份认证失败');
    }
    return {client, subject: claims.sub, person: claims.person, claims};
  }

  function idempotencyKey(req) {
    return req.headers['idempotency-key']?.toString().trim() || null;
  }

  const server = createJsonServer(async ({req, res, url, send}) => {
    // ---------- 发现与登记册（只公开三事实，不公开任何居民标识） ----------
    if (req.method === 'GET' && url.pathname === '/.well-known/federation') {
      return send(200, {
        issuer: 'reader-sector-broker',
        idp_issuer: config.idp.issuer,
        clients: registry.list().map(({secret, port, ...publicClient}) => publicClient),
      });
    }

    // ---------- 登录：应用把读者带到中介，中介再向街道身份服务要 Ed25519 回包 ----------
    if (req.method === 'POST' && url.pathname === '/login/start') {
      const {client_id: clientId, redirect_uri: redirectUri} = req.body ?? {};
      const client = registry.has(clientId) ? registry.get(clientId) : null;
      if (!client) throw httpError(400, 'unknown_client', '应用未登记');
      const nonce = randomToken(16);
      loginSessions.set(nonce, {clientId, redirectUri: redirectUri ?? null, expires_at: nowSeconds() + 600});
      const idpStart = await call(idpBase, 'POST', '/login/prepare', {
        body: {
          audience: clientId,
          nonce,
          redirect_uri: '/login/callback',
        },
      });
      return send(200, {
        login_url: `${idpBase}${idpStart.login_path}`,
        nonce,
      });
    }

    // 街道身份服务把回包送回中介（应用不能直接领取内部回包）。
    if (req.method === 'POST' && url.pathname === '/login/callback') {
      const envelope = req.body ?? {};
      const claims = verifyProof(trust, envelope);
      const session = loginSessions.get(claims.nonce);
      if (!session) throw httpError(400, 'unknown_nonce', '登录会话不存在或已过期');
      if (session.expires_at < nowSeconds()) {
        loginSessions.delete(claims.nonce);
        throw httpError(400, 'login_expired', '登录会话已过期，请重新发起');
      }
      if (claims.aud !== session.clientId) throw httpError(400, 'audience_mismatch', '回包接收方与办理应用不一致');
      loginSessions.delete(claims.nonce);
      const client = registry.get(session.clientId);
      const subject = pairwiseSubject(config.broker.masterKey, client.sector, claims.sub);
      const code = randomToken(24);
      authCodes.set(code, {
        clientId: session.clientId,
        person: claims.sub,
        subject,
        redirectUri: session.redirectUri,
        expires_at: nowSeconds() + 120,
      });
      if (session.redirectUri && session.redirectUri !== '/login/callback') {
        return send(200, {redirect_uri: session.redirectUri, code});
      }
      return send(200, {code});
    }

    // 应用后端用授权码换取成对标识访问令牌。
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const {grant_type: grantType, code, client_id: clientId, client_secret: clientSecret} = req.body ?? {};
      if (grantType !== 'authorization_code') throw httpError(400, 'unsupported_grant', '本地联调仅支持授权码模式');
      const client = registry.has(clientId) ? registry.get(clientId) : null;
      if (!client || typeof clientSecret !== 'string' || !safeEqual(clientSecret, client.secret ?? '')) {
        throw httpError(401, 'client_auth_failed', '应用身份认证失败');
      }
      const session = authCodes.get(code);
      if (!session || session.clientId !== clientId) {
        throw httpError(400, 'invalid_code', '授权码无效');
      }
      if (session.expires_at < nowSeconds()) {
        authCodes.delete(code);
        throw httpError(400, 'code_expired', '授权码已过期，请重新登录');
      }
      authCodes.delete(code);
      const token = signJwt(
        {typ: 'app', client_id: clientId, sub: session.subject, person: session.person},
        config.broker.masterKey,
        600,
      );
      return send(200, {
        access_token: token,
        token_type: 'Bearer',
        expires_in: 600,
        sector: client.sector,
        pairwise_sub: session.subject,
      });
    }

    // ---------- 移交办理 ----------
    if (req.method === 'POST' && url.pathname === '/handover/start') {
      const {client, subject, person} = authenticateApp(req);
      const {role, other_client_id: otherClientId, categories, operation_ref: operationRef} = req.body ?? {};
      if (!['old', 'new'].includes(role)) throw httpError(400, 'bad_role', 'role 只能是 old 或 new');
      const other = registry.has(otherClientId) ? registry.get(otherClientId) : null;
      if (!other) throw httpError(400, 'unknown_other_party', '对方应用未登记');
      if (other.client_id === client.client_id) throw httpError(400, 'same_party', '移交必须发生在两个应用之间');
      if (role === 'old' && !(client.can_export && other.can_receive)) {
        throw httpError(403, 'role_not_qualified', '旧应用需可导出、接任方需可接收');
      }
      if (role === 'new' && !(client.can_receive && other.can_export)) {
        throw httpError(403, 'role_not_qualified', '接任方需可接收、旧应用需可导出');
      }
      if (!Array.isArray(categories) || categories.length === 0) {
        throw httpError(400, 'bad_categories', '至少指定一个交付类别');
      }
      const allowed = role === 'old' ? client.categories : other.categories;
      if (categories.some((category) => !allowed.includes(category))) {
        throw httpError(403, 'category_not_allowed', '包含旧应用未登记可导出的类别');
      }
      const initiator = {clientId: client.client_id, subject, role};
      const counter = {
        clientId: other.client_id,
        subject: pairwiseSubject(config.broker.masterKey, other.sector, person),
        role: role === 'old' ? 'new' : 'old',
      };
      const transaction = store.create({
        operationRef: operationRef || `op-${randomToken(8)}`,
        initiator,
        other: counter,
        person,
        categories,
      });
      return send(201, {
        operation_ref: transaction.operation_ref,
        state: transaction.state,
        requested_categories: transaction.requested_categories,
        next_step: '双方分别调用 /handover/authorize 完成本人认证与同意',
      });
    }

    if (req.method === 'POST' && url.pathname === '/handover/authorize') {
      const {client, subject} = authenticateApp(req);
      const {operation_ref: operationRef, side, categories} = req.body ?? {};
      if (!['old', 'new'].includes(side)) throw httpError(400, 'bad_side', 'side 只能是 old 或 new');
      const key = idempotencyKey(req);
      if (key) {
        const hit = store.findIdempotency(client.client_id, key);
        if (hit) return send(200, {...hit.response, idempotent: true});
      }
      const transaction = store.authorize(operationRef, side, {
        clientId: client.client_id,
        subject,
        categories: categories ?? [],
      });
      const response = {
        operation_ref: transaction.operation_ref,
        state: transaction.state,
        consent_version: transaction.consent.version,
        agreed_categories: transaction.consent[side].categories,
      };
      if (key) store.rememberIdempotency(client.client_id, key, operationRef, response);
      return send(200, response);
    }

    if (req.method === 'POST' && url.pathname === '/handover/code') {
      const {client} = authenticateApp(req);
      const {operation_ref: operationRef, side} = req.body ?? {};
      const transaction = store.issueCode(operationRef, side);
      if (transaction.sides[side].client_id !== client.client_id) {
        throw httpError(403, 'not_a_party', '只能为自己参与的办理生成领取码');
      }
      return send(200, {
        operation_ref: transaction.operation_ref,
        handover_code: transaction.handover_code.code,
        expires_in: transaction.handover_code.expires_at - nowSeconds(),
        consent_version: transaction.consent.version,
      });
    }

    if (req.method === 'POST' && url.pathname === '/handover/claim') {
      const {client, subject} = authenticateApp(req);
      const {handover_code: code} = req.body ?? {};
      const key = idempotencyKey(req);
      if (key) {
        const hit = store.findIdempotency(client.client_id, key);
        if (hit) return send(200, {...hit.response, idempotent: true});
      }
      let claimed;
      try {
        claimed = store.claim({
          code,
          clientId: client.client_id,
          subject,
          registry,
        });
      } catch (error) {
        // claim 被拒（资格、版本、本人证明不符）时交易保持 authorized，无副作用。
        throw error;
      }
      const {transaction} = claimed;
      // 一次性交付授权在真正取数前消费，同一次同意不能被用来反复读取旧应用。
      store.consumeGrant(claimed.grant);

      // 中介以服务身份向旧应用内部接口取数，接任方自始至终拿不到旧应用的读者标识。
      const serviceToken = signJwt({typ: 'service', client_id: client.client_id, operation_ref: transaction.operation_ref}, config.broker.masterKey, 120);
      serviceTokens.add(serviceToken);
      const oldClient = registry.get(transaction.sides.old.client_id);
      let exportData;
      try {
        exportData = await call(`http://127.0.0.1:${oldClient.port}`, 'POST', '/internal/export', {
          token: serviceToken,
          body: {
            operation_ref: transaction.operation_ref,
            reader_sub: transaction.sides.old.reader_sub,
            categories: claimed.categories,
          },
        });
      } catch (error) {
        // 旧应用暂不可用等失败：回退到已同意状态，本次领取码已作废，读者需重新确认后领取。
        store.rollbackDelivery(transaction.operation_ref, error.code || 'export_failed');
        serviceTokens.delete(serviceToken);
        throw httpError(502, 'export_failed', `旧应用导出失败：${error.message}`);
      }
      serviceTokens.delete(serviceToken);

      const snapshotRef = `snap-${randomToken(8)}`;
      store.markDelivered(transaction.operation_ref, snapshotRef);
      const response = {
        operation_ref: transaction.operation_ref,
        state: 'delivered',
        // 资料按类别打包，不含任何旧应用侧账号字段；编号映射只存在于这次办理的内存记录里。
        delivery: {
          snapshot_ref: snapshotRef,
          categories: claimed.categories,
          items: exportData.items,
          exported_at: nowSeconds(),
        },
      };
      if (key) store.rememberIdempotency(client.client_id, key, transaction.operation_ref, response);
      return send(200, response);
    }

    if (req.method === 'POST' && url.pathname === '/handover/complete') {
      const {client} = authenticateApp(req);
      const {operation_ref: operationRef, delivery_ref: deliveryRef} = req.body ?? {};
      const key = idempotencyKey(req);
      if (key) {
        const hit = store.findIdempotency(client.client_id, key);
        if (hit) return send(200, {...hit.response, idempotent: true});
      }
      const {transaction, repeated} = store.complete(operationRef, client.client_id, deliveryRef || `ref-${randomToken(6)}`);
      const response = store.viewFor(transaction, client.client_id);
      if (key) store.rememberIdempotency(client.client_id, key, operationRef, response);
      return send(repeated ? 200 : 201, response);
    }

    if (req.method === 'POST' && url.pathname === '/handover/withdraw') {
      const {client} = authenticateApp(req);
      const {operation_ref: operationRef} = req.body ?? {};
      const {transaction, repeated} = store.withdraw(operationRef, client.client_id);
      return send(repeated ? 200 : 200, store.viewFor(transaction, client.client_id));
    }

    if (req.method === 'GET' && url.pathname === '/handover/status') {
      const {client} = authenticateApp(req);
      const operationRef = url.searchParams.get('operation_ref');
      const transaction = store.getForClient(operationRef, client.client_id);
      return send(200, store.viewFor(transaction, client.client_id));
    }

    // 旧应用校验中介服务令牌用。
    if (req.method === 'POST' && url.pathname === '/internal/verify-service-token') {
      const {token} = req.body ?? {};
      try {
        const claims = verifyJwt(token, config.broker.masterKey);
        if (claims.typ !== 'service' || !serviceTokens.has(token)) {
          throw new Error('服务令牌无效或已作废');
        }
        return send(200, {valid: true, claims});
      } catch (error) {
        throw httpError(401, 'invalid_service_token', error.message);
      }
    }

    return send(404, {error: 'not_found', path: url.pathname});
  });

  return {
    server,
    registry,
    store,
    async start() {
      await listen(server, config.broker.port);
      return config.broker.port;
    },
    stop() {
      server.close();
    },
  };
}
