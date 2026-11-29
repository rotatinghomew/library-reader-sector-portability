import {createHmac} from 'node:crypto';
import {b64url, fromB64url, nowSeconds} from './util.mjs';

// 联调统一使用 HS256 的紧凑 JWT；登录回包另行采用 Ed25519（见 proofs.mjs）。
function sign(input, secret) {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

export function signJwt(payload, secret, ttlSeconds = 300) {
  const header = {alg: 'HS256', typ: 'JWT'};
  const body = {iat: nowSeconds(), exp: nowSeconds() + ttlSeconds, ...payload};
  const head = b64url(JSON.stringify(header));
  const data = b64url(JSON.stringify(body));
  const input = `${head}.${data}`;
  return `${input}.${sign(input, secret)}`;
}

export function verifyJwt(token, secret) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('令牌格式不正确');
  const [head, data, signature] = parts;
  const expected = sign(`${head}.${data}`, secret);
  const actual = fromB64url(signature);
  const want = fromB64url(expected);
  if (actual.length !== want.length || !actual.equals(want)) {
    throw new Error('令牌签名不匹配');
  }
  const header = JSON.parse(fromB64url(head).toString('utf8'));
  if (header.alg !== 'HS256') throw new Error('不支持的签名算法');
  const payload = JSON.parse(fromB64url(data).toString('utf8'));
  if (typeof payload.exp === 'number' && payload.exp < nowSeconds()) {
    throw new Error('令牌已过期');
  }
  return payload;
}
