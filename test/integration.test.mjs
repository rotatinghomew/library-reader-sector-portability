import test from 'node:test';
import assert from 'node:assert/strict';
import {startStack} from '../src/main.mjs';
import {login, appClient, expectFail} from './helpers.mjs';
import {call} from '../src/lib/http.mjs';
import {readSource} from '../support/sources.mjs';

const SECRETS = {
  'reader-old': 'dev-secret-reader-old',
  'reader-alt': 'dev-secret-reader-alt',
  'new-reading': 'dev-secret-new-reading',
};

test.before(async () => {
  globalThis.__stack = await startStack({silent: true});
});

test.after(async () => {
  await globalThis.__stack.stop();
});

test('成对标识：同 sector 稳定一致、跨 sector 不可关联、不含街道编号', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const oldAgain = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const alt = await login('reader-alt', bases.app['reader-alt'], 'resident-uk', SECRETS['reader-alt']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);

  assert.equal(old.raw.pairwise_sub ?? old.token, old.token);
  const oldMe = await old.client.get('/api/me');
  const altMe = await alt.client.get('/api/me');
  const nextMe = await next.client.get('/api/me');

  assert.equal(oldMe.pairwise_sub, (await oldAgain.client.get('/api/me')).pairwise_sub, '同一应用重复登录标识稳定');
  assert.equal(oldMe.pairwise_sub, altMe.pairwise_sub, '仅入口不同、范围未变，标识保持稳定');
  assert.notEqual(oldMe.pairwise_sub, nextMe.pairwise_sub, '主体变化后的独立范围产生不同标识');
  for (const view of [oldMe, altMe, nextMe]) {
    assert.ok(!JSON.stringify(view).includes('resident-uk'), '应用侧看不到街道内部编号');
  }
  assert.equal(oldMe.sector, 'sector-a');
  assert.equal(nextMe.sector, 'sector-b');
});

test('完整移交：旧应用授权的进度按类别送到接任方，并生成可双方查询的收据', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);

  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'bird-guide', page: 43}});
  await old.client.post('/api/shelf/seed', {category: 'note', item: {item: 'bird-guide', text: '候鸟'}});
  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'tree-guide', page: 12}});

  const started = await old.client.post('/api/handover/start', {
    other_client_id: 'new-reading',
    categories: ['position', 'note'],
    operation_ref: 'handover-44',
  });
  assert.equal(started.state, 'pending');

  await old.client.post('/api/handover/authorize', {
    operation_ref: 'handover-44',
    categories: ['position'],
  });
  await next.client.post('/api/handover/authorize', {
    operation_ref: 'handover-44',
    categories: ['position'],
  });
  const code = await old.client.post('/api/handover/code', {operation_ref: 'handover-44'});
  assert.ok(code.handover_code.length > 20);

  const claimed = await next.client.post('/api/handover/claim', {handover_code: code.handover_code});
  assert.equal(claimed.imported_count, 2, '只交付已同意的 position 两条，note 不随这次同意出域');
  assert.equal(claimed.receipt.categories.includes('position'), true);

  const imports = await next.client.get('/api/imports');
  const importedItems = imports.shelf.flatMap((group) => group.items);
  assert.deepEqual(
    importedItems.map((item) => item.item).sort(),
    ['bird-guide', 'tree-guide'],
  );
  for (const item of importedItems) {
    assert.ok(!('reader_id' in item), '交付物里不能带旧应用账号');
    assert.equal(item.operation_ref, 'handover-44');
  }

  // 双方都能凭自己的身份查同一笔办理，但看不到对方标识。
  const oldView = await old.client.get('/api/handover/status?operation_ref=handover-44');
  const newView = await next.client.get('/api/handover/status?operation_ref=handover-44');
  assert.equal(oldView.state, 'completed');
  assert.equal(newView.state, 'completed');
  assert.equal(oldView.receipt.delivery_ref, newView.receipt.delivery_ref);
  assert.ok(!JSON.stringify(oldView).includes(next.readerId));
  assert.ok(!JSON.stringify(newView).includes(old.readerId));
});

