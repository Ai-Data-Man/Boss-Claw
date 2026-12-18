// scheduled-chat-regression.mjs —— 定时沟通消费/结束 + 自动跟聊关闭语义 + 查看会话行为回归
//
// 背景（2026-12-10 reopen，现场取证）：
//   · 定时「限量投递」触发后 259 个 approved_queue 岗位 0/0 空转：批量循环只吃 approved/opened，
//     空队列分支永远 sleep(IDLE_POLL_MS) 轮询，chatRunning 永久 true（「沟通又卡住了」）；
//   · hrAutoReply=false 的 needsReply 分支只记日志不发也不收口，code 700 落入通用失败把岗位标 failed；
//   · camoufoxView 阻塞至关窗 + in-flight 键 view:platform:global：第二次「查看详情」被当重复操作
//     拒绝后 Tasks 自动 external.open → 系统默认浏览器（用户报「只生效一次」）。
//
// 与源码锚点（queue-mgmt H/F/J 组）不同，本脚本直接驱动真实 store / scheduler / camoufox 客户端
// （esbuild bundle + window.electron 边界替换 + 假时钟），断言可观察行为，不测实现细节。
// 用法：node scripts/scheduled-chat-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

// ===== 假时钟（必须先于 bundle require 安装：store 的 sleep/pacer 读全局 setTimeout/Date.now）=====
const BASE = new Date(2026, 11, 10, 12, 0, 0, 0).getTime(); // 本地 12:00（活跃时段 8-23 内）
let fakeNow = BASE;
Date.now = () => fakeNow;
const timers = new Map();
let timerSeq = 0;
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, at: fakeNow + Math.max(0, Number(ms) || 0) }); return id; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
const realSetImmediate = globalThis.setImmediate?.bind(globalThis) ?? ((fn) => require('node:timers').setImmediate(fn));
const drain = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); await new Promise((r) => realSetImmediate(r)); };
/** 推进假时钟到 now+ms：按到期顺序触发定时器，每个回调后排空微任务/宏任务 */
async function advance(ms) {
  const target = fakeNow + ms;
  for (;;) {
    let dueId = null, dueAt = Infinity;
    for (const [id, t] of timers) if (t.at <= target && t.at < dueAt) { dueAt = t.at; dueId = id; }
    if (dueId == null) break;
    const t = timers.get(dueId); timers.delete(dueId);
    fakeNow = Math.max(fakeNow, t.at);
    t.fn();
    await drain();
  }
  fakeNow = Math.max(fakeNow, target);
  await drain();
}
/** 反复推进直到条件成立或模拟时长预算耗尽；返回是否达成 */
async function settle(pred, maxSimMs = 1800_000, stepMs = 1000) {
  let waited = 0;
  while (waited < maxSimMs) { await advance(stepMs); waited += stepMs; if (pred()) return true; }
  return pred();
}

// ===== 最小浏览器环境（对齐 agent-mode-regression：手写桩，无 DOM）=====
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
  key: (i) => Array.from(mem.keys())[i] ?? null,
  get length() { return mem.size; },
};
const llmCalls = [];
let llmHandler = null;
const sentNotifications = [];
const chatCalls = [];        // window.electron.camoufoxCall('chat', …) 记录
const chatWatchCalls = [];
const viewRequests = [];     // ('view', url) 底层调用记录
const viewPending = new Map(); // url -> resolve（测试手动放行 view 返回）
let chatResults = [];        // 每次 'chat' 调用弹出一个结果；空则默认成功
globalThis.window = {
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  setTimeout, clearTimeout,
  electron: {
    camoufoxCall: async (action, payload) => {
      if (action === 'chat') {
        chatCalls.push(payload);
        const result = chatResults.length ? chatResults.shift() : { ok: true, sent: true, code: 0, method: 'browser-chat' };
        return typeof result === 'function' ? result(payload) : result;
      }
      if (action === 'chatWatch') { chatWatchCalls.push(payload); return { ok: true }; }
      if (action === 'view') {
        viewRequests.push(String(payload?.url || ''));
        return new Promise((resolve) => viewPending.set(String(payload?.url || ''), resolve));
      }
      if (action === 'restart') return { ok: true };
      return { ok: true };
    },
    camoufoxStatus: async () => ({ python: true, camoufox: true, running: true, ready: true, engine: { loggedIn: true } }),
    llmProxy: async (url, payload) => {
      llmCalls.push({ url, payload });
      const h = llmHandler || (() => ({ status: 200, body: { choices: [{ message: { content: '{"outcome":"continue","reply":"好的，我把附件简历发您，请查收。","send_resume":true,"interview":false}' } }] } }));
      const r = await h(payload);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text: JSON.stringify(r.body), error: undefined };
    },
    notify: async (payload) => { sentNotifications.push(payload); return { ok: true }; },
  },
};
globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

