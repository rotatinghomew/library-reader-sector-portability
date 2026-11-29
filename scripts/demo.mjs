import {startStack} from '../src/main.mjs';
import {login, expectFail} from '../test/helpers.mjs';

const SECRETS = {
  'reader-old': 'dev-secret-reader-old',
  'reader-alt': 'dev-secret-reader-alt',
  'new-reading': 'dev-secret-new-reading',
};

const styles = {
  title: (text) => `\n\x1b[1;36m▌ ${text}\x1b[0m`,
  ok: (text) => `  \x1b[32m✓\x1b[0m ${text}`,
  warn: (text) => `  \x1b[33m✗\x1b[0m ${text}`,
  dim: (text) => `  \x1b[2m${text}\x1b[0m`,
};

async function main() {
  const stack = await startStack({silent: true});
  const {bases} = stack;
  try {
    console.log(styles.title('场景一：日常认证——每个身份范围给稳定标识，跨范围不可推知'));
    const old = await login('reader-old', bases.app['reader-old'], 'resident-uk', SECRETS['reader-old']);
    const alt = await login('reader-alt', bases.app['reader-alt'], 'resident-uk', SECRETS['reader-alt']);
    const next = await login('new-reading', bases.app['new-reading'], 'resident-uk', SECRETS['new-reading']);
    const oldMe = await old.client.get('/api/me');
    const altMe = await alt.client.get('/api/me');
    const newMe = await next.client.get('/api/me');
    console.log(styles.ok(`reader-old 与 reader-alt 同属 sector-a，标识一致：${oldMe.pairwise_sub === altMe.pairwise_sub}`));
    console.log(styles.ok(`新运营方 new-reading 属 sector-b，标识不同：${oldMe.pairwise_sub !== newMe.pairwise_sub}`));
    console.log(styles.dim(`两边标识均不含街道编号 resident-uk：${!JSON.stringify([oldMe, newMe]).includes('resident-uk')}`));

    console.log(styles.title('场景二：读者授权按类别移交读书进度（旧应用 → 接任应用）'));
    await old.client.post('/api/shelf/seed', {category: 'position', item: {item: 'bird-guide', page: 43}});
    await old.client.post('/api/shelf/seed', {category: 'note', item: {item: 'bird-guide', text: '候鸟'}});
    const op = 'demo-handover-1';
    await old.client.post('/api/handover/start', {
      other_client_id: 'new-reading',
      categories: ['position', 'note'],
      operation_ref: op,
    });
    console.log(styles.ok('旧侧发起办理，读者本次只同意 position（note 留在旧应用）'));
    await old.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
    await next.client.post('/api/handover/authorize', {operation_ref: op, categories: ['position']});
    const code = await old.client.post('/api/handover/code', {operation_ref: op});
    const claimed = await next.client.post('/api/handover/claim', {handover_code: code.handover_code});
    console.log(styles.ok(`接任方导入 ${claimed.imported_count} 条 position，收据编号 ${claimed.delivery_ref}`));
    const imports = await next.client.get('/api/imports');
    const items = imports.shelf.flatMap((group) => group.items);
    console.log(styles.dim(`交付物不含旧账号字段：${items.every((item) => !('reader_id' in item))}`));

    console.log(styles.title('场景三：移交机制不是可重复查询的对照库'));
    const reuse = await expectFail(
      next.client.post('/api/handover/claim', {handover_code: code.handover_code}),
      'invalid_code',
    );
    console.log(styles.warn(`同一领取码再用被拒（${reuse.code}），同一次同意读不到旧应用后续新增进度`));
    const outsider = await login('reader-alt', bases.app['reader-alt'], 'resident-uk', SECRETS['reader-alt']);
    const probe = await expectFail(
      outsider.client.get(`/api/handover/status?operation_ref=${op}`),
      'unknown_handover',
    );
    console.log(styles.warn(`非参与方查询办理得到统一 ${probe.code}，无法枚举他人是否迁移`));

    console.log(styles.title('场景四：交付前可撤回；交付后撤回不能掩盖已发生的移交'));
    const op2 = 'demo-handover-2';
    await old.client.post('/api/handover/start', {other_client_id: 'new-reading', categories: ['position'], operation_ref: op2});
    await old.client.post('/api/handover/authorize', {operation_ref: op2, categories: ['position']});
    await next.client.post('/api/handover/authorize', {operation_ref: op2, categories: ['position']});
    const code2 = await old.client.post('/api/handover/code', {operation_ref: op2});
    await old.client.post('/api/handover/withdraw', {operation_ref: op2});
    const withdrawn = await expectFail(next.client.post('/api/handover/claim', {handover_code: code2.handover_code}), 'invalid_code');
    console.log(styles.warn(`交付前撤回生效，领取码立即作废（${withdrawn.code}）`));
    const late = await expectFail(old.client.post('/api/handover/withdraw', {operation_ref: op}), 'state_completed');
    console.log(styles.warn(`已完成的办理撤回被拒（${late.code}），收据仍可由双方查询`));
    const receipt = await next.client.get(`/api/handover/status?operation_ref=${op}`);
    console.log(styles.ok(`接任方查到收据：${receipt.receipt.operation_ref} / ${receipt.receipt.delivery_ref}`));

    console.log(styles.title('场景五：没办过迁移的人不被归并、不被提示旧账户'));
    const fresh = await login('new-reading', bases.app['new-reading'], 'resident-never', SECRETS['new-reading']);
    const empty = await fresh.client.get('/api/imports');
    console.log(styles.ok(`新居民书架为空（${empty.shelf.length} 条），系统不返回任何旧账户提示`));

    console.log('\n\x1b[1;32m演示完成。\x1b[0m 完整断言见 test/ 下三套测试。\n');
  } finally {
    await stack.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
