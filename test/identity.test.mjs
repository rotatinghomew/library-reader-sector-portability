import test from 'node:test';
import assert from 'node:assert/strict';
import {pairwiseSubject, sectorKey} from '../src/lib/identity.mjs';
import {signJwt, verifyJwt} from '../src/lib/jwt.mjs';
import {generateIdpKeyPair, issueProof, verifyProof, publicKeyPem} from '../src/lib/proofs.mjs';
import {buildRegistry} from '../src/lib/registry.mjs';
import {readSource} from '../support/sources.mjs';

const master = 'test-master-key';

test('同一 sector 内标识稳定，不同 sector 之间不可互相推知', () => {
  const oldA = pairwiseSubject(master, 'sector-a', 'resident-uk');
  const oldAAgain = pairwiseSubject(master, 'sector-a', 'resident-uk');
  const alt = pairwiseSubject(master, 'sector-a', 'resident-uk');
  const newB = pairwiseSubject(master, 'sector-b', 'resident-uk');

  assert.equal(oldA, oldAAgain, '同一范围重复登录必须得到同一稳定标识');
  assert.equal(oldA, alt, '同 controller 同 sector 的两个入口共享标识，读者能找回进度');
  assert.notEqual(oldA, newB, '不同身份范围的标识必须不同');
  assert.notEqual(oldA, 'resident-uk', '标识不得暴露街道内部编号');

  // 密钥相互独立：拿到 sector-a 的密钥也无法算出 sector-b 的标签。
  assert.deepEqual(sectorKey(master, 'sector-a'), sectorKey(master, 'sector-a'));
  assert.ok(!sectorKey(master, 'sector-a').equals(sectorKey(master, 'sector-b')));
});

test('不同居民在同一 sector 得到不同标识，且无枚举规律', () => {
  const a = pairwiseSubject(master, 'sector-a', 'resident-uk');
  const b = pairwiseSubject(master, 'sector-a', 'resident-oe');
  assert.notEqual(a, b);
  assert.ok(a.length > 32 && /^[\w-]+$/.test(a));
});

test('JWT 签名校验与过期处理', () => {
  const token = signJwt({typ: 'app', client_id: 'reader-old', sub: 's1'}, master, 60);
  const claims = verifyJwt(token, master);
  assert.equal(claims.client_id, 'reader-old');
  assert.throws(() => verifyJwt(token, 'other-key'), /签名/);
  const expired = signJwt({typ: 'app', sub: 's'}, master, -10);
  assert.throws(() => verifyJwt(expired, master), /过期/);
});

test('Ed25519 登录回包签发与验签，且与既有资料同格式', async () => {
  const keyPair = generateIdpKeyPair();
  const trust = {'community-id': publicKeyPem(keyPair)};
  const envelope = issueProof({
    keyPair,
    issuer: 'community-id',
    audience: 'reader-old',
    subject: 'resident-uk',
    nonce: 'n-1',
    authenticatedAt: 11,
  });
  const claims = verifyProof(trust, envelope);
  assert.equal(claims.aud, 'reader-old');
  assert.equal(claims.sub, 'resident-uk');

  const source = await readSource('login-proofs');
  // 资料里的回包必须仍能用登记公钥验证（证明格式一致、信任锚兼容）。
  for (const entry of source.entries) {
    assert.doesNotThrow(() => verifyProof(source.trust, entry));
  }
  assert.throws(
    () => verifyProof({'other': trust['community-id']}, envelope),
    /不信任的签发方/,
  );
});

test('登记册：仅换公开入口不影响 sector，主体变化必须换 sector', async () => {
  const source = await readSource('applications');
  const local = {
    clients: {
      'reader-old': {secret: 's', port: 1, can_export: true, categories: ['position']},
      'reader-alt': {secret: 's', port: 2, categories: ['position']},
      'new-reading': {secret: 's', port: 3, can_receive: true, categories: ['position']},
    },
  };
  const registry = buildRegistry(source, local);
  const oldApp = registry.get('reader-old');
  const altApp = registry.get('reader-alt');
  const newApp = registry.get('new-reading');
  assert.equal(oldApp.sector, altApp.sector);
  assert.equal(oldApp.controller, altApp.controller);
  assert.notEqual(oldApp.entry, altApp.entry, '公开入口是独立事实');
  assert.notEqual(oldApp.sector, newApp.sector);
  assert.notEqual(oldApp.controller, newApp.controller);

  // 同一 sector 绑定两个 controller 必须被判无效。
  const broken = {
    register: [
      {client_id: 'a', controller: 'x', sector: 's1', entry: 'https://a.invalid'},
      {client_id: 'b', controller: 'y', sector: 's1', entry: 'https://b.invalid'},
    ],
    scope_changes: [],
  };
  assert.throws(() => buildRegistry(broken, {clients: {a: {}, b: {}}}), /sector/);

  // scope_changes 里主体变化却不换 sector 也必须拒绝。
  const badChange = {
    register: [{client_id: 'a', controller: 'x', sector: 's1', entry: 'https://a.invalid'}],
    scope_changes: [{client_id: 'a', controller: 'z', sector: 's1', entry: 'https://n.invalid'}],
  };
  assert.throws(() => buildRegistry(badChange, {clients: {a: {}}}), /独立 sector/);
});