test('一次性约束：领取码不能复用，同一次同意不能再读旧应用新增进度', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-oe', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-oe', SECRETS['new-reading']);

  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'farm-guide', page: 9}});
  const started = await old.client.post('/api/handover/start', {
    other_client_id: 'new-reading',
    categories: ['position'],
    operation_ref: 'handover-45',
  });
  await old.client.post('/api/handover/authorize', {operation_ref: started.operation_ref, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: started.operation_ref, categories: ['position']});
  const code = await old.client.post('/api/handover/code', {operation_ref: started.operation_ref});

  await next.client.post('/api/handover/claim', {handover_code: code.handover_code});
  // 交付后旧应用又产生了新进度；复用领取码必须失败。
  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'river-guide', page: 3}});
  await expectFail(
    next.client.post('/api/handover/claim', {handover_code: code.handover_code}),
    'invalid_code',
  );
  const imports = await next.client.get('/api/imports');
  const all = imports.shelf.flatMap((group) => group.items);
  assert.ok(!all.some((item) => item.item === 'river-guide'), '新增进度不能借同一次同意出域');
});

test('类别变更：同意范围改变后旧领取码作废，需重新确认再接手', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-px', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-px', SECRETS['new-reading']);
  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'hill-guide', page: 5}});
  await old.client.post('/api/shelf/seed', {category: 'note', item: {item: 'hill-guide', text: '坡度'}});

  const op = 'op-category-change';
  await old.client.post('/api/handover/start', {
    other_client_id: 'new-reading',
    categories: ['position', 'note'],
    operation_ref: op,
  });
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position', 'note']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position', 'note']});
  const first = await old.client.post('/api/handover/code', {operation_ref: op});

  // 读者只同意 position，重新在两边确认。
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await expectFail(next.client.post('/api/handover/claim', {handover_code: first.handover_code}), 'invalid_code');

  const second = await old.client.post('/api/handover/code', {operation_ref: op});
  const claimed = await next.client.post('/api/handover/claim', {handover_code: second.handover_code});
  assert.equal(claimed.imported_count, 1);
  const imports = await next.client.get('/api/imports');
  const items = imports.shelf.flatMap((group) => group.items);
  assert.ok(items.every((item) => item.category === 'position'));
});

test('应用侧用户切换：新登录用户无法继续别人的办理，本人重新核对后可恢复', async () => {
  const {bases} = globalThis.__stack;
  const oldUk = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const oldOe = await login('reader-old', bases.app['reader-old'], 'resident-oe', SECRETS['reader-old']);
  const nextUk = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);

  const op = 'op-switch';
  await oldUk.client.post('/api/handover/start', {
    other_client_id: 'new-reading',
    categories: ['position'],
    operation_ref: op,
  });
  await oldUk.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  // 旧应用当前会话换成另一位读者，仍试图确认同一笔办理。
  const switched = await expectFail(
    oldOe.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']}),
    'subject_changed',
  );
  assert.equal(switched.status, 410);

  // 接任方同意后，由于旧侧原始同意仍然有效（切换者的请求被整体拒绝），
  // 本人会话可以直接恢复办理；而切换者的任何操作都没有写入。
  await nextUk.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  const code = await oldUk.client.post('/api/handover/code', {operation_ref: op});
  const claimed = await nextUk.client.post('/api/handover/claim', {handover_code: code.handover_code});
  assert.equal(claimed.operation_ref, op);
});

test('交付前撤回：领取码作废；交付后撤回不能掩盖已发生的移交', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);

  const op = 'op-withdraw-before';
  await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op});
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  const code = await old.client.post('/api/handover/code', {operation_ref: op});
  await old.client.post('/api/handover/withdraw', {operation_ref: op});
  await expectFail(next.client.post('/api/handover/claim', {handover_code: code.handover_code}), 'invalid_code');
  const view = await old.client.get(`/api/handover/status?operation_ref=${op}`);
  assert.equal(view.state, 'withdrawn');

  const op2 = 'op-withdraw-after';
  await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op2});
  await old.client.post('/api/handover/authorize', {operation_ref: op2, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op2, categories: ['position']});
  const code2 = await old.client.post('/api/handover/code', {operation_ref: op2});
  await next.client.post('/api/handover/claim', {handover_code: code2.handover_code});
  // 应用侧 claim 成功即已确认接收，撤回必须被拒，收据仍然存在。
  const after = await expectFail(old.client.post('/api/handover/withdraw', {operation_ref: op2}), 'state_completed');
  assert.equal(after.status, 409);
  const receiptView = await next.client.get(`/api/handover/status?operation_ref=${op2}`);
  assert.equal(receiptView.state, 'completed');
  assert.ok(receiptView.receipt);
});