// ===== bundle：真实 store / scheduler / camoufox 客户端 / 引擎路由 =====
const bundle = join(await (async (dir) => (await import('node:fs/promises')).mkdtemp(dir))(join(tmpdir(), 'bossclaw-sched-')), 'logic.cjs');
await build({
  stdin: {
    contents: [
      "export { useAutoChatStore } from './src/store/useAutoChatStore.ts';",
      "export { useDataStore } from './src/store/useDataStore.ts';",
      "export { useSettingsStore } from './src/store/useSettingsStore.ts';",
      "export { useRuntimeLogsStore } from './src/store/useRuntimeLogsStore.ts';",
      "export { useScheduleStore } from './src/store/useScheduleStore.ts';",
      "export { fireAction } from './src/lib/scheduler.ts';",
      "export { viewChannelFor } from './src/lib/bossclaw/engineRouting.ts';",
      "export { camoufoxView } from './src/lib/bossclaw/camoufox.ts';",
      "export { claimDelivery, releaseDelivery } from './src/lib/bossclaw/deliveryLock.ts';",
      "export { resetDeliveredSinceRest } from './src/lib/bossclaw/deliveryThrottle.ts';",
      "export { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults.ts';",
    ].join('\n'),
    resolveDir: root, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
  alias: { '@': join(root, 'src') },
});
const S = require(bundle);
const { useAutoChatStore, useDataStore, useSettingsStore, useRuntimeLogsStore, useScheduleStore, claimDelivery, releaseDelivery, resetDeliveredSinceRest, DEFAULT_CONFIG } = S;

// ===== 夹具与重置 =====
const MODEL = { apiKey: 'offline-key', model: 'm', provider: 'custom', baseUrl: 'https://offline.invalid', contextWindow: 128000 };
let cfgSeq = 0;
function resetStores(cfgOverrides = {}) {
  useAutoChatStore.getState().stop();
  useDataStore.getState().setPending([]);
  useRuntimeLogsStore.getState().clearChatLogs();
  useRuntimeLogsStore.getState().clearLogs();
  chatCalls.length = 0; chatWatchCalls.length = 0; viewRequests.length = 0; viewPending.clear();
  chatResults = []; llmCalls.length = 0; llmHandler = null; sentNotifications.length = 0;
  resetDeliveredSinceRest();
  useSettingsStore.getState().setConfig({
    ...DEFAULT_CONFIG,
    // 单条验收已在生产完成；测试里置为已完成，避免首条成功触发「安全暂停」截断批量
    singleJobValidationCompletedAt: BASE - 1000,
    betweenJobsSeconds: 1,
    model: MODEL,
    ...cfgOverrides,
  });
}
const mkJob = (i, platform = 'boss') => ({
  id: `p${i}`, status: 'approved_queue', createdAt: BASE - 50_000 + i, approvedAt: BASE - 40_000,
  deliveryGreeting: `您好，我对这个岗位很感兴趣，希望有机会进一步沟通，谢谢。（${i}）`,
  job: { platform, jobId: `J${i}`, title: `岗位${i}`, company: `公司${i}`, url: `https://www.zhipin.com/job_detail/J${i}.html`, recruiterName: `招聘${i}` },
});
const pendingOf = (id) => useDataStore.getState().pending.find((p) => p.id === id);
const chatLogText = () => useRuntimeLogsStore.getState().chatLogs.map((l) => l.msg).join('\n');
const chatRunning = () => useAutoChatStore.getState().chatRunning;

// ===== E1 定时 scope（consumeQueue）消费 approved_queue =====
{
  resetStores();
  useDataStore.getState().setPending([mkJob(1)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  ok('E1 定时运行消费 approved_queue 并结束（chatRunning 复位）', done, 'chatRunning 卡 true（现场 0/0 空转复现）');
  eq('E1 岗位状态 → sent', pendingOf('p1')?.status, 'sent');
  ok('E1 底层 chat 调用发生且只发生一次', chatCalls.length === 1 && chatCalls[0].jobId === 'J1', JSON.stringify(chatCalls.map((c) => c.jobId)));
  ok('E1 sentAt 落账（不伪造）', Number.isFinite(pendingOf('p1')?.sentAt));
  ok('E1 结束留痕（定时收口文案）', chatLogText().includes('本轮队列已处理完'));
}

// ===== E2 定时运行空队列立即结束（可再次启动）=====
{
  resetStores();
  useDataStore.getState().setPending([{ ...mkJob(9), status: 'skipped' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning(), 60_000);
  ok('E2 空队列定时运行立即结束', done, 'chatRunning 卡 true（现场「保持运行」空转复现）');
  eq('E2 activeChatId 复位', useAutoChatStore.getState().activeChatId, null);
  ok('E2 结束留痕（定时收口文案）', chatLogText().includes('本轮队列已处理完'));
  // 可再次启动（互斥已释放）
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const again = await settle(() => !chatRunning(), 60_000);
  ok('E2 结束后下一次定时触发可再次启动并结束', again);
}

// ===== E3 定时运行仍消费 approved/opened（接续能力不回归）=====
{
  resetStores();
  useDataStore.getState().setPending([{ ...mkJob(3), status: 'approved' }, { ...mkJob(4), status: 'opened' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  ok('E3 定时运行消费 approved/opened', done && pendingOf('p3')?.status === 'sent' && pendingOf('p4')?.status === 'sent',
    `p3=${pendingOf('p3')?.status} p4=${pendingOf('p4')?.status} running=${chatRunning()}`);
}

// ===== E4 禁用平台 / 待确认岗位不被定时运行发送 =====
{
  resetStores({ platforms: { ...(DEFAULT_CONFIG.platforms || {}), liepin: { ...(DEFAULT_CONFIG.platforms?.liepin || {}), enabled: false } } });
  useDataStore.getState().setPending([mkJob(5, 'liepin'), { ...mkJob(6), status: 'pending' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning(), 60_000);
  ok('E4 禁用平台与待确认岗位零发送', done && chatCalls.length === 0, `calls=${chatCalls.length}`);
  eq('E4 待确认岗位状态不变', pendingOf('p6')?.status, 'pending');
}

// ===== E5 工作台占锁岗位不被双发 =====
{
  resetStores();
  useDataStore.getState().setPending([mkJob(7)]);
  claimDelivery('p7', 'boss'); // 模拟工作台引擎正在处理
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning(), 60_000);
  releaseDelivery('p7', 'boss');
  ok('E5 投递锁占用岗位零发送（交付 deliveryLock 互斥）', done && chatCalls.length === 0, `calls=${chatCalls.length}`);
  eq('E5 岗位状态不变', pendingOf('p7')?.status, 'approved_queue');
}

// ===== E6 定时运行达到单轮上限即结束 =====
{
  resetStores();
  useDataStore.getState().setPending([mkJob(11), mkJob(12)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 1 });
  const done = await settle(() => !chatRunning());
  ok('E6 maxCount=1 只发一条并结束', done && chatCalls.length === 1, `calls=${chatCalls.length} running=${chatRunning()}`);
  eq('E6 第二个岗位留在队列', pendingOf('p12')?.status, 'approved_queue');
  ok('E6 上限留痕', /上限/.test(chatLogText()));
}

// ===== E7 needsReply + hrAutoReply=false：转人工，不生成不回复不伪造成功 =====
{
  resetStores({ hrAutoReply: false });
  chatResults = [
    { ok: false, code: 700, needsReply: true, sent: false, hrLastMessage: '我想要一份您的附件简历', hrHistory: [{ fromHr: true, text: '我想要一份您的附件简历' }], conversationName: '招聘1', conversationCompany: '公司1' },
    { ok: true, sent: true, code: 0, method: 'browser-chat' },
  ];
  useDataStore.getState().setPending([{ ...mkJob(21), status: 'approved' }, { ...mkJob(22), status: 'approved' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  const p21 = pendingOf('p21');
  ok('E7 批量完成（转人工后继续下一岗位）', done);
  eq('E7 需回复岗位收口为 skipped（转人工）', p21?.status, 'skipped');
  ok('E7 error 注明不自动跟聊', /不自动跟聊/.test(String(p21?.error || '')), String(p21?.error));
  ok('E7 不伪造发送（sentAt/replySentAt 均空）', !p21?.sentAt && !p21?.replySentAt);
  ok('E7 零 AI 生成（llmProxy 未被调用）', llmCalls.length === 0, `llm=${llmCalls.length}`);
  ok('E7 零跟聊回复发送（无 mode=reply 的 chat 调用）', !chatCalls.some((c) => c.mode === 'reply'), JSON.stringify(chatCalls.map((c) => c.mode)));
  eq('E7 下一岗位照常初次沟通', pendingOf('p22')?.status, 'sent');
  ok('E7 HR 回复提醒已发（通知通道）', sentNotifications.length > 0, `notify=${sentNotifications.length}`);
}

// ===== E8 生成期间关闭自动跟聊：生成结果不得发出 =====
{
  resetStores({ hrAutoReply: true });
  llmHandler = () => {
    // 模拟：生成完成的瞬间用户把开关关掉
    useSettingsStore.getState().setConfig({ hrAutoReply: false });
    return { status: 200, body: { choices: [{ message: { content: '{"outcome":"continue","reply":"好的，我把附件简历发您，请查收。","send_resume":true,"interview":false}' } }] } };
  };
  chatResults = [{ ok: false, code: 700, needsReply: true, sent: false, hrLastMessage: '发我一份简历看看', hrHistory: [{ fromHr: true, text: '发我一份简历看看' }], conversationName: '招聘31', conversationCompany: '公司31' }];
  useDataStore.getState().setPending([{ ...mkJob(31), status: 'approved' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning(), 120_000);
  ok('E8 批量结束', done);
  ok('E8 生成期间关开关 → 回复未发送（无 mode=reply 调用）', !chatCalls.some((c) => c.mode === 'reply'), JSON.stringify(chatCalls.map((c) => c.mode)));
  ok('E8 岗位不被伪造为 sent', pendingOf('p31')?.status !== 'sent', pendingOf('p31')?.status);
}

// ===== E13 显式关闭仅跳过本岗，无证据失败与历史发送不被改写 =====
const closedResult = (i, extra = {}) => ({
  ok: false, sent: false, code: 404, outcome: 'failed', message: '未找到沟通按钮',
  jobLiveness: { text: '职位已关闭', url: `https://www.zhipin.com/job_detail/J${i}.html` }, ...extra,
});
{
  resetStores();
  chatResults = [closedResult(51), { ok: true, sent: true, code: 0 }];
  useDataStore.getState().setPending([mkJob(51), mkJob(52)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  ok('E13 关闭岗位后队列正常结束', await settle(() => !chatRunning()));
  eq('E13 关闭岗位 skipped 而非 failed', pendingOf('p51')?.status, 'skipped');
  ok('E13 关闭证据落账且不允许普通重试', pendingOf('p51')?.closedDetectedAt > 0
    && /职位已关闭/.test(pendingOf('p51')?.closedReason || '') && pendingOf('p51')?.retryable === false);
  eq('E13 不伪造发送时间', pendingOf('p51')?.sentAt, undefined);
  eq('E13 下一岗位仍完成首次沟通', pendingOf('p52')?.status, 'sent');
  eq('E13 每条岗位仅调用一次', chatCalls.length, 2);
}
{
  resetStores();
  chatResults = [{ ok: false, sent: false, code: 404, message: '未找到沟通按钮' }];
  useDataStore.getState().setPending([mkJob(53)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  ok('E14 无关闭证据运行正常结束', await settle(() => !chatRunning()));
  eq('E14 未知缺入口仍是 failed', pendingOf('p53')?.status, 'failed');
  eq('E14 不伪造关闭证据', pendingOf('p53')?.closedDetectedAt, undefined);
}
{
  resetStores();
  const history = { ...mkJob(54), status: 'sent', sentAt: BASE - 20_000 };
  chatResults = [closedResult(54)];
  useDataStore.getState().setPending([history]);
  useAutoChatStore.getState().chatOne(history);
  ok('E15 历史岗位只读检查正常结束', await settle(() => !chatRunning()));
  eq('E15 只读检查仍用 check 模式', chatCalls[0]?.mode, 'check');
  eq('E15 已关闭不把既有 sent 降成 skipped', pendingOf('p54')?.status, 'sent');
  eq('E15 保留原始投递时间', pendingOf('p54')?.sentAt, history.sentAt);
}
for (const code of [35, 501, 602]) {
  resetStores();
  chatResults = [closedResult(55, { code, needsReview: code === 501, conflict: code === 602 })];
  useDataStore.getState().setPending([mkJob(55), mkJob(56)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  ok(`E16 ${code} 安全停止`, await settle(() => !chatRunning()));
  eq(`E16 ${code} 不归正常关闭`, pendingOf('p55')?.status, 'failed');
  eq(`E16 ${code} 后续岗位仍在队列`, pendingOf('p56')?.status, 'approved_queue');
  eq(`E16 ${code} 不写关闭时间`, pendingOf('p55')?.closedDetectedAt, undefined);
}
for (const contacted of [false, true]) {
  resetStores({ hrAutoReply: true });
  const item = { ...mkJob(57), status: contacted ? 'sent' : 'approved',
    ...(contacted ? { sentAt: BASE - 20_000 } : {}) };
  chatResults = [
    { ok: false, sent: false, code: 700, needsReply: true, hrLastMessage: '发我一份简历看看',
      hrHistory: [{ fromHr: true, text: '发我一份简历看看' }], conversationName: '招聘57', conversationCompany: '公司57' },
    closedResult(57),
  ];
  useDataStore.getState().setPending([item]);
  useAutoChatStore.getState().chatOne(item);
  ok(`E17 reply准备遇关闭后正常结束 contacted=${contacted}`, await settle(() => !chatRunning()));
  eq(`E17 真正尝试过 reply 准备 contacted=${contacted}`, chatCalls.at(-1)?.mode, 'reply');
  eq(`E17 关闭不覆盖历史 sent contacted=${contacted}`, pendingOf('p57')?.status, contacted ? 'sent' : 'skipped');
  eq(`E17 不记录回复成功指纹 contacted=${contacted}`, pendingOf('p57')?.hrRepliedFingerprint, undefined);
  eq(`E17 不伪造回复时间 contacted=${contacted}`, pendingOf('p57')?.replySentAt, undefined);
  ok(`E17 不误报发送失败待重试 contacted=${contacted}`, !/下一轮会重新尝试发送/.test(chatLogText()));
}

for (const reply of [false, true]) {
  for (const change of [
    { status: 'sent', sentAt: BASE - 10_000 },
    { status: 'failed', needsReview: true, retryable: false, error: '人工核对中' },
    { status: 'sent', sentAt: BASE - 10_000, needsReview: true, retryable: false, error: '人工保留的发送事实' },
    { status: 'failed', riskBlocked: true, retryable: false, error: '人工处理风险中' },
    { status: 'pending' },
  ]) {
    resetStores({ hrAutoReply: true });
    const changedWhileWaiting = () => {
      useDataStore.getState().updatePending('p58', change);
      return closedResult(58);
    };
    chatResults = reply ? [
      { ok: false, sent: false, code: 700, needsReply: true, hrLastMessage: '发我一份简历看看',
        hrHistory: [{ fromHr: true, text: '发我一份简历看看' }], conversationName: '招聘58', conversationCompany: '公司58' },
      changedWhileWaiting,
    ] : [changedWhileWaiting];
    useDataStore.getState().setPending([mkJob(58)]);
    useAutoChatStore.getState().chatOne(pendingOf('p58'));
    const label = `reply=${reply} ${JSON.stringify(change)}`;
    ok(`E18 等待期间修改后正常收口 ${label}`, await settle(() => !chatRunning()));
    for (const [key, value] of Object.entries(change)) eq(`E18 保留最新 ${key} ${label}`, pendingOf('p58')?.[key], value);
    eq(`E18 旧关闭结果不覆盖最新状态 ${label}`, pendingOf('p58')?.closedDetectedAt, undefined);
  }
}

{
  resetStores();
  const failed = { ...mkJob(59), status: 'failed', retryable: true, error: '此前无入口' };
  chatResults = [closedResult(59)];
  useDataStore.getState().setPending([failed]);
  useAutoChatStore.getState().chatOne(failed);
  ok('E19 失败岗位显式单步后能收口', await settle(() => !chatRunning()));
  eq('E19 新鲜关闭证据将可重试失败收口为 skipped', pendingOf('p59')?.status, 'skipped');
  eq('E19 关闭后不可重试', pendingOf('p59')?.retryable, false);
  ok('E19 记录关闭证据时间', pendingOf('p59')?.closedDetectedAt > 0);
  eq('E19 不伪造发送时间', pendingOf('p59')?.sentAt, undefined);
}

// ===== E9 setWatch 关闭态拒启（store 层门控，覆盖 UI 外入口）=====
{
  resetStores({ hrAutoReply: false });
  useAutoChatStore.getState().setWatch(true);
  await drain();
  ok('E9 hrAutoReply=false 时 setWatch(true) 拒启', useAutoChatStore.getState().watchRunning === false, `watchRunning=${useAutoChatStore.getState().watchRunning}`);
  ok('E9 未触达常驻会话启动（无 chatWatch start 调用）', !chatWatchCalls.some((c) => c.cmd === 'start'), JSON.stringify(chatWatchCalls.map((c) => c.cmd)));
  ok('E9 拒启留痕', /不自动跟聊|不会自动回复/.test(chatLogText()));
  useAutoChatStore.getState().setWatch(false); // 幂等清理
}

// ===== E12 关开关后已运行的监听不得再巡检/外发（QA 🔴-1：UI 外配置写入路径绕过 UI 兜底）=====
{
  resetStores({ hrAutoReply: true });
  useAutoChatStore.getState().setWatch(true);
  const firstScan = await settle(() => chatWatchCalls.some((c) => c.cmd === 'scan'), 60_000);
  ok('E12 前置：监听已启动并完成首轮巡检', firstScan, JSON.stringify(chatWatchCalls.map((c) => c.cmd)));
  const scansBefore = chatWatchCalls.filter((c) => c.cmd === 'scan').length;
  // 等价 patchConfig/备份恢复路径：不经 UI（UI 关闭会顺手 setWatch(false)，这里绕开）
  useSettingsStore.getState().setConfig({ hrAutoReply: false });
  await settle(() => false, 10 * 60_000); // 跨多轮巡检周期的模拟时间
  eq('E12 关开关后监听零巡检（无新 scan/send）',
    chatWatchCalls.filter((c) => c.cmd === 'scan').length, scansBefore);
  ok('E12 关开关后零外发（无 chatWatch send）', !chatWatchCalls.some((c) => c.cmd === 'send'));
  useAutoChatStore.getState().setWatch(false); // 清理
}

// ===== E10 手动长驻模式：空队列保持运行但如实展示等待 =====
{
  resetStores();
  useAutoChatStore.getState().start(); // 无 scope = 手动批量（长驻语义）
  await settle(() => false, 20_000);   // 推进 20s 模拟时间
  ok('E10 手动模式空闲仍保持运行（长驻等新批准）', chatRunning() === true);
  eq('E10 空闲时 activeChatId 为空', useAutoChatStore.getState().activeChatId, null);
  ok('E10 空闲态如实可见（chatIdle 或等价状态暴露）', useAutoChatStore.getState().chatIdle === true, `chatIdle=${useAutoChatStore.getState().chatIdle}`);
  useAutoChatStore.getState().stop();
}

// ===== E11 调度器：review 拒发留痕，auto 走定时消费；结束后可再次触发 =====
{
  ok('E11 scheduler.fireAction 已导出（可独立判定触发行为）', typeof S.fireAction === 'function');
  const entry = { id: 'sc1', name: '午间限量投递', action: 'deliver', time: '12:00', daysOfWeek: [], enabled: true, platforms: [], limitPerRun: 5, lastRunStamp: 0 };
  if (typeof S.fireAction !== 'function') { console.log('  ⚠ E11 跳过：fireAction 未导出'); }
  else {
  resetStores({ executionMode: 'review' });
  useDataStore.getState().setPending([mkJob(41)]);
  const firedReview = await S.fireAction(entry);
  eq('E11 review 触发记账（本目标时刻已处理）', firedReview, true);
  ok('E11 review 模式零自动发送', chatCalls.length === 0 && !chatRunning(), `calls=${chatCalls.length} running=${chatRunning()}`);
  ok('E11 review 拒发留痕（人工确认口径）', /人工确认/.test(chatLogText()));

  resetStores({ executionMode: 'auto' });
  useDataStore.getState().setPending([mkJob(42)]);
  const firedAuto = await S.fireAction(entry);
  eq('E11 auto 触发记账', firedAuto, true);
  const done = await settle(() => !chatRunning());
  ok('E11 auto 模式经调度器消费 approved_queue', done && pendingOf('p42')?.status === 'sent', `p42=${pendingOf('p42')?.status}`);
  }
}

// ===== V1 查看去重按 url：不同岗位连续查看互不阻塞；同 URL 连点合并 =====
{
  resetStores({ camoufox: { enabled: true, os: 'windows', pages: 1, prefer: false }, engineMode: 'camoufox' });
  const r1 = S.camoufoxView('https://www.zhipin.com/job_detail/A1.html', 'boss');
  const r2 = S.camoufoxView('https://www.zhipin.com/job_detail/B2.html', 'boss');
  await drain();
  ok('V1 不同 URL 连续查看都到达底层（不再被 global 锁拒绝）', viewRequests.length === 2, JSON.stringify(viewRequests));
  const r3 = S.camoufoxView('https://www.zhipin.com/job_detail/A1.html', 'boss');
  const r3v = await r3;
  ok('V1 同 URL 连点被合并/去重（不重复开窗）', r3v.ok === false && /重复|执行中/.test(String(r3v.error || '')), JSON.stringify(r3v));
  viewPending.get('https://www.zhipin.com/job_detail/A1.html')?.({ ok: true, viewed: true });
  viewPending.get('https://www.zhipin.com/job_detail/B2.html')?.({ ok: true, viewed: true });
  const v1 = await r1, v2 = await r2;
  ok('V1 两个查看请求均成功返回', v1.ok === true && v2.ok === true);
}

// ===== V2 viewChannelFor 真值表（查看路由独立于投递判据）=====
{
  ok('V2 viewChannelFor 已导出（查看路由独立判据）', typeof S.viewChannelFor === 'function');
  if (typeof S.viewChannelFor !== 'function') { console.log('  ⚠ V2 跳过：viewChannelFor 未导出'); }
  else {
  const T = [
    [{ engineMode: 'camoufox' }, 'stealth', 'engineMode=camoufox'],
    [{ engineMode: 'camoufox', camoufox: { enabled: false } }, 'stealth', '显式 camoufox 模式优先于 enabled（用户已切引擎）'],
    [{ engineMode: 'webview', camoufox: { enabled: true, prefer: true } }, 'stealth', 'prefer 遗留开关保留'],
    [{ engineMode: 'cloak', camoufox: { enabled: true, prefer: false } }, 'cloak', 'engineMode=cloak → 内置 Cloak'],
    [{ engineMode: 'webview', camoufox: { enabled: true, prefer: false } }, 'webview', '默认 webview'],
    [{ engineMode: undefined, camoufox: { enabled: false, prefer: false } }, 'webview', 'engineMode 缺失'],
  ];
  for (const [cfg, want, label] of T) {
    eq(`V2 ${label} → ${want}`, S.viewChannelFor(cfg), want);
  }
  eq('V2 空安全（null → webview）', S.viewChannelFor(null), 'webview');
  }
}

// ===== K 清空待确认的底层机制（2026-12-11：删除后可重采 / 忽略挡重采）=====
{
  const mk = (id, jid, url) => ({ id, status: 'pending', createdAt: BASE - 1000, deliveryGreeting: '您好，希望有机会进一步沟通，谢谢。',
    job: { platform: 'boss', jobId: jid, title: `岗位${jid}`, company: `公司${jid}`, url } });
  resetStores();
  const D = useDataStore.getState();
  D.addPendingItem(mk('kp1', 'KPA', 'https://www.zhipin.com/job_detail/kpa.html'));
  eq('K1 前置：岗位A 入库', useDataStore.getState().pending.length, 1);
  useDataStore.getState().removePendingMany(['kp1']);
  eq('K1 前置：删除后数组清空', useDataStore.getState().pending.length, 0);
  useDataStore.getState().addPendingItem(mk('kp1b', 'KPA', 'https://www.zhipin.com/job_detail/kpa.html'));
  ok('K1 删除后同岗位可重新采集入库（清空待确认的机制前提）', useDataStore.getState().pending.length === 1, `len=${useDataStore.getState().pending.length}`);

  resetStores();
  useDataStore.getState().addPendingItem(mk('kp2', 'KPB', 'https://www.zhipin.com/job_detail/kpb.html'));
  useDataStore.getState().setPending(useDataStore.getState().pending.map((p) => ({ ...p, status: 'ignored' })));
  useDataStore.getState().addPendingItem(mk('kp2b', 'KPB', 'https://www.zhipin.com/job_detail/kpb.html'));
  ok('K2 对照：ignored 留存时同岗位重采被拒（清空必须走删除而非忽略）', useDataStore.getState().pending.length === 1, `len=${useDataStore.getState().pending.length}`);
  resetStores();
}

// ===== L 猎聘：招聘方已先发消息 → 转人工，而不是笼统记成「重复打招呼」=====
// 2026-12-18 现场：猎头 12 月 9 日发来「你好，看了你的简历，方便聊聊吗？」在等回复；猎聘引擎把它和
// 「本人以前发过」混成 701，岗位被记成「跳过重复打招呼」，提示语还写着「最后一条是我方消息」。
{
  resetStores({ hrAutoReply: false, platforms: { ...(DEFAULT_CONFIG.platforms || {}), liepin: { ...(DEFAULT_CONFIG.platforms?.liepin || {}), enabled: true } } });
  chatResults = [
    { ok: false, code: 700, needsReply: true, hasHrMessage: true, sent: false, hrLastMessage: '你好，看了你的简历，方便聊聊吗？', message: '目标会话已有招聘方回复，请在聊天中继续沟通，跳过首次招呼语' },
    { ok: true, sent: true, code: 0, method: 'liepin-chat-message' },
  ];
  useDataStore.getState().setPending([{ ...mkJob(61, 'liepin'), status: 'approved' }, { ...mkJob(62, 'liepin'), status: 'approved' }]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  const p61 = pendingOf('p61');
  ok('L1 猎聘批量完成（转人工后继续下一岗位）', done);
  eq('L1 招聘方已发消息的岗位收口为 skipped（转人工）', p61?.status, 'skipped');
  ok('L1 error 注明不自动跟聊', /不自动跟聊/.test(String(p61?.error || '')), String(p61?.error));
  ok('L1 不再误报「最后一条是我方消息」', !/最后一条是我方消息/.test(chatLogText()), chatLogText().slice(-300));
  ok('L1 转人工留痕', /本岗转人工/.test(chatLogText()));
  ok('L1 零 AI 生成', llmCalls.length === 0, `llm=${llmCalls.length}`);
  ok('L1 零跟聊回复发送', !chatCalls.some((c) => c.mode === 'reply'));
  ok('L1 招聘方消息提醒已发', sentNotifications.length > 0, `notify=${sentNotifications.length}`);
  eq('L1 下一岗位照常初次沟通', pendingOf('p62')?.status, 'sent');
}
// L2 hrAutoReply 开着也一样：非 BOSS 没有 AI 跟聊通道，不能落进自动生成
{
  resetStores({ hrAutoReply: true, platforms: { ...(DEFAULT_CONFIG.platforms || {}), liepin: { ...(DEFAULT_CONFIG.platforms?.liepin || {}), enabled: true } } });
  chatResults = [{ ok: false, code: 700, needsReply: true, hasHrMessage: true, sent: false, hrLastMessage: '方便聊聊吗？', message: '目标会话已有招聘方回复' }];
  useDataStore.getState().setPending([mkJob(63, 'liepin')]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  ok('L2 hrAutoReply=true 时猎聘仍转人工且零 AI 生成', done && pendingOf('p63')?.status === 'skipped' && llmCalls.length === 0, `status=${pendingOf('p63')?.status} llm=${llmCalls.length}`);
}
// L3 猎聘「本人以前发过」（701）：照常跳过，提示语用引擎给的原因
{
  resetStores({ hrAutoReply: false, platforms: { ...(DEFAULT_CONFIG.platforms || {}), liepin: { ...(DEFAULT_CONFIG.platforms?.liepin || {}), enabled: true } } });
  chatResults = [{ ok: false, code: 701, alreadyChatted: true, sent: false, message: '目标会话已有平台默认句以外的本人消息，跳过重复发送' }];
  useDataStore.getState().setPending([mkJob(64, 'liepin')]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  const p64 = pendingOf('p64');
  ok('L3 已有本人消息的猎聘岗位照常跳过', done && p64?.status === 'skipped', `status=${p64?.status}`);
  ok('L3 提示语用引擎给的原因', /平台默认句以外/.test(chatLogText()) && /平台默认句以外/.test(String(p64?.error || '')), String(p64?.error));
}
// L4 对照：BOSS 的 701 提示语与 error 保持原口径
{
  resetStores({ hrAutoReply: false });
  chatResults = [{ ok: false, code: 701, alreadyChatted: true, sent: false, message: '' }];
  useDataStore.getState().setPending([mkJob(65)]);
  useAutoChatStore.getState().start({ consumeQueue: true, maxCount: 5 });
  const done = await settle(() => !chatRunning());
  const p65 = pendingOf('p65');
  ok('L4 BOSS 701 文案与 error 保持原口径', done && p65?.status === 'skipped' && p65?.error === '已建立会话，跳过重复打招呼' && /最后一条是我方消息/.test(chatLogText()), String(p65?.error));
}

// ===== P1 Python 查看会话单测（本机有引擎 venv 时执行；无则记跳过不失败）=====
{
  const engineState = join(homedir(), '.bossclaw', 'engine-state.json');
  let pyNote = '本机无 camoufox venv（engine-state.json 缺失），跳过 Python 单测';
  if (existsSync(engineState)) {
    try {
      const pyExe = JSON.parse(readFileSync(engineState, 'utf8')).python;
      if (pyExe && existsSync(pyExe)) {
        const r = spawnSync(pyExe, [join(root, 'camoufox', 'tests', 'test_view_sessions.py')], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
        ok('P1 Python 单测（view_sessions：打开/复用/关窗清理/teardown）', r.status === 0, String(r.stderr || r.stdout || '').split('\n').slice(-4).join(' '));
        pyNote = null;
      }
    } catch (e) { pyNote = 'engine-state.json 解析失败：' + String((e && e.message) || e); }
  }
  if (pyNote) console.log('  ⚠ ' + pyNote);
}

// ===== 汇总 =====
console.log(`\nscheduled-chat-regression：${pass} 通过，${fails.length} 失败`);
if (fails.length) { console.log('失败项：'); for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
process.exit(0);
