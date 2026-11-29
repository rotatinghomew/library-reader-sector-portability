import test from 'node:test';
import assert from 'node:assert/strict';
import {HandoverStore} from '../src/lib/handover.mjs';

async function expectError(fn, code) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, '预期抛出错误');
  assert.equal(error.code, code);
  return error;
}

const registry = {
  get(clientId) {
    const table = {
      'reader-old': {client_id: 'reader-old', can_receive: false, can_export: true, categories: ['position', 'note', 'preference']},
      'new-reading': {client_id: 'new-reading', can_receive: true, can_export: false, categories: ['position', 'note']},
    };
    if (!table[clientId]) throw new Error('未登记');
    return table[clientId];
  },
};

function seed(store, {categories = ['position']} = {}) {
  return store.create({
    operationRef: 'op-1',
    initiator: {clientId: 'reader-old', subject: 'sub-old-1', role: 'old'},
    other: {clientId: 'new-reading', subject: 'sub-new-1'},
    person: 'resident-uk',
    categories,
  });
}

function authorizeBoth(store, {oldCats = ['position'], newCats = ['position']} = {}) {
  store.authorize('op-1', 'old', {clientId: 'reader-old', subject: 'sub-old-1', categories: oldCats});
  store.authorize('op-1', 'new', {clientId: 'new-reading', subject: 'sub-new-1', categories: newCats});
}

test('完整办理路径：双方同意 → 领取码 → 接手 → 交付 → 收据', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const issued = store.issueCode('op-1', 'old');
  assert.equal(issued.state, 'authorized');

  const claimed = store.claim({
    code: issued.handover_code.code,
    clientId: 'new-reading',
    subject: 'sub-new-1',
    registry,
  });
  assert.equal(claimed.transaction.state, 'delivering');
  store.consumeGrant(claimed.grant);
  store.markDelivered('op-1', 'snap-1');
  const {transaction, repeated} = store.complete('op-1', 'new-reading', 'received-1');
  assert.equal(transaction.state, 'completed');
  assert.equal(repeated, false);
  assert.equal(transaction.receipt.delivery_ref, 'received-1');
  assert.equal(transaction.delivery_grant, null, '完成后不留交付授权与快照');
  assert.equal(transaction.snapshot_ref, null);
});

test('领取码一次性，重复使用直接拒绝，不能成为对照查询入口', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const code = store.issueCode('op-1', 'old').handover_code.code;
  store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry});
  await expectError(
    () => store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry}),
    'invalid_code',
  );
});

test('交付授权一次性：不能用同一次同意再读旧应用的新增进度', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const code = store.issueCode('op-1', 'old').handover_code.code;
  const {grant} = store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry});
  store.consumeGrant(grant);
  await expectError(() => store.consumeGrant(grant), 'invalid_grant');
});

test('同意类别变化会使旧领取码失效，接手前必须重新核对交付范围', async () => {
  const store = new HandoverStore();
  seed(store, {categories: ['position', 'note']});
  authorizeBoth(store, {oldCats: ['position', 'note'], newCats: ['position', 'note']});
  const first = store.issueCode('op-1', 'old').handover_code.code;
  // 读者缩小同意范围。
  store.authorize('op-1', 'old', {clientId: 'reader-old', subject: 'sub-old-1', categories: ['position']});
  await expectError(
    () => store.claim({code: first, clientId: 'new-reading', subject: 'sub-new-1', registry}),
    'invalid_code',
  );
  // 新应用按新范围重新同意后重新领取。
  store.authorize('op-1', 'new', {clientId: 'new-reading', subject: 'sub-new-1', categories: ['position']});
  const second = store.issueCode('op-1', 'old');
  assert.equal(second.consent.version, 2);
  const claimed = store.claim({
    code: second.handover_code.code,
    clientId: 'new-reading',
    subject: 'sub-new-1',
    registry,
  });
  assert.deepEqual(claimed.categories, ['position']);
});

test('应用侧用户切换：本人证明对不上时拒绝继续办理', async () => {
  const store = new HandoverStore();
  seed(store);
  store.authorize('op-1', 'old', {clientId: 'reader-old', subject: 'sub-old-1', categories: ['position']});
  await expectError(
    () => store.authorize('op-1', 'old', {clientId: 'reader-old', subject: 'sub-old-OTHER', categories: ['position']}),
    'subject_changed',
  );
});