test('未发起迁移的读者：新应用侧无任何提示，也无法枚举旧账户或他人办理', async () => {
  const {bases} = globalThis.__stack;
  // resident-unseen 从未办理过迁移，应用侧没有任何导入或提示。
  const fresh = await login('new-reading', bases.app['new-reading'], 'resident-unseen', SECRETS['new-reading']);
  const imports = await fresh.client.get('/api/imports');
  assert.deepEqual(imports.shelf, [], '没有迁移就没有任何导入与提示');

  // 非参与方应用猜测他人办理编号：统一 404，无法区分“不存在”与“无权查看”。
  const outsider = await login('reader-alt', bases.app['reader-alt'], 'resident-unseen', SECRETS['reader-alt']);
  const probe = await expectFail(
    outsider.client.get('/api/handover/status?operation_ref=handover-44'),
    'unknown_handover',
  );
  assert.equal(probe.status, 404);
  const probeMissing = await expectFail(
    outsider.client.get('/api/handover/status?operation_ref=does-not-exist'),
    'unknown_handover',
  );
  assert.equal(probeMissing.status, 404);

  // 即使是参与方应用，没办过迁移的读者查询不存在的编号也拿到同样的 404。
  const selfProbe = await expectFail(
    fresh.client.get('/api/handover/status?operation_ref=op-never'),
    'unknown_handover',
  );
  assert.equal(selfProbe.status, 404);
});

test('接任方长期看不到其他应用标识，内部导出接口拒绝读者令牌', async () => {
  const {bases} = globalThis.__stack;
  const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);
  const oldBase = bases.app['reader-old'];
  // 读者令牌不能直接打旧应用内部接口。
  await expectFail(
    appClient(oldBase, next.token, SECRETS['reader-old']).post('/internal/export', {
      operation_ref: 'x',
      reader_sub: 'whatever',
      categories: ['position'],
    }),
    'invalid_service_token',
  );
});

test('幂等恢复：complete 响应丢失后凭同一办理编号仍可拿回收据', async () => {
  const {bases, broker} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-oe', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-oe', SECRETS['new-reading']);
  const op = 'op-recovery';
  await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op});
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  const code = await old.client.post('/api/handover/code', {operation_ref: op});
  const claimed = await next.client.post('/api/handover/claim', {handover_code: code.handover_code});
  assert.equal(claimed.operation_ref, op);

  // 直接用中介状态机模拟“响应丢失后再次确认”，收据保持不变。
  const again = broker.store.complete(op, 'new-reading', claimed.delivery_ref);
  assert.equal(again.repeated, true);
  const view = await next.client.get(`/api/handover/status?operation_ref=${op}`);
  assert.equal(view.receipt.delivery_ref, claimed.delivery_ref);
});

test('取数失败回退：旧应用暂时故障后，重新确认仍可完成办理', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-px', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-px', SECRETS['new-reading']);
  const op = 'op-export-retry';
  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'moor-guide', page: 7}});
  await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op});
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});

  await old.client.post('/test/export-failure', {reason: '旧应用维护中'});
  const code1 = await old.client.post('/api/handover/code', {operation_ref: op});
  const failed = await expectFail(next.client.post('/api/handover/claim', {handover_code: code1.handover_code}), 'export_failed');
  assert.equal(failed.status, 502);
  await old.client.del('/test/export-failure');

  // 回退后原码已作废，读者重新走确认与领取，最终成功。
  const code2 = await old.client.post('/api/handover/code', {operation_ref: op});
  const claimed = await next.client.post('/api/handover/claim', {handover_code: code2.handover_code});
  const moor = claimed.receipt ? null : null;
  void moor;
  const imports = await next.client.get('/api/imports');
  const allItems = imports.shelf.flatMap((group) => group.items);
  assert.ok(allItems.some((item) => item.item === 'moor-guide'), '故障恢复后本次资料完成导入');
  const view = await next.client.get(`/api/handover/status?operation_ref=${op}`);
  assert.equal(view.state, 'completed');
});

