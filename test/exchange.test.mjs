import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createPublicKey, verify, scryptSync, X509Certificate} from 'node:crypto';
import {readSource} from '../support/sources.mjs';

test('公开入口变更与运营范围变更可以区分', async () => {
  const {register, scope_changes} = await readSource('applications');
  assert.equal(scope_changes[0].sector, register[0].sector);
  assert.notEqual(scope_changes[0].entry, register[0].entry);
  assert.equal(scope_changes[0].entry, scope_changes[1].entry);
  assert.notEqual(scope_changes[0].controller, scope_changes[1].controller);
});
test('进度和笔记可以分别移交并关联独立接收方', async () => {
  const {old_books, envelopes} = await readSource('portability');
  assert.equal(old_books.filter(b => b.reader_id === 'old-12').length, 2);
  assert.notEqual(envelopes[0].reader_id, envelopes[1].reader_id);
  assert.equal(envelopes[2].operation_ref, envelopes[3].operation_ref);
});

test('联调资料的声明能用登记公钥验证', async () => {
  const {trust, entries} = await readSource('login-proofs');
  for (const {issuer, payload, signature} of entries) {
    const bytes = Buffer.from(payload, 'base64url');
    assert.equal(JSON.parse(bytes).iss, issuer);
    assert(verify(null, bytes, createPublicKey(trust[issuer]), Buffer.from(signature, 'base64url')));
  }
  assert(entries.length > 1);
});
