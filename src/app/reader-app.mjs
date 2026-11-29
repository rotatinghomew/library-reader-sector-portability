import {createJsonServer, httpError, listen, call} from '../lib/http.mjs';
import {randomToken} from '../lib/util.mjs';

// 阅读应用工厂：三家应用共用一套代码，差异完全来自中介登记册里的角色与类别资格。
// 应用本地只保存“成对标识 → 本地 reader_id → 书架资料”，看不到街道身份编号，
// 也看不到任何其他应用里的读者标识。
export function createReaderApp({client, brokerBase, idpBase}) {
  const sessions = new Map(); // token → {subject, readerId}
  const readers = new Map(); // subject → {reader_id, shelf: Map(category → items)}
  let exportFailure = null; // 联调用故障注入

  function requireSession(req) {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) throw httpError(401, 'missing_token', '请先完成登录');
    const token = header.slice(7);
    const session = sessions.get(token);
    if (!session) throw httpError(401, 'invalid_session', '会话不存在或已结束');
    return session;
  }

  function ensureReader(subject) {
    if (!readers.has(subject)) {
      readers.set(subject, {
        reader_id: `${client.client_id}-${randomToken(6)}`,
        shelf: new Map(),
      });
    }
    return readers.get(subject);
  }

  async function brokerPost(path, body, token, headers = {}) {
    return call(brokerBase, 'POST', path, {token, body, headers});
  }

  const server = createJsonServer(async ({req, res, url, send}) => {
    // ---------- 登录：应用只拿到自己 sector 内的成对标识 ----------
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const {resident} = req.body ?? {};
      const start = await brokerPost('/login/start', {
        client_id: client.client_id,
        redirect_uri: '/login/callback',
      });
      // 本地联调：应用把读者带到街道身份服务，由脚本/测试代读者“刷卡”，回包直送中介。
      const proof = await call(idpBase, 'POST', start.login_url, {body: {resident}});
      const exchanged = await call(brokerBase, 'POST', '/oauth/token', {
        body: {
          grant_type: 'authorization_code',
          code: proof.code,
          client_id: client.client_id,
          client_secret: client.secret,
        },
      });
      const token = exchanged.access_token;
      // 成对标识由中介在令牌响应中直接给出；应用只保存自己的本地映射，不自行解析令牌内容。
      const reader = ensureReader(exchanged.pairwise_sub);
      const session = {subject: exchanged.pairwise_sub, readerId: reader.reader_id, token};
      sessions.set(token, session);
      return send(200, {
        access_token: token,
        sector: exchanged.sector,
        reader_id: reader.reader_id,
        entry: client.entry,
        controller: client.controller,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/me') {
      const session = requireSession(req);
      return send(200, {
        client_id: client.client_id,
        controller: client.controller,
        sector: client.sector,
        entry: client.entry,
        reader_id: session.readerId,
        pairwise_sub: session.subject,
      });
    }

    // ---------- 旧应用：本地书架与按类别导出 ----------
    if (req.method === 'POST' && url.pathname === '/api/shelf/seed' && client.can_export) {
      const session = requireSession(req);
      const reader = ensureReader(session.subject);
      const {category, item} = req.body ?? {};
      if (!client.categories.includes(category)) throw httpError(403, 'category_not_allowed', '该应用未登记此类别');
      if (!reader.shelf.has(category)) reader.shelf.set(category, []);
      const record = {...item, reader_id: reader.reader_id, category};
      reader.shelf.get(category).push(record);
      return send(201, {stored: record});
    }

    if (req.method === 'GET' && url.pathname === '/api/shelf' && client.can_export) {
      const session = requireSession(req);
      const reader = ensureReader(session.subject);
      return send(200, {
        reader_id: reader.reader_id,
        shelf: [...reader.shelf.entries()].map(([category, items]) => ({category, count: items.length, items})),
      });
    }

    // 中介服务到服务的内部取数接口：读者本身无法直接访问。
    if (req.method === 'POST' && url.pathname === '/internal/export' && client.can_export) {
      const serviceToken = (req.headers.authorization ?? '').replace('Bearer ', '');
      const verification = await call(brokerBase, 'POST', '/internal/verify-service-token', {
        body: {token: serviceToken},
      });
      if (!verification.valid) throw httpError(401, 'invalid_service_token', '内部接口只接受中介服务令牌');
      const {operation_ref: operationRef, reader_sub: readerSubject, categories} = req.body ?? {};
      if (verification.claims.operation_ref !== operationRef) {
        throw httpError(403, 'operation_mismatch', '服务令牌与办理编号不匹配');
      }
      if (exportFailure) throw httpError(503, 'export_failure_injected', exportFailure);
      const reader = readers.get(readerSubject);
      if (!reader) return send(200, {operation_ref: operationRef, items: []});
      const items = [];
      for (const category of categories) {
        if (!client.categories.includes(category)) {
          throw httpError(403, 'category_not_allowed', `旧应用未登记可导出类别 ${category}`);
        }
        for (const record of reader.shelf.get(category) ?? []) {
          // 交付物只携带业务资料与本次办理编号，剥掉一切本地账号字段。
          const {reader_id, ...payload} = record;
          void reader_id;
          items.push({...payload, operation_ref: operationRef});
        }
      }
      return send(200, {operation_ref: operationRef, items});
    }

    // ---------- 读者在本应用侧发起/确认移交 ----------
    if (req.method === 'POST' && url.pathname === '/api/handover/start') {
      const session = requireSession(req);
      const {other_client_id: otherClientId, categories, operation_ref: operationRef} = req.body ?? {};
      const role = client.can_export ? 'old' : 'new';
      const created = await brokerPost(
        '/handover/start',
        {role, other_client_id: otherClientId, categories, operation_ref: operationRef || `op-${randomToken(8)}`},
        session.token,
        {'X-Client-Secret': client.secret},
      );
      return send(201, created);
    }

    if (req.method === 'POST' && url.pathname === '/api/handover/authorize') {
      const session = requireSession(req);
      const {operation_ref: operationRef, categories} = req.body ?? {};
      const side = client.can_export ? 'old' : 'new';
      // 同意内容本身就是状态：不自动做幂等，保证类别变化一定送达中介；
      // 网络重试由调用方显式携带 Idempotency-Key 处理。
      const key = req.headers['idempotency-key'] || null;
      const result = await brokerPost(
        '/handover/authorize',
        {operation_ref: operationRef, side, categories},
        session.token,
        {'X-Client-Secret': client.secret, ...(key ? {'Idempotency-Key': key} : {})},
      );
      return send(200, result);
    }

    // 旧应用侧：两边都同意后，为读者生成一次性领取码，由读者本人带到新应用。
    if (req.method === 'POST' && url.pathname === '/api/handover/code' && client.can_export) {
      const session = requireSession(req);
      const {operation_ref: operationRef} = req.body ?? {};
      const result = await brokerPost(
        '/handover/code',
        {operation_ref: operationRef, side: 'old'},
        session.token,
        {'X-Client-Secret': client.secret},
      );
      return send(200, result);
    }

    // 新应用侧：读者出示领取码，应用接手并导入资料。
    if (req.method === 'POST' && url.pathname === '/api/handover/claim' && client.can_receive) {
      const session = requireSession(req);
      const {handover_code: handoverCode} = req.body ?? {};
      // 领取码本身是一次性凭证：默认不做自动幂等，重复提交必须被中介拒绝；
      // 只有调用方显式携带 Idempotency-Key（网络重试场景）才回放同一响应。
      const key = req.headers['idempotency-key'] || null;
      const claimed = await brokerPost(
        '/handover/claim',
        {handover_code: handoverCode},
        session.token,
        {'X-Client-Secret': client.secret, ...(key ? {'Idempotency-Key': key} : {})},
      );
      const reader = ensureReader(session.subject);
      const deliveryRef = `received-${randomToken(6)}`;
      for (const item of claimed.delivery.items) {
        const category = item.category;
        if (!client.categories.includes(category)) continue; // 接收资格之外的类别不落地
        if (!reader.shelf.has(category)) reader.shelf.set(category, []);
        reader.shelf.get(category).push({...item, delivery_ref: deliveryRef, imported: true});
      }
      const completed = await brokerPost(
        '/handover/complete',
        {operation_ref: claimed.operation_ref, delivery_ref: deliveryRef},
        session.token,
        {'X-Client-Secret': client.secret, 'Idempotency-Key': `complete-${claimed.operation_ref}`},
      );
      return send(201, {
        operation_ref: claimed.operation_ref,
        delivery_ref: deliveryRef,
        imported_count: claimed.delivery.items.length,
        receipt: completed.receipt,
      });
    }

    // 恢复端点：claim 已交付但 complete 响应丢失/应用中断后，凭办理编号补开收据。
    if (req.method === 'POST' && url.pathname === '/api/handover/complete' && client.can_receive) {
      const session = requireSession(req);
      const {operation_ref: operationRef, delivery_ref: deliveryRef} = req.body ?? {};
      const completed = await brokerPost(
        '/handover/complete',
        {operation_ref: operationRef, delivery_ref: deliveryRef || `received-${randomToken(6)}`},
        session.token,
        {'X-Client-Secret': client.secret, 'Idempotency-Key': `complete-${operationRef}`},
      );
      return send(200, completed);
    }

    if (req.method === 'POST' && url.pathname === '/api/handover/withdraw' && client.can_export) {
      const session = requireSession(req);
      const {operation_ref: operationRef} = req.body ?? {};
      const result = await brokerPost(
        '/handover/withdraw',
        {operation_ref: operationRef},
        session.token,
        {'X-Client-Secret': client.secret},
      );
      return send(200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/handover/status') {
      const session = requireSession(req);
      const operationRef = url.searchParams.get('operation_ref');
      const result = await call(brokerBase, 'GET', `/handover/status?operation_ref=${encodeURIComponent(operationRef)}`, {
        token: session.token,
        headers: {'X-Client-Secret': client.secret},
      });
      return send(200, result);
    }

    // 新应用的导入书架（不包含任何旧账号字段）。
    if (req.method === 'GET' && url.pathname === '/api/imports' && client.can_receive) {
      const session = requireSession(req);
      const reader = ensureReader(session.subject);
      return send(200, {
        reader_id: reader.reader_id,
        shelf: [...reader.shelf.entries()].map(([category, items]) => ({category, count: items.length, items})),
      });
    }

    // 故障注入：仅联调测试使用。
    if (req.method === 'POST' && url.pathname === '/test/export-failure' && client.can_export) {
      exportFailure = req.body?.reason || 'injected';
      return send(200, {export_failure: exportFailure});
    }
    if (req.method === 'DELETE' && url.pathname === '/test/export-failure' && client.can_export) {
      exportFailure = null;
      return send(200, {export_failure: null});
    }

    return send(404, {error: 'not_found', path: url.pathname});
  });

  return {
    server,
    client,
    async start() {
      await listen(server, client.port);
      return client.port;
    },
    stop() {
      server.close();
    },
  };
}