test('接任资格未确认或类别超出接收资格时不能接手', async () => {
  const store = new HandoverStore();
  seed(store, {categories: ['preference']});
  authorizeBoth(store, {oldCats: ['preference'], newCats: ['preference']});
  const code = store.issueCode('op-1', 'old').handover_code.code;
  await expectError(
    () => store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry}),
    'category_not_qualified',
  );

  const strictRegistry = {
    get() {
      return {client_id: 'new-reading', can_receive: false, categories: ['position']};
    },
  };
  const store2 = new HandoverStore();
  seed(store2);
  authorizeBoth(store2);
  const code2 = store2.issueCode('op-1', 'old').handover_code.code;
  await expectError(
    () => store2.claim({code: code2, clientId: 'new-reading', subject: 'sub-new-1', registry: strictRegistry}),
    'receiver_not_qualified',
  );
});

test('交付前可撤回；交付或完成后撤回被拒绝，已有收据不受影响', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const withdrawResult = store.withdraw('op-1', 'reader-old');
  assert.equal(withdrawResult.transaction.state, 'withdrawn');
  await expectError(() => store.withdraw('op-1', 'new-reading'), 'not_old_party');

  const store2 = new HandoverStore();
  seed(store2);
  authorizeBoth(store2);
  const code = store2.issueCode('op-1', 'old').handover_code.code;
  const claimed = store2.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry});
  store2.consumeGrant(claimed.grant);
  store2.markDelivered('op-1', 'snap');
  await expectError(() => store2.withdraw('op-1', 'reader-old'), 'state_delivered');
  store2.complete('op-1', 'new-reading', 'received-9');
  await expectError(() => store2.withdraw('op-1', 'reader-old'), 'state_completed');
  assert.equal(store2.get('op-1').receipt.delivery_ref, 'received-9');
});

test('撤回后原领取码立即作废', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const code = store.issueCode('op-1', 'old').handover_code.code;
  store.withdraw('op-1', 'reader-old');
  await expectError(
    () => store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry}),
    'invalid_code',
  );
});

test('状态视图不暴露对方应用的身份标识与街道内部编号', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const view = store.viewFor(store.get('op-1'), 'new-reading');
  const text = JSON.stringify(view);
  assert.ok(!text.includes('sub-old-1'), '接任方视图里不能出现旧应用成对标识');
  assert.ok(!text.includes('resident-uk'), '任何应用视图都不能出现街道内部编号');
  assert.equal(view.your_role, 'new');
});

test('无关应用查不到办理，统一 404 防止枚举', async () => {
  const store = new HandoverStore();
  seed(store);
  assert.throws(() => store.getForClient('op-1', 'reader-alt'), (error) => error.status === 404);
  assert.throws(() => store.getForClient('nope', 'reader-old'), (error) => error.status === 404);
});

test('complete 幂等：响应丢失后重复确认返回同一收据', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const code = store.issueCode('op-1', 'old').handover_code.code;
  const claimed = store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry});
  store.consumeGrant(claimed.grant);
  store.markDelivered('op-1', 'snap');
  const first = store.complete('op-1', 'new-reading', 'received-1');
  const second = store.complete('op-1', 'new-reading', 'received-1');
  assert.equal(first.repeated, false);
  assert.equal(second.repeated, true);
  assert.equal(second.transaction.receipt.delivery_ref, 'received-1');
});

test('取数失败回退后可重新领取，原一次性授权已作废', async () => {
  const store = new HandoverStore();
  seed(store);
  authorizeBoth(store);
  const code = store.issueCode('op-1', 'old').handover_code.code;
  const claimed = store.claim({code, clientId: 'new-reading', subject: 'sub-new-1', registry});
  // 授权在消费时即从登记表删除，任何第二次取数都只能得到“无效”。
  store.consumeGrant(claimed.grant);
  await expectError(() => store.consumeGrant(claimed.grant), 'invalid_grant');
  const rolled = store.rollbackDelivery('op-1', 'export_failed');
  assert.equal(rolled.state, 'authorized');
  const code2 = store.issueCode('op-1', 'old').handover_code.code;
  const again = store.claim({code: code2, clientId: 'new-reading', subject: 'sub-new-1', registry});
  assert.equal(again.transaction.state, 'delivering');
});

test('双方同意类别没有交集时不能生成领取码', async () => {
  const store = new HandoverStore();
  seed(store, {categories: ['position', 'note']});
  store.authorize('op-1', 'old', {clientId: 'reader-old', subject: 'sub-old-1', categories: ['position', 'note']});
  store.authorize('op-1', 'new', {clientId: 'new-reading', subject: 'sub-new-1', categories: ['preference']});
  await expectError(() => store.issueCode('op-1', 'old'), 'no_shared_category');
});
