// 关注暂存：真实 store、调度器和控制桥，出网边界使用离线替身。
import assert from 'node:assert/strict';
import { build, transform } from 'esbuild';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-watchlist-'));
const realImmediate = setImmediate;
let now = new Date(2026, 11, 15, 12).getTime();
const originalNow = Date.now;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const timers = new Map();
let timerId = 0;
Date.now = () => now;
globalThis.setTimeout = (fn, ms = 0) => {
  const id = ++timerId;
  timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
  return id;
};
globalThis.clearTimeout = (id) => timers.delete(id);
const drain = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); await new Promise(realImmediate); };
async function advance(ms) {
  const end = now + ms;
  for (;;) {
    const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    timers.delete(due[0]);
    now = Math.max(now, due[1].at);
    due[1].fn();
    await drain();
  }
  now = end;
  await drain();
}
const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key), clear: () => memory.clear(),
};
const sends = [];
let chatResult = null;
globalThis.window = {
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, setTimeout, clearTimeout,
  electron: {
    camoufoxCall: async (action, payload) => {
      if (action === 'chat') {
        sends.push(payload);
        if (chatResult) return chatResult;
      }
      return { ok: true, code: 0, sent: action === 'chat', method: 'browser-chat' };
    },
    notify: async () => ({ ok: true }),
  },
};
globalThis.document = {
  addEventListener() {}, removeEventListener() {}, visibilityState: 'visible',
  documentElement: { getAttribute: () => 'light' },
};
let passed = 0;
const failures = [];
async function test(name, run) {
  try { await run(); passed++; }
  catch (error) { failures.push(`${name}: ${error.message}`); }
}
try {
  const bundle = join(temporary, 'logic.cjs');
  await build({
    stdin: {
      resolveDir: root, loader: 'ts', contents: `
export { useDataStore } from './src/store/useDataStore';
export { useAutoChatStore } from './src/store/useAutoChatStore';
export { useSettingsStore } from './src/store/useSettingsStore';
export { useAppStore } from './src/store/useAppStore';
export { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
export { claimDelivery, releaseDelivery } from './src/lib/bossclaw/deliveryLock';
export { resetDeliveredSinceRest } from './src/lib/bossclaw/deliveryThrottle';
export { fireAction } from './src/lib/scheduler';
export { installControlRuntime } from './src/lib/controlRuntime';
export { buildStatsSnapshot } from './src/lib/bossclaw/statsAggregate';
export { resolveFirstContactResult } from './src/lib/bossclaw/firstContactResult';
export { platformSupports } from './src/lib/bossclaw/platforms';
`,
    },
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, define: { 'import.meta.env.DEV': 'false' },
  });
  const M = require(bundle);
  const { useDataStore: D, useAutoChatStore: A, useSettingsStore: C } = M;
  const item = (id, status = 'pending', patch = {}) => ({
    id, status, createdAt: now - 1000, deliveryGreeting: '您好，希望有机会进一步沟通，谢谢。',
    job: { platform: 'boss', jobId: id, title: 'Java 工程师', company: '离线夹具公司', location: '武汉',
      url: `https://offline.invalid/job_detail/${id}.html`, description: '完整岗位职责，Java 服务端开发。' },
    ...patch,
  });
  const current = (id) => D.getState().pending.find((p) => p.id === id);
  async function reset(records = []) {
    A.getState().stop();
    await drain();
    D.getState().hydrateFromFile(records, {});
    M.useAppStore.setState({ autoAssist: false });
    C.setState({ config: { ...M.DEFAULT_CONFIG, executionMode: 'auto', hrAutoReply: false,
      activeHours: { enabled: false }, batchRest: { enabled: false },
      singleJobValidationCompletedAt: now - 1000, betweenJobsSeconds: 15 } });
    M.resetDeliveredSinceRest();
    sends.length = 0;
    chatResult = null;
    now += 120_000;
  }
  M.installControlRuntime();
  const dispatch = (action, params) => window.__bossclawControl.dispatch({ action, params });

  await test('提供明确的暂存与放行 store 动作', () => {
    assert.equal(typeof D.getState().watchlistPending, 'function');
    assert.equal(typeof D.getState().releaseWatchlisted, 'function');
    assert.equal(typeof D.getState().removeWatchlisted, 'function');
  });
  if (typeof D.getState().watchlistPending === 'function') {
    for (const status of ['pending', 'approved', 'approved_queue', 'opened', 'failed']) {
      await test(`${status} 可暂存且保留完整内容`, async () => {
        const p = item('hold', status, { starred: true });
        await reset([p]);
        assert.equal(D.getState().watchlistPending('hold').ok, true);
        assert.equal(current('hold').status, 'watchlisted');
        assert.deepEqual(current('hold').job, p.job);
        assert.equal(current('hold').deliveryGreeting, p.deliveryGreeting);
        assert.equal(current('hold').starred, true);
        assert.equal(D.getState().watchlistPending('hold').ok, true);
        assert.equal(D.getState().pending.length, 1);
      });
    }
    for (const patch of [{ status: 'sent' }, { sentAt: 1 }, { replySentAt: 1 }, { needsReview: true }, { riskBlocked: true }]) {
      await test(`拒绝暂存已发送或风险待核对 ${JSON.stringify(patch)}`, async () => {
        await reset([item('blocked', 'pending', patch)]);
        assert.equal(D.getState().watchlistPending('blocked').ok, false);
        assert.notEqual(current('blocked').status, 'watchlisted');
      });
    }
    await test('待核实岗位不能从单步自动沟通或定时队列旁路重发', async () => {
      await reset([item('review', 'approved_queue', { needsReview: true, retryable: false })]);
      A.getState().chatOne(current('review'));
      await drain();
      assert.equal(sends.length, 0);
      assert.equal(A.getState().chatRunning, false);
      A.getState().start({ consumeQueue: true, maxCount: 1 });
      await advance(180_000);
      assert.equal(sends.length, 0);
      assert.equal(current('review').needsReview, true);
      assert.equal(A.getState().chatRunning, false);
    });
    await test('自动沟通收到未确认气泡时停下并保留待核实，不进入普通重试', async () => {
      await reset([item('bubble', 'approved')]);
      chatResult = { ok: false, sent: false, code: 501, needsReview: true, message: '未确认新增文字气泡' };
      A.getState().chatOne(current('bubble'));
      await advance(180_000);
      assert.equal(sends.length, 1);
      assert.equal(current('bubble').needsReview, true);
      assert.equal(current('bubble').retryable, false);
      A.getState().chatOne(current('bubble'));
      await advance(180_000);
      assert.equal(sends.length, 1, '再次点沟通不触发第二次发送');
    });
    await test('控制桥通用更新不能清除待核实或改写发送证据，普通备注仍可编辑', async () => {
      await reset([item('protected-review', 'failed', { needsReview: true }), item('protected-sent', 'sent', { sentAt: now - 1000 })]);
      for (const patch of [{ needsReview: false }, { riskBlocked: false }, { status: 'approved_queue' }, { sentAt: 0 }]) {
        assert.equal((await dispatch('dataPendingUpdate', { id: 'protected-review', patch })).applied, false);
      }
      assert.equal((await dispatch('dataPendingUpdate', { id: 'protected-sent', patch: { status: 'pending' } })).applied, false);
      assert.equal((await dispatch('dataPendingUpdate', { id: 'protected-review', patch: { userNote: '人工核对中' } })).applied, true);
      assert.equal(current('protected-review').needsReview, true);
    });
    await test('已有发送记录的单步沟通仅巡检，不重复首招且不丢投递历史', async () => {
      for (const needsReply of [false, true]) {
        await reset([item('contacted', 'sent', { sentAt: now - 60_000 })]);
        const sentAt = current('contacted').sentAt;
        chatResult = { ok: true, checked: true, sent: false, code: 0, needsReply,
          hrLastMessage: needsReply ? '请介绍一下项目经历' : '', hrHistory: [] };
        A.getState().chatOne(current('contacted'));
        await advance(180_000);
        assert.equal(sends.length, 1);
        assert.equal(sends[0].mode, 'check', '只有只读会话检查，无auto/reply发送');
        assert.equal(current('contacted').status, 'sent');
        assert.equal(current('contacted').sentAt, sentAt);
      }
    });
    await test('投递锁在途岗位不可暂存', async () => {
      await reset([item('locked', 'approved_queue')]);
      M.claimDelivery('locked', 'boss');
      try { assert.equal(D.getState().watchlistPending('locked').ok, false); }
      finally { M.releaseDelivery('locked', 'boss'); }
    });
    await test('通用 patch 与旧整表快照不能解除或删除暂存', async () => {
      await reset([item('protected')]);
      const old = D.getState().pending;
      D.getState().watchlistPending('protected');
      D.getState().updatePending('protected', { status: 'approved', deliveryGreeting: '只更新招呼语' });
      assert.equal(current('protected').status, 'watchlisted');
      assert.equal(current('protected').deliveryGreeting, '只更新招呼语');
      D.getState().setPending(old.map((p) => ({ ...p, status: 'approved_queue' })));
      assert.equal(current('protected').status, 'watchlisted');
      D.getState().setPending([]);
      assert.equal(current('protected').status, 'watchlisted');
      D.getState().removePending('protected');
      D.getState().removePendingMany(['protected']);
      assert.equal(current('protected').status, 'watchlisted');
      const removal = await dispatch('pendingRemove', { id: 'protected' });
      assert.equal(removal.applied, false);
    });
    await test('通用更新不能把已发送或风险岗位伪装成暂存', async () => {
      await reset([item('already-sent', 'sent', { sentAt: now - 500 }), item('risk', 'failed', { riskBlocked: true })]);
      D.getState().updatePending('already-sent', { status: 'watchlisted' });
      assert.equal(current('already-sent').status, 'sent');
      const change = await dispatch('dataPendingUpdate', { id: 'risk', patch: { status: 'watchlisted' } });
      assert.equal(change.applied, false);
      assert.equal(current('risk').status, 'failed');
      D.getState().setPending(D.getState().pending.map((p) => ({ ...p, status: 'watchlisted' })));
      assert.equal(current('already-sent').status, 'sent');
      assert.equal(current('risk').status, 'failed');
    });
    await test('移回待确认不启动投递', async () => {
      await reset([item('return', 'watchlisted')]);
      assert.equal(D.getState().releaseWatchlisted('return', 'pending').ok, true);
      assert.equal(current('return').status, 'pending');
      assert.equal(sends.length, 0);
      assert.equal(M.useAppStore.getState().autoAssist, false);
    });
    await test('只有显式放行才能入队并检查招呼语', async () => {
      await reset([item('release', 'watchlisted'), item('empty', 'watchlisted', { deliveryGreeting: '' })]);
      assert.equal(D.getState().releaseWatchlisted('empty', 'approved_queue').ok, false);
      assert.equal(current('empty').status, 'watchlisted');
      assert.equal(D.getState().releaseWatchlisted('release', 'approved_queue').ok, true);
      assert.equal(current('release').status, 'approved_queue');
      assert.equal(sends.length, 0);
    });
    await test('关注标记：暂存时写入、放行后保留，统计据此区分关注暂存与关注已投', async () => {
      await reset([item('mark', 'pending'), item('plain', 'pending')]);
      D.getState().watchlistPending('mark');
      const markedAt = current('mark').watchlistedAt;
      assert.equal(typeof markedAt, 'number', '暂存时应写入 watchlistedAt');
      const held = M.buildStatsSnapshot({ pending: D.getState().pending, taskRuns: [], directionPlan: null, config: null, range: 'all' });
      assert.equal(held.attention.held, 1, '仍在暂存 → 关注暂存 1');
      now += 60_000;
      D.getState().releaseWatchlisted('mark', 'approved_queue');
      assert.equal(current('mark').watchlistedAt, markedAt, '放行后标记保留且不被改写');
      D.getState().updatePending('mark', { status: 'sent', sentAt: now });
      D.getState().updatePending('plain', { status: 'sent', sentAt: now });
      const delivered = M.buildStatsSnapshot({ pending: D.getState().pending, taskRuns: [], directionPlan: null, config: null, range: 'all' });
      assert.equal(delivered.attention.delivered, 1, '经过暂存后投出 → 关注已投 1（未经暂存的不计）');
      assert.equal(delivered.attention.held, 0);
    });
    await test('控制桥 statsExport 支持今天 / 自定义范围与按投递时间选岗，非法日期如实拒绝', async () => {
      const DAY = 86_400_000;
      await reset([
        item('late', 'sent', { createdAt: now - 2 * DAY, sentAt: now - 60_000 }),
        item('old', 'sent', { createdAt: now - 2 * DAY, sentAt: now - 5 * DAY }),
        item('fresh', 'pending', { createdAt: now - 60_000 }),
      ]);
      const bySent = await dispatch('statsExport', { range: 'today', axis: 'sent', kind: 'summary' });
      assert.equal(bySent.applied, true);
      assert.equal(bySent.next.axis, 'sent');
      assert.equal(bySent.next.total, 1, '按投递时间：今天只含今天投出的（前天采的那个）');
      const byCreated = await dispatch('statsExport', { range: 'today', kind: 'summary' });
      assert.equal(byCreated.next.total, 1, '按加入时间：今天只含今天加入的待确认岗位');
      const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const from = fmt(new Date(now - 6 * DAY));
      const to = fmt(new Date(now));
      const custom = await dispatch('statsExport', { range: 'custom', axis: 'sent', from, to, kind: 'detail' });
      assert.equal(custom.applied, true);
      assert.equal(custom.next.total, 2, '自定义近 6 天·按投递时间：两次投递都在范围内');
      assert.equal(custom.next.filename.includes('按投递时间'), true, '文件名带选岗依据');
      assert.equal((await dispatch('statsExport', { range: 'custom', from: '2026-13-45', to })).applied, false, '不存在的日期被拒绝');
      assert.equal((await dispatch('statsExport', { range: 'custom', from: to, to: from })).applied, false, '起止颠倒被拒绝');
      assert.equal((await dispatch('statsExport', { range: 'custom', axis: 'sent' })).applied, false, '自定义缺日期被拒绝');
      assert.equal((await dispatch('statsExport', { range: '7d', axis: 'bogus' })).applied, false, '非法选岗依据如实拒绝，不静默回落');
    });
    await test('标记引入前就在暂存区的岗位：放行时补记，投出后计入关注已投', async () => {
      await reset([item('legacy', 'watchlisted')]);
      assert.equal(current('legacy').watchlistedAt, undefined, '升级前已在暂存，无标记');
      assert.equal(D.getState().releaseWatchlisted('legacy', 'approved_queue').ok, true);
      assert.equal(typeof current('legacy').watchlistedAt, 'number', '放行时补记标记');
      D.getState().updatePending('legacy', { status: 'sent', sentAt: now });
      const snap = M.buildStatsSnapshot({ pending: D.getState().pending, taskRuns: [], directionPlan: null, config: null, range: 'all' });
      assert.equal(snap.attention.delivered, 1);
    });
    await test('关注标记与已投出岗位受控制桥守卫：不能伪造关注已投，不能把已投出岗位重新批准', async () => {
      await reset([item('done', 'sent', { sentAt: now - 1000 }), item('todo', 'pending')]);
      const forge = await dispatch('dataPendingUpdate', { id: 'done', patch: { watchlistedAt: now - 5000 } });
      assert.equal(forge.applied, false, '通用更新不能写入关注标记');
      assert.equal(current('done').watchlistedAt, undefined);
      const again = await dispatch('pendingApprove', { id: 'done' });
      assert.equal(again.applied, false, '已投出岗位不能重新批准');
      assert.equal(current('done').status, 'sent', '状态不变，不会对同一位 HR 再发一遍');
      assert.deepEqual(again.next.delivered, ['done']);
      const normal = await dispatch('pendingApprove', { id: 'todo' });
      assert.equal(normal.applied, true, '普通待确认岗位照常批准');
      const bySent = await dispatch('statsExport', { range: 'all', axis: 'sent', kind: 'summary' });
      assert.equal(bySent.next.total, 1, '按投递时间：只有真正已投出的那一个');
    });
    await test('重复采集不复制或放行暂存岗位', async () => {
      const saved = item('duplicate', 'watchlisted');
      await reset([saved]);
      D.getState().addPendingItem({ ...saved, id: 'new-id', status: 'pending' });
      assert.equal(D.getState().pending.length, 1);
      assert.equal(current('duplicate').status, 'watchlisted');
    });
    await test('仅专门移除动作删除暂存记录', async () => {
      await reset([item('remove', 'watchlisted'), item('ordinary')]);
      assert.equal(D.getState().removeWatchlisted('ordinary').ok, false);
      assert.equal(D.getState().removeWatchlisted('remove').ok, true);
      assert.equal(current('remove'), undefined);
      assert.ok(current('ordinary'));
    });
  }
  await test('通用批准和更新接口拒绝放行暂存', async () => {
    await reset([item('held', 'watchlisted'), item('normal')]);
    const approval = await dispatch('pendingApprove', { ids: ['held', 'normal'] });
    assert.equal(current('held').status, 'watchlisted');
    assert.equal(current('normal').status, 'approved');
    const update = await dispatch('dataPendingUpdate', { id: 'held', patch: { status: 'approved_queue' } });
    assert.equal(update.applied, false);
    assert.equal(current('held').status, 'watchlisted');
    assert.equal(approval.applied, true);
  });
  await test('通用新增拒绝直接注入暂存和风险暂存', async () => {
    await reset();
    D.getState().setPending([item('from-table', 'watchlisted')]);
    assert.equal(current('from-table'), undefined);
    for (const patch of [{}, { riskBlocked: true }, { sentAt: now - 100 }]) {
      const p = item('injected', 'watchlisted', patch);
      const result = await dispatch('dataPendingAdd', { item: p });
      assert.equal(result.applied, false);
      assert.equal(current('injected'), undefined);
      D.getState().addPendingItem(p);
      assert.equal(current('injected'), undefined);
    }
  });
  await test('拒绝接口如实跳过暂存并报告实际更新', async () => {
    await reset([item('held', 'watchlisted'), item('normal')]);
    const heldOnly = await dispatch('pendingReject', { id: 'held' });
    assert.equal(heldOnly.applied, false);
    assert.equal(current('held').status, 'watchlisted');
    const mixed = await dispatch('pendingReject', { ids: ['held', 'normal'] });
    assert.equal(mixed.applied, true);
    assert.deepEqual(mixed.next.updated, ['normal']);
    assert.deepEqual(mixed.next.held, ['held']);
    assert.equal(current('normal').status, 'rejected');
  });
  await test('整表刷新可更新暂存资料但不解除暂存', async () => {
    await reset([item('refresh', 'watchlisted')]);
    D.getState().setPending(D.getState().pending.map((p) => ({ ...p,
      job: { ...p.job, company: '刷新后的公司', description: '刷新后的完整岗位正文' },
      deliveryGreeting: '更新后的招呼语', status: 'approved_queue', sentAt: now,
    })));
    assert.equal(current('refresh').status, 'watchlisted');
    assert.equal(current('refresh').job.company, '刷新后的公司');
    assert.equal(current('refresh').job.description, '刷新后的完整岗位正文');
    assert.equal(current('refresh').deliveryGreeting, '更新后的招呼语');
    assert.equal(current('refresh').sentAt, undefined);
  });
  await test('按 ids 提升保留暂存与未选中记录', async () => {
    await reset([item('held', 'watchlisted'), item('selected', 'approved'), item('unselected', 'approved')]);
    await dispatch('pendingPromote', { ids: ['selected'] });
    assert.equal(D.getState().pending.length, 3);
    assert.equal(current('held').status, 'watchlisted');
    assert.equal(current('selected').status, 'approved_queue');
    assert.equal(current('unselected').status, 'approved');
  });
  await test('定时投递忽略暂存，普通对照能发送', async () => {
    await reset([item('held', 'watchlisted'), item('normal', 'approved_queue')]);
    await M.fireAction({ name: '离线定时', action: 'deliver', limitPerRun: 1, platforms: [] });
    await advance(90_000);
    assert.deepEqual(sends.map((p) => p.jobId), ['normal']);
    assert.equal(current('held').status, 'watchlisted');
    assert.equal(A.getState().chatRunning, false);
  });
  await test('单条沟通准备期间拒绝暂存，结束后释放锁', async () => {
    await reset([item('single', 'approved')]);
    A.getState().chatOne(current('single'));
    assert.equal(D.getState().watchlistPending('single').ok, false);
    await advance(90_000);
    assert.equal(sends.length, 1);
    assert.equal(current('single').status, 'sent');
    assert.equal(M.claimDelivery('single', 'boss'), true, '单条 finally 已释放共享锁');
    M.releaseDelivery('single', 'boss');
  });
  await test('单条沟通与显式 id 控制桥都拒绝暂存旧快照', async () => {
    await reset([item('held', 'watchlisted')]);
    A.getState().chatOne(item('held', 'approved'));
    await advance(90_000);
    assert.equal(sends.length, 0);
    const result = await dispatch('autochatStep', { id: 'held' });
    assert.equal(result.applied, false);
    await advance(90_000);
    assert.equal(sends.length, 0);
  });
  await test('文件恢复保留暂存与完整 JD 且不计入普通待确认', async () => {
    const saved = item('persisted', 'watchlisted');
    await reset();
    D.getState().hydrateFromFile(JSON.parse(JSON.stringify([saved])), {});
    assert.deepEqual(current('persisted'), saved);
    assert.equal(D.getState().stats.pending, 0);
    const snapshot = M.buildStatsSnapshot({ pending: [saved], taskRuns: [], now, range: 'all' });
    assert.ok(JSON.stringify(snapshot).includes('watchlisted'));
  });
  await test('实际文件保存、重新加载与损坏回退保留暂存', async () => {
    const dataDir = join(temporary, 'queue-profile');
    const oldLoad = Module._load;
    Module._load = function (name, parent, isMain) {
      if (name === 'electron') return { app: { getPath: () => dataDir } };
      return oldLoad.call(this, name, parent, isMain);
    };
    let queue;
    try { queue = require(join(root, 'electron', 'queueStore.cjs')); }
    finally { Module._load = oldLoad; }
    const saved = item('on-disk', 'watchlisted', { starred: true });
    const full = (seq, records) => JSON.stringify({ version: 2, seq, updatedAt: now, pending: records, qualifiedExports: {} });
    assert.equal((await queue.save(full(1, [saved]), 1)).ok, true);
    assert.deepEqual(queue.load().data.pending, [saved]);
    const backup = JSON.stringify(queue.load().data);
    const updated = { ...saved, deliveryGreeting: '更新后的暂存招呼语', job: { ...saved.job, description: '更新后的完整 JD' } };
    assert.equal((await queue.savePatch(JSON.stringify({ version: 2, seq: 2, updatedAt: now, upserts: [updated], deletes: [] }), 2)).ok, true);
    assert.deepEqual(queue.load().data.pending, [updated]);
    writeFileSync(queue._paths.itemPath('on-disk'), '{invalid');
    const fallback = queue.load();
    assert.equal(fallback.ok, true);
    assert.equal(fallback.recovered, true);
    assert.deepEqual(fallback.data.pending, [saved]);
    await reset();
    D.getState().hydrateFromFile(JSON.parse(backup).pending, {});
    assert.equal(current('on-disk').status, 'watchlisted');
    assert.equal(current('on-disk').job.description, saved.job.description);
    assert.equal(current('on-disk').starred, true);
  });
  const workbench = readFileSync(join(root, 'src/pages/Workbench.tsx'), 'utf8');
  const from = workbench.indexOf('  const deliverCamoufox = async');
  const to = workbench.indexOf('  /** 通道 C：', from);
  assert.ok(from >= 0 && to > from, '找到实际工作台 Camoufox 函数');
  const compiledCfx = await transform(workbench.slice(from, to) + '\nglobalThis.deliverCamoufox = deliverCamoufox;', { loader: 'ts' });
  for (const scenario of ['ready-failure', 'cancelled', 'success', 'throw', 'held-during-status']) {
    await test(`工作台准备阶段持锁且结束释放：${scenario}`, async () => {
      await reset([item('cfx', 'approved_queue')]);
      let claimed = false;
      let releases = 0;
      let dispatched = 0;
      let holdResult;
      const context = vm.createContext({
        useDataStore: D, useSettingsStore: C,
        shouldPreferStealthChannel: () => true,
        extractEncryptJobId: () => 'cfx',
        claimDelivery: (id, pf) => { const ok = M.claimDelivery(id, pf); claimed = ok; return ok; },
        releaseDelivery: (id, pf) => { releases++; M.releaseDelivery(id, pf); },
        camoufoxStatus: async () => {
          assert.equal(claimed, true, '引擎状态异步等待前已持锁');
          holdResult = D.getState().watchlistPending('cfx');
          if (scenario === 'held-during-status') {
            D.getState().hydrateFromFile([item('cfx', 'watchlisted')], {});
          }
          return { ready: scenario !== 'ready-failure' };
        },
        camoufoxSend: async () => {
          dispatched++;
          if (scenario === 'throw') throw new Error('offline-send-failure');
          return { ok: true, sent: true, outcome: 'sent', textConfirmed: true };
        },
        platformSupports: M.platformSupports,
        resolveFirstContactResult: M.resolveFirstContactResult,
        awaitDeliveryGap: async () => {},
        deliveryAbortRef: { current: scenario === 'cancelled' },
        deliveryInFlightRef: { current: false },
        setApplyStage() {}, addLog() {}, recomputeStats() {}, pauseAssist() {}, requestRunNext() {},
        useAppStore: { getState: () => ({ autoAssist: false }) },
        handleDelivered: () => {},
        updatePending: (id, patch) => D.getState().updatePending(id, patch),
        isCamoufoxStopCode: () => false,
      });
      vm.runInContext(compiledCfx.code, context);
      await context.deliverCamoufox(current('cfx'));
      assert.equal(holdResult.ok, false, '准备中岗位拒绝暂存');
      assert.equal(releases, 1);
      assert.equal(dispatched, ['success', 'throw'].includes(scenario) ? 1 : 0);
      assert.equal(M.claimDelivery('cfx', 'boss'), true, '结束后共享锁确已释放');
      M.releaseDelivery('cfx', 'boss');
      if (scenario === 'throw') {
        assert.equal(current('cfx').needsReview, true, '请求中断后发送结果待核实');
        assert.equal(D.getState().watchlistPending('cfx').ok, false, '待核实保护仍生效，不因锁释放而解除');
      } else if (scenario !== 'held-during-status') {
        assert.equal(D.getState().watchlistPending('cfx').ok, true, '未发送或成功已由桩处理时可暂存');
      }
    });
  }
  A.getState().stop();
} finally {
  Date.now = originalNow;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  rmSync(temporary, { recursive: true, force: true });
}
console.log(`[关注暂存] 通过 ${passed} 项，失败 ${failures.length} 项`);
for (const failure of failures) console.error('FAIL ' + failure);
process.exit(failures.length ? 1 : 0);
