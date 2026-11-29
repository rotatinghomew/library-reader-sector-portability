import {createPrivateKey, createPublicKey, sign, verify} from 'node:crypto';
import {b64url, fromB64url} from './util.mjs';

// 与 data/login-proofs.json 完全一致的本地登录回包格式：
// payload 为实际签名的 UTF-8 JSON 字节（base64url），signature 为 Ed25519 签名（base64url）。
export function generateIdpKeyPair() {
  return createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
      d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A',
    },
    format: 'jwk',
  });
}

export function publicKeyPem(keyPair) {
  return createPublicKey(keyPair).export({type: 'spki', format: 'pem'});
}

export function issueProof({keyPair, issuer, audience, subject, nonce, authenticatedAt}) {
  const payload = {
    iss: issuer,
    aud: audience,
    sub: subject,
    authenticated_at: authenticatedAt,
    nonce,
  };
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = sign(null, bytes, keyPair);
  return {issuer, payload: b64url(bytes), signature: b64url(signature)};
}

export function verifyProof(trust, envelope) {
  const pem = trust[envelope.issuer];
  if (!pem) throw new Error(`不信任的签发方 ${envelope.issuer}`);
  const key = createPublicKey(pem);
  const bytes = fromB64url(envelope.payload);
  const signature = fromB64url(envelope.signature);
  if (!verify(null, bytes, key, signature)) throw new Error('登录回包验签失败');
  const claims = JSON.parse(bytes.toString('utf8'));
  if (claims.iss !== envelope.issuer) throw new Error('登录回包签发方不一致');
  return claims;
}
