import {createJsonServer, listen} from '../lib/http.mjs';
import {generateIdpKeyPair, issueProof, publicKeyPem} from '../lib/proofs.mjs';
import {randomToken, nowSeconds} from '../lib/util.mjs';

// 本地街道身份服务：读者选择街道身份后，由它向中介出具 Ed25519 登录回包。
// 真实部署中这里对接区里的街道账号体系；联调环境用登记的本地密钥对。
export function createIdp({config, keyPair = generateIdpKeyPair(), brokerBase}) {
  const pending = new Map(); // loginPath → 登录会话
  const publicPem = publicKeyPem(keyPair);

  const server = createJsonServer(async ({req, res, url, send}) => {
    if (req.method === 'POST' && url.pathname === '/login/prepare') {
      const {audience, nonce, redirect_uri: redirectUri} = req.body ?? {};
      const loginPath = `/login/consent/${randomToken(12)}`;
      pending.set(loginPath, {audience, nonce, redirectUri, at: nowSeconds()});
      return send(200, {login_path: loginPath, residents: Object.keys(config.residents)});
    }

    // 本地联调：读者“刷卡”即提交自己的街道身份编号。
    if (req.method === 'POST' && url.pathname.startsWith('/login/consent/')) {
      const loginPath = url.pathname;
      const session = pending.get(loginPath);
      if (!session) return send(404, {error: 'unknown_session', message: '登录会话不存在或已结束'});
      const {resident} = req.body ?? {};
      // 本地联调允许任意未预置编号，便于测试隔离；预置名册仅用于发现页展示。
      if (typeof resident !== 'string' || !resident.startsWith('resident-')) {
        return send(400, {error: 'unknown_resident', message: '街道身份编号格式不正确'});
      }
      pending.delete(loginPath);
      const envelope = issueProof({
        keyPair,
        issuer: config.issuer,
        audience: session.audience,
        subject: resident,
        nonce: session.nonce,
        authenticatedAt: nowSeconds(),
      });
      const callback = await fetch(new URL(session.redirectUri, brokerBase), {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(envelope),
      });
      const data = await callback.json();
      return send(callback.status, {...data, resident});
    }

    if (req.method === 'GET' && url.pathname === '/.well-known/issuer') {
      return send(200, {issuer: config.issuer, public_key: publicPem});
    }

    return send(404, {error: 'not_found', path: url.pathname});
  });

  return {
    server,
    publicPem,
    issuer: config.issuer,
    async start() {
      await listen(server, config.port);
      return config.port;
    },
    stop() {
      server.close();
    },
  };
}