test('交付后中断恢复：停在 delivered 的办理可凭编号补开收据，且收据一致', async () => {
  const {bases, broker} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-recover', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-recover', SECRETS['new-reading']);
  await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'coast-guide', page: 21}});
  const op = 'op-delivered-recovery';
  await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op});
  await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
  const code = await old.client.post('/api/handover/code', {operation_ref: op});

  // 直接在中介层面模拟“资料已交付，但接任方确认响应丢失”的中断现场。
  const claimed = broker.store.claim({
    code: code.handover_code,
    clientId: 'new-reading',
    subject: (await next.client.get('/api/me')).pairwise_sub,
    registry: broker.registry,
  });
  broker.store.consumeGrant(claimed.grant);
  broker.store.markDelivered(op, 'snap-stuck');
  assert.equal(broker.store.get(op).state, 'delivered');

  // 原领取码已无法再用，读者凭办理编号在新应用侧完成确认。
  await expectFail(next.client.post('/api/handover/claim', {handover_code: code.handover_code}), 'invalid_code');
  const recovered = await next.client.post('/api/handover/complete', {
    operation_ref: op,
    delivery_ref: 'received-recovery-1',
  });
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.receipt.delivery_ref, 'received-recovery-1');
  // 再次恢复（响应又丢）拿到同一张收据。
  const again = await next.client.post('/api/handover/complete', {
    operation_ref: op,
    delivery_ref: 'received-recovery-1',
  });
  assert.equal(again.receipt.delivery_ref, 'received-recovery-1');
});

test('安全边界：错误密钥、过期/伪造令牌、越权内部接口一律拒绝', async () => {
  const {bases} = globalThis.__stack;
  const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);

  // 错误的应用密钥：直连中介验证（应用后端会用自身配置的密钥，错误密钥只可能出现在直连场景）。
  await expectFail(
    call(bases.broker, 'POST', '/handover/withdraw', {
      token: old.token,
      headers: {'X-Client-Secret': 'wrong-secret'},
      body: {operation_ref: 'whatever'},
    }),
    'client_auth_failed',
  );
  // 伪造的访问令牌。
  await expectFail(
    appClient(bases.app['reader-old'], 'not-a-real-jwt', SECRETS['reader-old']).get('/api/me'),
    'invalid_session',
  );
  // 读者令牌不能打旧应用内部导出接口（服务令牌专用）。
  await expectFail(
    appClient(bases.app['reader-old'], next.token, SECRETS['reader-old']).post('/internal/export', {
      operation_ref: 'x',
      reader_sub: 'whatever',
      categories: ['position'],
    }),
    'invalid_service_token',
  );
  // 入口别名应用没有导出/接收资格，不能发起移交。
  const alt = await login('reader-alt', bases.app['reader-alt'], 'resident-uk', SECRETS['reader-alt']);
  await expectFail(
    alt.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position']}),
    'role_not_qualified',
  );
});

test('公开入口迁移：scope_changes 中入口变更而 sector 不变，读者标识与进度连续', async () => {
  const {bases} = globalThis.__stack;
  const discovery = await call(bases.broker, 'GET', '/.well-known/federation');
  assert.ok(Array.isArray(discovery.clients));
  const oldApp = discovery.clients.find((client) => client.client_id === 'reader-old');
  assert.equal(oldApp.sector, 'sector-a');
  // 资料里 reader-old 的入口改为 north-books，但 sector 仍是 sector-a。
  const changed = await readSource('applications');
  const change = changed.scope_changes.find((item) => item.client_id === 'reader-old');
  assert.equal(change.sector, oldApp.sector);
  assert.notEqual(change.entry, oldApp.entry);

  const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
  const me = await old.client.get('/api/me');
  const shelf = await old.client.get('/api/shelf');
  assert.ok(shelf.shelf.some((group) => group.items.some((item) => item.item === 'bird-guide')), '入口换名后历史进度仍在同一标识下');
  assert.equal(me.entry, 'https://books-old.invalid');
});
