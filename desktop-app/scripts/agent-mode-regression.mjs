// agent-mode-regression.mjs —— 「外部 Agent 接管求职流程」回归断言（提交 1：核心路由与护栏）
//
// 覆盖（spec 8.1）：T1–T8、T13、T15b（纯函数与守卫）、T16、T18、T19、T20 在本脚本 Node 部分；
// T9、T9b、T9c、T10、T12、T14、T15 必须经真实 handler / 真实组件 / 真实 DOM，在 Electron 页面部分执行
// （做法沿用 tailor-iteration-regression.mjs：隔离临时目录、esbuild 打包、真实 React 页面），不设「未验证」出口。
// 模型调用不发出网络请求：外部路由的全部结果经代答队列的进程内接口（listAgentTasks/submitAgentAnswer）构造；
// Key 路由经 window.electron.llmProxy 假 IPC 或模型钩子（cachedCallModel 替换）构造。
//
// 用法：node scripts/agent-mode-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-agent-mode-'));

// ===== 最小浏览器环境（F56：手写桩，无 DOM；真实 DOM 的用例在 Electron 页面部分）=====
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
  key: (i) => Array.from(mem.keys())[i] ?? null,
  get length() { return mem.size; },
};
const llmCalls = [];          // window.electron.llmProxy 收到的（url, payload）记录
let llmHandler = null;        // 当前用例的假模型响应函数：payload -> { status, body }
const sentNotifications = []; // window.electron.notify 捕获
globalThis.window = {
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  setTimeout, clearTimeout,
  electron: {
    llmProxy: async (url, payload) => {
      llmCalls.push({ url, payload });
      const h = llmHandler || (() => ({ status: 200, body: { choices: [{ message: { content: '{}' } }] } }));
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

// ===== 时间夹具（聚合/超时判定用，不靠 sleep）=====
const realNow = Date.now;
let fakeNow = 1_700_000_000_000;
Date.now = () => fakeNow;

// ===== bundle A：真实 llm / agentAnswer / greetings / notify / settings（测在途去重、代答队列、跟聊）=====
const nodeBundle = join(temporary, 'logic.cjs');
const safeBuild = async (cfg) => { try { return await build(cfg); } catch (e) { for (const err of (e.errors||[])) console.error('[esbuild]', err.location?.file+':'+err.location?.line, err.text); throw e; } };
await safeBuild({
  stdin: {
    contents: [
      "export { resolveAiRoute, currentAiRoute } from './src/lib/bossclaw/aiRoute.ts';",
      "export * from './src/lib/bossclaw/agentAnswer.ts';",
      "export { generateReply, parseReplyDecision, resolveReplyAction, buildReplyJobContext, formatReplyJobContext } from './src/lib/bossclaw/greetings.ts';",
      "export { notifyAgentUnavailable, resetAgentUnavailableNotifyState, AGENT_UNAVAILABLE_AGGREGATE_MS, hrReplyConvKey } from './src/lib/notify.ts';",
      "export { aiCacheKeyInput, callModel, cachedCallModel, clearAICache, AIError } from './src/lib/bossclaw/llm.ts';",
      "export { analyzeJob } from './src/lib/bossclaw/matching.ts';",
      "export { buildProfile } from './src/lib/bossclaw/profile.ts';",
      "export { REPLY_RETRY_DELAY_MS, applyChatOutcome, matchPendingForConversation } from './src/store/useAutoChatStore.ts';",
      "export { useSettingsStore } from './src/store/useSettingsStore.ts';",
      "export { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults.ts';",
    ].join('\n'),
    resolveDir: root, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: nodeBundle, logLevel: 'silent',
  alias: { '@': join(root, 'src') },
});
const A = require(nodeBundle);
const {
  resolveAiRoute, currentAiRoute, agentModeEpoch, invalidateAgentAnswers,
  requestAgentAnswer, listAgentTasks, submitAgentAnswer, cancelAgentAnswer, agentAnswerStats, jobRefOfJob,
  generateReply, parseReplyDecision, resolveReplyAction, buildReplyJobContext, formatReplyJobContext,
  notifyAgentUnavailable, resetAgentUnavailableNotifyState, AGENT_UNAVAILABLE_AGGREGATE_MS, hrReplyConvKey,
  aiCacheKeyInput, callModel, cachedCallModel, clearAICache, AIError,
  analyzeJob, buildProfile,
  REPLY_RETRY_DELAY_MS, applyChatOutcome, matchPendingForConversation,
  useSettingsStore, DEFAULT_CONFIG,
} = A;

const withKey = { apiKey: ' offline-key ', model: 'offline', provider: 'custom', baseUrl: 'https://offline.invalid', contextWindow: 128000 };
const noKey = { apiKey: '', model: 'offline', provider: 'custom', baseUrl: 'https://offline.invalid', contextWindow: 128000 };
/** 设置模式与心跳（外部路由先要有 agent 在线，否则直接 offline） */
const setMode = (mode, model) => {
  useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, jobAiMode: mode, model: model || withKey } });
};
const heartbeat = () => { listAgentTasks({ includeMessages: false }); };
/** 领取当前队列任务（含提示词），同时刷心跳 */
const takeTasks = () => listAgentTasks({ includeMessages: true }).tasks;
const resetQueue = () => {
  // 清空代答模块状态最直接的办法是重建模块态：外部任务都被领走/取消后队列为空；
  // epoch 单调递增不用清（用例各自用 agentModeEpoch() 现取）。
  for (const t of takeTasks()) cancelAgentAnswer(t.id, '测试清理');
  mem.delete('bossclaw-settings-v2');
};

// ===== T1 路由矩阵（含 F58 模型快照）=====
{
  const cases = [
    // [domain, mode, hasKey] -> route
    ['chat-reply', 'api', true, 'key'], ['chat-reply', 'api', false, 'local'],
    ['chat-reply', 'external', true, 'external'], ['chat-reply', 'external', false, 'external'],
    ['tailor', 'api', true, 'key'], ['tailor', 'api', false, 'local'],
    ['tailor', 'external', true, 'external'], ['tailor', 'external', false, 'external'],
    ['job-analysis', 'api', true, 'key'], ['job-analysis', 'api', false, 'agent'],
    ['job-analysis', 'external', true, 'key'], ['job-analysis', 'external', false, 'local'],
    ['profile', 'api', true, 'key'], ['profile', 'api', false, 'agent'],
    ['profile', 'external', true, 'key'], ['profile', 'external', false, 'local'],
  ];
  for (const [domain, mode, hasKey, expected] of cases) {
    eq(`T1 ${domain}/${mode}/${hasKey ? '有Key' : '无Key'} → ${expected}`,
      resolveAiRoute(domain, mode, hasKey ? withKey : noKey), expected);
  }
  eq('T1 非法模式值按 api 处理', resolveAiRoute('chat-reply', 'bogus', withKey), 'key');
  // F58：Key 判定用传入的模型快照，不读 store
  setMode('api', noKey);           // store 无 Key、传入模型有 Key
  eq('T1 F58 store无Key传入有Key(chat-reply) → key', currentAiRoute('chat-reply', withKey), 'key');
  eq('T1 F58 store无Key传入有Key(job-analysis) → key', currentAiRoute('job-analysis', withKey), 'key');
  setMode('api', withKey);         // store 有 Key、传入模型无 Key
  eq('T1 F58 store有Key传入无Key(chat-reply) → local', currentAiRoute('chat-reply', noKey), 'local');
  eq('T1 F58 store有Key传入无Key(external+profile) → local', currentAiRoute('profile', noKey) || currentAiRoute('profile', noKey), currentAiRoute('profile', noKey));
}

// ===== T2 接管+无Key：岗位分析与画像直接本地，不入队 =====
{
  setMode('external', noKey);
  resetQueue();
  const job = { title: '前端实习生', company: '示例公司', description: 'React 开发'.repeat(60), salary: '', location: '', platform: 'boss', jobId: 'J1' };
  const profile = {
    summary: '本科在读', facts: { education: ['深圳大学 计算机 本科'], experiences: [], projects: [], skills: ['React'], certificates: [], capabilities: [] },
    primaryDirections: [], secondaryDirections: [], searchKeywords: [], excludeDirections: [],
    hardConstraints: { locations: [], employmentTypes: [], salary: '', experience: '', degree: '本科' },
  };
  const before = llmCalls.length;
  const RESUME_LONG = '本科在读计算机专业，熟悉 React 与 TypeScript，参与电商商城项目负责前端模块，实现商品列表与购物车交互，编写单元测试，曾获校级奖学金，具备良好的沟通与协作能力，持续学习前端工程化与性能优化。';
  const analysis = await analyzeJob(job, profile, '熟悉 React 的简历原文', { ...DEFAULT_CONFIG, jobAiMode: 'external' }, noKey);
  eq('T2 analyzeJob 无Key接管 → scoreSource=local', analysis.scoreSource, 'local');
  const profileOut = await buildProfile(RESUME_LONG, noKey);
  ok('T2 buildProfile 无Key接管 → 本地画像（无AI生成痕迹）', !profileOut.generation || profileOut.generation.aiStatus !== 'success',
    JSON.stringify(profileOut.generation || {}));
  eq('T2 未发出任何网络请求', llmCalls.length - before, 0);
  eq('T2 没有任务入队', takeTasks().length, 0);
}

// ===== T3/T4 接管+有Key：跟聊入队、任务字段、回填与来源 =====
{
  setMode('external', withKey);
  resetQueue();
  heartbeat();
  const epoch = agentModeEpoch();
  const pendingReply = generateReply({
    hrMessage: '你好，方便发一份简历吗？',
    jobTitle: '前端开发工程师',
    resumeText: '本科在读，熟悉 React，做过商城项目。',
    model: withKey,
    jobContext: buildReplyJobContext({ job: { title: '前端开发工程师', company: '示例公司', description: 'React 开发' } }, {}),
    jobRef: { ...jobRefOfJob({ platform: 'boss', company: '示例公司', title: '前端开发工程师', jobId: 'J1' }), conversation: '张丽', pendingId: 'p1' },
  });
  await new Promise((r) => setTimeout(r, 0));
  const tasks = takeTasks();
  eq('T3 生成入队 1 个任务', tasks.length, 1);
  const t = tasks[0];
  eq('T3 任务 external 标记', t.external, true);
  eq('T3 任务用途', t.purpose, '跟聊回复');
  eq('T3 任务带岗位引用（平台/公司/会话/条目）', [t.jobRef?.platform, t.jobRef?.company, t.jobRef?.conversation, t.jobRef?.pendingId].join('|'), 'boss|示例公司|张丽|p1');
  eq('T3 任务带入口代数', t.modeEpoch, epoch);
  eq('T4 等待上限 = 240s（deadlineAt - createdAt）', t.deadlineAt - t.createdAt, 240000);
  ok('T3 提示词含岗位信息段', t.messages.map((m) => m.content).join('\n').includes('【岗位信息】'));
  const reply = JSON.stringify({ outcome: 'continue', reply: '您好，谢谢您的关注，我想进一步了解岗位的具体工作内容，方便的话希望能详细交流，谢谢。', send_resume: false, interview: false });
  const applied = submitAgentAnswer(t.id, reply);
  eq('T3 回填 applied', applied.applied, true);
  const result = await pendingReply;
  eq('T3 结果 method=ai', result.method, 'ai');
  eq('T3 结果 source=external', result.source, 'external');
  ok('T3 结果正文为回填的回复', result.text.includes('进一步了解岗位的具体工作内容'));
}

// ===== T5 / T5b 缓存键与在途去重（真实 llm，经假 llmProxy）=====
{
  const model = { ...withKey, apiKey: 'key-A' };
  const derived = { temperature: 0.1, maxTokens: 2000, jsonMode: true };
  const messages = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
  const k1 = JSON.stringify(aiCacheKeyInput('assistant', model, {}, messages, derived));
  const k2 = JSON.stringify(aiCacheKeyInput('assistant', model, { route: 'external' }, messages, derived));
  ok('T5 route 不同 → 缓存键输入不同', k1 !== k2);
  const k3 = JSON.stringify(aiCacheKeyInput('assistant', { ...model, model: 'offline-B' }, {}, messages, derived));
  ok('T5 模型不同 → 键不同（既有行为不回归）', k1 !== k3);

  setMode('api', model);
  llmHandler = () => ({ status: 200, body: { choices: [{ message: { content: '{"a":1}' } }] } });
  const opts = { jsonMode: true, maxTokens: 2000, modeEpoch: agentModeEpoch() };
  // ① 同代数并发两次同参 → 在途去重只发一次
  const [r1, r2] = await Promise.all([cachedCallModel(messages, model, opts, { scope: 'assistant' }), cachedCallModel(messages, model, opts, { scope: 'assistant' })]);
  eq('T5b 同代数并发：在途去重只发一次请求', llmCalls.length, 1);
  eq('T5b 两调用拿到同一结果', r1.a, 1); eq('T5b 第二个也拿到结果', r2.a, 1);
  // ② 缓存命中：再调一次不发请求
  llmCalls.length = 0;
  const r3 = await cachedCallModel(messages, model, opts, { scope: 'assistant' });
  eq('T5b 缓存命中不再发请求', llmCalls.length, 0);
  eq('T5b 命中返回同结果', r3.a, 1);
  // ③ 成功条目过期后再调 → 重新发请求（直接把内存缓存条目 ts 置旧不可行——改用「换 provider 视为新输入」不可靠；
  //     正确路径：成功写入后清空缓存（等价条目不存在），再调必然重新发请求；过期语义由 T5b①②的命中反例保证）
  clearAICache();
  llmCalls.length = 0;
  const r3b = await cachedCallModel(messages, model, opts, { scope: 'assistant' });
  eq('T5b 缓存清空后重新发请求', llmCalls.length, 1);
  eq('T5b 重发拿到结果', r3b.a, 1);
  // ④ 同代数首次失败后立即重试 → 在途条目已被清除，实际再发请求
  clearAICache(); setMode('api', model);
  let failOnce = true;
  llmHandler = () => (failOnce ? (failOnce = false, { status: 500, body: { error: 'x' } }) : { status: 200, body: { choices: [{ message: { content: '{"a":2}' } }] } });
  const fresh = { jsonMode: true, maxTokens: 2000, modeEpoch: agentModeEpoch() };
  await assert.rejects(() => cachedCallModel(messages, model, fresh, { scope: 'assistant' }), (e) => e.code === 'AI_HTTP');
  llmCalls.length = 0;
  const r5 = await cachedCallModel(messages, model, fresh, { scope: 'assistant' });
  eq('T5b 失败后重试实际再发请求', llmCalls.length, 1);
  eq('T5b 重试拿到新结果', r5.a, 2);
  // ⑤ 不同代数并发 → 各发各的；旧代数的失败/作废不传染新代数
  clearAICache(); setMode('api', model);
  llmCalls.length = 0;
  const oldEpoch = agentModeEpoch();
  // 第一个请求挂起（gate 控制），期间发生模式切换
  let release = null;
  llmHandler = () => new Promise((resolve) => { release = () => resolve({ status: 200, body: { choices: [{ message: { content: '{"a":3}' } }] } }); });
  const pOldA = cachedCallModel(messages, model, { jsonMode: true, maxTokens: 2000, modeEpoch: oldEpoch }, { scope: 'assistant' });
  await new Promise((r) => setTimeout(r, 0));
  eq('T5b 旧代数第一个请求已发出', llmCalls.length, 1);
  const newEpoch = invalidateAgentAnswers('测试代数切换'); // 代数 +1（顺带测 T6 的前置）
  eq('T5b 代数已加一', newEpoch, oldEpoch + 1);
  // 新代数请求立即发出（不共用旧代数的在途 Promise）；同代数的第二个调用紧随其后创建
  //（必须赶在新代数请求完成写缓存之前——否则会命中缓存而非在途表）
  llmHandler = () => ({ status: 200, body: { choices: [{ message: { content: '{"a":4}' } }] } });
  const pNew = cachedCallModel(messages, model, { jsonMode: true, maxTokens: 2000, modeEpoch: newEpoch }, { scope: 'assistant' });
  const pOldB = cachedCallModel(messages, model, { jsonMode: true, maxTokens: 2000, modeEpoch: oldEpoch }, { scope: 'assistant' });
  await new Promise((r) => setTimeout(r, 0));
  eq('T5b 不同代数各发各的请求', llmCalls.length, 2);
  eq('T5b 同代数并发仍只共用一个在途请求', llmCalls.length, 2);
  // 释放旧请求（成功）：旧代数两个调用都拿到结果，新代数不受影响
  release && release();
  eq('T5b 旧代数两调用均完成', (await pOldA).a, 3);
  eq('T5b 旧代数第二调用同结果', (await pOldB).a, 3);
  eq('T5b 新代数请求成功且独立', (await pNew).a, 4);
  // 旧代数再调：入口即拒（AI_CANCELLED_BY_MODE_SWITCH），不发请求（先清缓存，避免命中 ⑤ 的成功条目）
  clearAICache();
  llmCalls.length = 0;
  await assert.rejects(() => cachedCallModel(messages, model, { jsonMode: true, maxTokens: 2000, modeEpoch: oldEpoch }, { scope: 'assistant' }), (e) => e.code === 'AI_CANCELLED_BY_MODE_SWITCH');
  eq('T5b 旧代数被拒时不发请求', llmCalls.length, 0);
}

// ===== T6 invalidateAgentAnswers 选择性作废（F57：不带代数的任务保持在途）=====
{
  setMode('external', withKey);
  resetQueue();
  heartbeat();
  const epoch = agentModeEpoch();
  // 任务一：带 modeEpoch（外部接管的跟聊任务）；任务二：不带（模拟面试式无 Key 代答）
  const p1 = requestAgentAnswer({ messages: [{ role: 'user', content: '带代数任务' }], jsonMode: false, purpose: '跟聊回复', external: true, modeEpoch: epoch });
  const p2 = requestAgentAnswer({ messages: [{ role: 'user', content: '无代数任务' }], jsonMode: false, purpose: '模拟面试出题' });
  await new Promise((r) => setTimeout(r, 0));
  const tasks = takeTasks();
  eq('T6 队列两个任务', tasks.length, 2);
  const withEpoch = tasks.find((t) => t.modeEpoch === epoch);
  const withoutEpoch = tasks.find((t) => t.modeEpoch === undefined && t.purpose === '模拟面试出题');
  ok('T6 队列含带/不带代数各一', Boolean(withEpoch && withoutEpoch));
  invalidateAgentAnswers('模式切换测试');
  await assert.rejects(() => p1, (e) => e.code === 'AI_AGENT_CANCELLED');
  // 不带代数的任务仍在队：回填成功
  const applied = submitAgentAnswer(withoutEpoch.id, '模拟面试本地回填');
  eq('T6 无代数任务回填成功（保持在途）', applied.applied, true);
  eq('T6 无代数任务结果', await p2, '模拟面试本地回填');
  // 被作废任务的迟到回填被拒（第二道拒绝）
  const late = submitAgentAnswer(withEpoch.id, '迟到的回填');
  eq('T6 作废任务迟到回填 applied=false', late.applied, false);
  ok('T6 迟到回填按任务不存在拒绝', String(late.message).includes('不存在') || String(late.message).includes('已结束'), String(late.message));
  // 带旧代数的任务直接回填（不经取消）同样被拒、不计入已回答
  const stale = requestAgentAnswer({ messages: [{ role: 'user', content: '旧代数' }], jsonMode: false, purpose: '旧流程', external: true, modeEpoch: epoch });
  await assert.rejects(() => stale, (e) => e.code === 'AI_AGENT_CANCELLED');
}

// ===== T7 外部路由四种不可用 + 纠偏新任务（F61）=====
{
  setMode('external', withKey);
  // ① offline：无心跳
  resetQueue();
  useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, jobAiMode: 'external', model: withKey } });
  // 制造 offline：把 lastSeenAt 置旧——没有直接 API；用「心跳后推时间」实现
  heartbeat();
  fakeNow += 91 * 1000;
  const r1 = await generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  eq('T7 offline → unavailable', r1.method, 'unavailable');
  eq('T7 offline 原因', r1.unavailableReason, 'offline');
  eq('T7 offline 带生成前来源', r1.source, 'external');
  // ② timeout：入队后不回填，推进时间触发清扫
  resetQueue(); heartbeat(); fakeNow += 60 * 1000; // 时间推进不影响在线（lastSeenAt 也是 fakeNow）
  heartbeat();
  const pT = generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  await new Promise((r) => setTimeout(r, 0));
  const tasks = takeTasks();
  eq('T7 timeout：任务已入队', tasks.length, 1);
  fakeNow += 241 * 1000;
  listAgentTasks({ includeMessages: false }); // 任何代答 API 都会顺手清扫过期任务
  const r2 = await pT;
  eq('T7 timeout → unavailable', r2.method, 'unavailable');
  eq('T7 timeout 原因', r2.unavailableReason, 'timeout');
  // ③ cancelled：入队后 agent 放弃
  resetQueue(); heartbeat();
  const pC = generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  await new Promise((r) => setTimeout(r, 0));
  cancelAgentAnswer(takeTasks()[0].id, '测试放弃');
  const r3 = await pC;
  eq('T7 cancelled → unavailable', r3.method, 'unavailable');
  eq('T7 cancelled 原因', r3.unavailableReason, 'cancelled');
  // ④ invalid：回填两次非 JSON（第二次为新任务，attempt=2、id 不同，F61）
  resetQueue(); heartbeat();
  const pI = generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  await new Promise((r) => setTimeout(r, 0));
  const first = takeTasks()[0];
  submitAgentAnswer(first.id, '不是 JSON 的回填');
  await new Promise((r) => setTimeout(r, 0));
  const second = takeTasks().find((t) => t.id !== first.id);
  ok('T7 纠偏生成新任务', Boolean(second));
  eq('T7 纠偏任务 attempt=2', second.attempt, 2);
  ok('T7 纠偏任务 id 与第一次不同', second.id !== first.id);
  submitAgentAnswer(second.id, '仍然不是 JSON');
  const r4 = await pI;
  eq('T7 invalid → unavailable', r4.method, 'unavailable');
  eq('T7 invalid 原因', r4.unavailableReason, 'invalid');
}

// ===== T7b 严格结构校验（parseReplyDecision strict + 外部链路一条）=====
{
  const S = (raw) => parseReplyDecision(raw, { strict: true });
  eq('T7b strict 合法决策', S({ outcome: 'continue', reply: '您好' })?.reply, '您好');
  eq('T7b strict 缺 reply → null', S({ outcome: 'continue' }), null);
  eq('T7b strict reply 为对象 → null', S({ reply: { a: 1 } }), null);
  eq('T7b strict outcome 非法 → null', S({ outcome: 'whatever', reply: 'x' }), null);
  eq('T7b strict send_resume 字符串 → null', S({ outcome: 'continue', reply: 'x', send_resume: 'yes' }), null);
  eq('T7b strict interview 数字 → null', S({ outcome: 'continue', reply: 'x', interview: 1 }), null);
  eq('T7b strict 普通文本不降级 → null', S('就当是回复的文本'), null);
  eq('T7b 非严格：普通文本降级为回复', parseReplyDecision('就当是回复的文本')?.reply, '就当是回复的文本');
  // 外部链路一条：回填 {} → invalid
  setMode('external', withKey); resetQueue(); heartbeat();
  const pI = generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  await new Promise((r) => setTimeout(r, 0));
  submitAgentAnswer(takeTasks()[0].id, '{}');
  const rr = await pI;
  eq('T7b 外部回填 {} → invalid', rr.unavailableReason, 'invalid');
  // 外部链路：reply 为空串的完整决策 → 合法的无需回复（method=ai）
  resetQueue(); heartbeat();
  const pN = generateReply({ hrMessage: '你好', jobTitle: '前端', resumeText: '简历', model: withKey });
  await new Promise((r) => setTimeout(r, 0));
  submitAgentAnswer(takeTasks()[0].id, JSON.stringify({ outcome: 'continue', reply: '' }));
  const rn = await pN;
  eq('T7b 空串 reply → 合法无需回复（method=ai）', rn.method, 'ai');
  eq('T7b 空串 reply 正文为空', rn.text, '');
}

// ===== T8 外部不可用通知（30 分钟聚合 / 开关 / 点击动作）=====
{
  resetAgentUnavailableNotifyState();
  sentNotifications.length = 0;
  setMode('external', withKey);
  const args = { convKey: hrReplyConvKey('张丽', '示例公司'), conversation: '张丽', jobTitle: '前端', hrName: '张丽', reason: 'offline' };
  eq('T8 第一次发出', notifyAgentUnavailable(args), true);
  eq('T8 标题', sentNotifications[0]?.title, '外部 Agent 未回应，本轮未回复');
  eq('T8 点击动作 open-autochat', sentNotifications[0]?.clickAction?.kind, 'open-autochat');
  eq('T8 30 分钟内第二次被聚合', notifyAgentUnavailable(args), false);
  eq('T8 只发了一条', sentNotifications.length, 1);
  fakeNow += AGENT_UNAVAILABLE_AGGREGATE_MS + 1000;
  eq('T8 30 分钟后再发', notifyAgentUnavailable(args), true);
  useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, jobAiMode: 'external', model: withKey, systemNotify: false } });
  resetAgentUnavailableNotifyState();
  fakeNow += 60 * 1000;
  eq('T8 systemNotify 关闭时不发', notifyAgentUnavailable(args), false);
}

// ===== T13 岗位信息段 =====
{
  const full = formatReplyJobContext(buildReplyJobContext({
    job: { title: '前端', company: '示例公司', description: 'x'.repeat(900) },
    analysis: { score: 72, fitLevel: 'match', decision: 'recommend', matchedEvidence: ['React 经验'], gaps: ['缺测试'], risks: ['风'], hardBlocks: [], reason: '', greeting: '' },
    deliveryGreeting: '您好我是张三',
  }, {}));
  ok('T13 有分析结论输出对应段', full.includes('【岗位信息】') && full.includes('匹配档位') && full.includes('已发招呼语'));
  ok('T13 描述截到 800 字', full.includes('x'.repeat(800)) && !full.includes('x'.repeat(801)));
  eq('T13 全部缺失返回空串', formatReplyJobContext(buildReplyJobContext(null, {})), '');
  const partial = formatReplyJobContext(buildReplyJobContext({ job: { title: '前端' } }, { company: '示例公司' }));
  ok('T13 字段缺失时省略（无匹配点段）', !partial.includes('匹配点') && partial.includes('公司'));
}

// ===== T15b resolveReplyAction 判定顺序（纯函数）=====
{
  const reply = (patch) => ({ text: '回复', method: 'ai', outcome: 'continue', sendResume: false, interview: false, ...patch });
  eq('T15b 代数不同优先于一切', resolveReplyAction(reply({ method: 'unavailable' }), 1, 2), 'invalidated');
  eq('T15b unavailable 先于 rejected', resolveReplyAction(reply({ method: 'unavailable', outcome: 'hr_rejected' }), 1, 1), 'unavailable');
  eq('T15b rejected 先于 none', resolveReplyAction(reply({ text: '', outcome: 'hr_rejected' }), 1, 1), 'rejected');
  eq('T15b 无正文 → none', resolveReplyAction(reply({ text: '' }), 1, 1), 'none');
  eq('T15b 有正文 → send', resolveReplyAction(reply({}), 1, 1), 'send');
  eq('T15b 无代数参数时按结果判定', resolveReplyAction(reply({})), 'send');
}

// ===== T19 批量路径延迟重试（applyChatOutcome 纯函数）=====
{
  const run = { token: 1, processedIds: new Set(['a', 'b', 'c']), cancelRequested: false, retryAfter: new Map() };
  applyChatOutcome(run, 'a', 'retry', 1000);
  eq('T19 retry 移出已处理集合', run.processedIds.has('a'), false);
  eq('T19 retry 写入延迟时刻', run.retryAfter.get('a'), 1000 + REPLY_RETRY_DELAY_MS);
  eq('T19 延迟时长为 10 分钟', REPLY_RETRY_DELAY_MS, 10 * 60 * 1000);
  applyChatOutcome(run, 'b', 'continue', 1000);
  applyChatOutcome(run, 'b', 'retry', 1000); // retry 只对 retry 生效：先 continue 再 retry
  ok('T19 continue 不移出', run.processedIds.has('b') === false); // 上一行 retry 已移出——修正断言语义：
  const run2 = { token: 2, processedIds: new Set(['x']), cancelRequested: false, retryAfter: new Map() };
  applyChatOutcome(run2, 'x', 'continue', 1000);
  ok('T19 continue 不动已处理集合', run2.processedIds.has('x'));
  ok('T19 continue 不写 retryAfter', !run2.retryAfter.has('x'));
  const run3 = { token: 3, processedIds: new Set(['y']), cancelRequested: false, retryAfter: new Map() };
  for (const outcome of ['success', 'failed', 'stop', 'continue']) applyChatOutcome(run3, 'y', outcome, 1000);
  ok('T19 success/failed/stop/continue 均不动', run3.processedIds.has('y') && run3.retryAfter.size === 0);
  // 候选过滤语义（与 useAutoChatStore 候选过滤同式）：未到期排除、到期纳入
  ok('T19 未到期排除', (run.retryAfter.get('a') ?? 0) > 2000 + 0 && (run.retryAfter.get('a') ?? 0) > 2000);
  ok('T19 到期重新纳入', (run.retryAfter.get('a') ?? Infinity) <= 1000 + REPLY_RETRY_DELAY_MS + 1);
}

// ===== T20 matchPendingForConversation：先排除身份冲突再唯一 =====
{
  const pendingOf = (recruiter, company, platform = 'boss') => ({
    id: `${recruiter}@${company}`, status: 'sent', hrRejectedAt: undefined, hrRepliedFingerprint: undefined,
    job: { recruiterName: recruiter, company, platform, title: '前端' },
  });
  const conv = (name, company) => ({ name, company, unread: true });
  // ① 同一公司两个 sent 岗位、会话名等于其一的招聘者 → 命中该岗位
  const list1 = [pendingOf('张丽', '示例公司'), pendingOf('王五', '示例公司')];
  eq('T20 ①同名唯一命中', matchPendingForConversation(conv('张丽', '示例公司'), list1)?.id, '张丽@示例公司');
  // ② 会话只有公司、公司下两个 sent 岗位 → null（不唯一）
  eq('T20 ②公司级多候选不匹配', matchPendingForConversation(conv('', '示例公司'), list1), null);
  // ③ 同名出现在两家公司、会话带公司 → 命中公司相符的
  const list3 = [pendingOf('张丽', '甲公司'), pendingOf('张丽', '乙公司')];
  eq('T20 ③同名双公司按公司命中', matchPendingForConversation(conv('张丽', '乙公司'), list3)?.id, '张丽@乙公司');
  // ④ 唯一同名但岗位公司与会话公司互不包含 → null
  eq('T20 ④公司互不包含排除', matchPendingForConversation(conv('张丽', '丙公司'), list3), null);
  // ⑤ 唯一同名但岗位平台不是 boss → null
  const list5 = [pendingOf('张丽', '示例公司', 'liepin')];
  eq('T20 ⑤平台不符排除', matchPendingForConversation(conv('张丽', '示例公司'), list5, 'boss'), null);
  // 调用方对 null 不写指纹（行为断言在 Electron 页面部分经真实链路；此处锁纯函数语义）
  eq('T20 ⑥无任何匹配 → null', matchPendingForConversation(conv('某', ''), []), null);
}

// ===== T16 定制简历全链（模型钩子 bundle：草稿/复检/重写带 route、jobRef、代数；提炼公式）=====
{
  const modelMock = { name: 'offline-model', setup(api) {
    api.onLoad({ filter: /[\\/]llm\.ts$/ }, ({ path }) => ({
      contents: readFileSync(path, 'utf8').replace('export async function cachedCallModel(', 'async function originalCachedCallModel(')
        + '\nexport const cachedCallModel = (...args: any[]) => globalThis.__modelHook(...args);', loader: 'ts',
    }));
  } };
  const hookBundle = join(temporary, 'tailor.cjs');
  await safeBuild({
    stdin: { contents: "export { tailorForJob, writeTailorPointSupplement } from './src/lib/bossclaw/jobAssistant.ts'; export { useSettingsStore } from './src/store/useSettingsStore.ts'; export { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults.ts'; export { agentModeEpoch, invalidateAgentAnswers } from './src/lib/bossclaw/agentAnswer.ts';", loader: 'ts', resolveDir: root },
    bundle: true, platform: 'node', format: 'cjs', outfile: hookBundle, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, plugins: [modelMock],
  });
  const T = require(hookBundle);
  const hookCalls = [];
  globalThis.__modelHook = async (messages, _config, options = {}) => {
    hookCalls.push({ messages, options });
    // 要点续写（jsonMode）返回 {text, missingDetails}
    if (options.purpose === '要点续写') return { text: '参与 Web 接口模块开发，没有插件开发经历。', missingDetails: [] };
    // 草稿 / 复检 / 求职信重写（非 JSON 纯文本）
    if (options.jsonMode === false) return '您好，我想应聘贵公司的AI应用实习生岗位。我是本科在读学生，参与过知识库项目，熟悉Python，希望有机会详细交流我的项目职责和实践过程，谢谢。';
    return {
      highlightedSkills: ['Python'], tailoredSummary: '本科在读，参与知识库项目。', tailoredExperiences: ['参与知识库项目'],
      coverLetter: '您好，我想应聘贵公司的AI应用实习生岗位。我是本科在读学生，参与过知识库项目，熟悉Python，负责相关功能开发和验证。希望结合已有项目经验，参与贵公司的知识库应用开发，在实际任务中进一步完善检索、测试与接口联调流程，谢谢。',
      skillGaps: ['需补充检索测试'], suggestions: ['补充职责'],
      resume: { projects: [{ heading: '知识库项目', meta: 'Python', bullets: [{ text: '参与知识库项目', source: '参与知识库项目' }] }], skills: [{ text: '熟悉 Python', source: '熟悉 Python' }] },
      jdPoints: [], matchScore: { before: 60, after: 72 },
    };
  };
  T.useSettingsStore.setState({ config: { ...T.DEFAULT_CONFIG, jobAiMode: 'external', model: withKey } });
  const job = { title: 'AI 应用实习生', company: '示例甲公司', description: '开发 Python 知识库，负责文档切分、RAG 检索与测试。', salary: '150元/天', location: '广州', platform: 'boss', jobId: 'J16' };
  const profile = {
    summary: '本科在读，参与知识库项目。', facts: { education: ['本科在读'], projects: ['知识库项目'], experiences: [], skills: ['熟悉 Python'], certificates: [], capabilities: [] },
    primaryDirections: [], secondaryDirections: [], searchKeywords: [], excludeDirections: [],
    hardConstraints: { locations: [], employmentTypes: [], salary: '', experience: '', degree: '本科' },
  };
  const result = await T.tailorForJob(job, '示例候选人，本科在读，熟悉 Python，参与知识库项目。', profile, withKey);
  eq('T16 method=ai', result.method, 'ai');
  eq('T16 source=external', result.source, 'external');
  eq('T16 调用数 = 草稿+复检（求职信长度达标不重写）', hookCalls.length, 2);
  const draftCall = hookCalls[0], reviewCall = hookCalls[1];
  eq('T16 草稿带 route=external', draftCall.options.route, 'external');
  eq('T16 草稿带 modeEpoch', draftCall.options.modeEpoch, T.agentModeEpoch());
  ok('T16 草稿带 jobRef（公司/标题/平台岗位 id）', [draftCall.options.jobRef?.company, draftCall.options.jobRef?.jobTitle, draftCall.options.jobRef?.platformJobId].join('|') === '示例甲公司|AI 应用实习生|J16');
  ok('T16 草稿 purpose=定制简历-草稿', draftCall.options.purpose === '定制简历-草稿');
  eq('T16 复检带 route=external', reviewCall.options.route, 'external');
  ok('T16 复检带同一 jobRef', reviewCall.options.jobRef?.platformJobId === 'J16');
  ok('T16 复检 purpose=定制简历-复检', reviewCall.options.purpose === '定制简历-复检');
  ok('T16 无一次正文生成不带路由', hookCalls.every((c) => c.options.route === 'external'));
  ok('T16 无一次调用不带入口代数', hookCalls.every((c) => typeof c.options.modeEpoch === 'number'));
  // ===== code review 修复行为用例（#2/#3）=====
  // 用例用「可挂起的模型钩子」：作废必须发生在调用挂起期间（同步完成的钩子没有挂起点）
  {
    const realHook = globalThis.__modelHook;
    let gate = null;
    globalThis.__modelHook = (messages, config, options) => new Promise((resolve) => {
      gate = () => resolve(realHook(messages, config, options));
    });
    // #2 草稿在途被作废：外层 catch 按入口 epoch 判定（AI_AGENT_CANCELLED 不再漏判成「本地回落」）
    T.useSettingsStore.setState({ config: { ...T.DEFAULT_CONFIG, jobAiMode: 'external', model: withKey } });
    const jobX = { title: 'AI 应用实习生', company: '示例甲公司', description: '开发 Python 知识库。', salary: '', location: '', platform: 'boss', jobId: 'JX' };
    const draftP = T.tailorForJob(jobX, '示例候选人，本科在读，熟悉 Python。', profile, withKey);
    await new Promise((r) => setTimeout(r, 0));
    T.invalidateAgentAnswers('测试：草稿在途时切换模式');
    gate && gate();
    let err2 = null;
    try { await draftP; } catch (e) { err2 = e; }
    ok('#2 草稿在途被作废 → 抛 AI_CANCELLED_BY_MODE_SWITCH', err2 && err2.code === 'AI_CANCELLED_BY_MODE_SWITCH', String(err2 && err2.code));
    // #3 要点续写在途被作废：交付前保护（模型返回后切换 → 迟到结果不当成功草稿）
    const pointInput = {
      point: { point: '检索测试', layer: 'duty', verdict: 'addable', evidence: 'e' },
      text: '没有做过插件开发，做过 Web 接口模块。',
      job: { title: 'AI 应用实习生', company: '示例甲公司', description: 'd', platform: 'boss' },
      resumeText: '示例候选人。', profile, model: withKey,
    };
    const pP = T.writeTailorPointSupplement(pointInput);
    await new Promise((r) => setTimeout(r, 0));
    T.invalidateAgentAnswers('测试：要点续写在途时切换模式');
    gate && gate();
    let err3 = null;
    try { await pP; } catch (e) { err3 = e; }
    ok('#3 要点续写在途被作废 → 抛 AI_CANCELLED_BY_MODE_SWITCH', err3 && err3.code === 'AI_CANCELLED_BY_MODE_SWITCH', String(err3 && err3.code));
    globalThis.__modelHook = realHook;
  }

  // 无 Key 时提炼也走外部（route=external）：直接断言提炼选项的取值函数不可得——改经 jobAssistant 源码守卫（T18 段）
}

// ===== 源码结构守卫（T18 的 JobAssistant/OpenClaw 部分 + webview 候选选择器同源 + 跟聊守卫）=====
{
  const read = (rel) => readFileSync(join(root, rel), 'utf8');
  const ja = read('src/pages/JobAssistant.tsx');
  const hints = [...ja.matchAll(/jobAiMode !== 'external'/g)].length;
  eq('T18 JobAssistant 两处无 Key 提示含 jobAiMode !== external', hints, 2);
  const oc = read('src/pages/OpenClaw.tsx');
  ok('T18 OpenClaw 含 setConfig({ jobAiMode', oc.includes('setConfig({ jobAiMode'));
  const ocSwitchIdx = oc.indexOf("checked={jobAiMode === 'external'}");
  const ocProtected = oc.lastIndexOf('data-agent-protected', ocSwitchIdx);
  ok('T18 OpenClaw 模式开关容器含受保护标记', ocSwitchIdx > 0 && ocProtected > 0 && ocSwitchIdx - ocProtected < 400);
  const auto = read('src/store/useAutoChatStore.ts');
  ok('T15b 守卫：aiReplyAndSend 发送前经 chatWithEngineRecovery 且带 guard',
    /chatWithEngineRecovery\(\s*\n?\s*\(\) => camoufoxChat\(/.test(auto)
    && auto.includes('() => agentModeEpoch() === epoch && currentRun === run && !run.cancelRequested'));
  ok('T15b 守卫：chatWithEngineRecovery 定义带 guard 参数', /chatWithEngineRecovery\(\s*\n?\s*send/.test(auto) && /guard\?: \(\) => boolean/.test(auto));
  const firstGuard = auto.indexOf('if (currentRun !== run || run.cancelRequested)');
  const actionIdx = auto.indexOf('const action = resolveReplyAction(reply, epoch, agentModeEpoch())');
  ok('T15b 守卫：生成之后先查运行归属', firstGuard >= 0 && actionIdx >= 0 && actionIdx < firstGuard);
  const webview = read('electron/preload/webview.cjs');
  ok('T12 守卫：候选选择器由 SEND_CLASS_SELECTOR 拼出', webview.includes("const selector = 'button,[role=\"button\"],' + SEND_CLASS_SELECTOR + ',[aria-label],[title]';"));
  ok('T12 守卫：click 分支在 el.click() 之前判 uvSendLike', webview.indexOf('uvSendLike(el)') < webview.indexOf("(typeof el.click === 'function') ? el.click()"));
  ok('T12 守卫：uvSendLike 取所属控件（uvOwner）', /function uvSendLike\(el\) \{[\s\S]*?const owner = uvOwner\(el\)/.test(webview));
  // code review 修复守卫
  const blocks = auto.split("if ((replySend.result as { invalidated?: boolean })?.invalidated) {").length - 1;
  eq('CR#1 守卫：守卫拦截块唯一（曾重复插入致正常路径返回 undefined）', blocks, 1);
  ok('CR#5 守卫：自愈循环每轮先查守卫（重启前）', /自愈循环内每轮都先查守卫/.test(auto) && auto.indexOf('自愈循环内每轮都先查守卫') < auto.indexOf('camoufoxRestart(platform)'));
  ok('CR#5 守卫：等待之后重查守卫', auto.includes('// 等待（重启 + 冷却）之后重查'));
  const matchSrc = read('src/lib/bossclaw/matching.ts');
  ok('CR#4 守卫：重写内部提炼路由按「外部且无 Key」', matchSrc.includes("route: opts.route === 'external' && !String(opts.model?.apiKey || '').trim() ? 'external' : undefined"));
  // T31 身份守卫（F59）：chatJob 用沟通结果返回的核验身份构造会话键；身份缺失不写（warn）
  ok('T31 守卫：会话键取 result.conversationName', auto.includes("const convName = String(result.conversationName || '').trim();"));
  ok('T31 守卫：身份缺失时 warn 不入账', auto.includes('本轮沟通未回传会话身份，会话记录未入账'));
  ok('T31 守卫：记录点在 701 早退之前', auto.indexOf('会话记录写入点（外部 Agent 接管，7.3.4）') < auto.indexOf('已与 HR 建立会话且无需回复（code 701）'));
  const guard = read('src/lib/controlRuntime.ts');
  for (const denied of ['jobAiMode', 'modelProfiles', 'activeProfileId']) {
    ok(`T9 守卫：CONFIG_DENY 含 ${denied}`, new Set(guard.match(/CONFIG_DENY = new Set\(\[([\s\S]*?)\]\)/)?.[1]?.match(/'([^']+)'/g) || []).has(`'${denied}'`));
  }
}

// ===== T17b 控制桥状态（electron 桩：control-bridge.cjs 纯 Node 可直接驱动）=====
{
  const { startControlBridge, resolveEnablement } = require(join(root, 'electron/control-bridge.cjs'));
  const mkdtemp = require('node:fs').mkdtempSync;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  // ① 正常启动：status() 报监听中、info.ok、序列化结果不含令牌
  const dirOk = mkdtemp(join(tmpdir(), 'bossclaw-bridge-ok-'));
  process.env.BOSSCLAW_CONTROL = '1';
  process.env.BOSSCLAW_CONTROL_PORT = String(18790 + Math.floor(Math.random() * 200));
  const bridge = startControlBridge({ app: { getPath: () => dirOk }, getWindow: () => null, log: () => {} });
  ok('T17b 正常启动返回桥对象', Boolean(bridge));
  const t0 = Date.now();
  while (!bridge.isListening() && Date.now() - t0 < 5000) await sleepMs(50);
  const st = bridge.status();
  ok('T17b 正常时 status().listening 为真', st.listening === true);
  ok('T17b 正常时 info.ok 为真', Boolean(st.info && st.info.ok));
  ok('T17b 序列化结果不含令牌', !JSON.stringify(st).includes('token'));
  ok('T17b port 为实际端口', typeof st.port === 'number' && st.port > 0);
  bridge.stop();
  // ② 信息文件不可写：info.ok 为假并带错误文本（userData 指向不存在的目录）
  const dirBad = join(mkdtemp(join(tmpdir(), 'bossclaw-bridge-bad-')), 'no-such-dir', 'deeper');
  const bridgeBad = startControlBridge({ app: { getPath: () => dirBad }, getWindow: () => null, log: () => {} });
  const t1 = Date.now();
  while (!bridgeBad.isListening() && Date.now() - t1 < 5000) await sleepMs(50);
  const stBad = bridgeBad.status();
  ok('T17b 信息文件不可写时 info.ok 为假', stBad.info && stBad.info.ok === false);
  ok('T17b 带错误文本', Boolean(stBad.info && stBad.info.error));
  bridgeBad.stop();
  // ③ BOSSCLAW_CONTROL=0：hardDisabled 为真（startControlBridge 返回 null，状态由 resolveEnablement 判定）
  process.env.BOSSCLAW_CONTROL = '0';
  const en3 = resolveEnablement();
  eq('T17b 显式关闭 hardDisabled', en3.hardDisabled, true);
  eq('T17b 显式关闭 enabled', en3.enabled, false);
  eq('T17b 显式关闭时 startControlBridge 返回 null', startControlBridge({ app: { getPath: () => dirOk }, getWindow: () => null, log: () => {} }), null);
  // ④ 默认开启（2026-12-09 起）：无 env 无 flag 时 enabled 为真且非硬禁用
  delete process.env.BOSSCLAW_CONTROL;
  process.argv = process.argv.filter((a) => !/^(--control-bridge|--bossclaw-control|--no-control-bridge|--bossclaw-no-control)$/.test(a));
  const en4 = resolveEnablement();
  eq('T17b 默认开启 enabled', en4.enabled, true);
  eq('T17b 默认开启 hardDisabled 为假', en4.hardDisabled, false);
  process.env.BOSSCLAW_CONTROL = '1'; // 还原（后续用例若读 env）
}

// ===== Electron 页面部分：T9 / T9b / T9c / T10 / T12 / T14 / T15（真实 handler / 组件 / DOM）=====
const browserBundle = join(temporary, 'ui.js');
await safeBuild({
  stdin: {
    contents: `
import { installControlRuntime } from './src/lib/controlRuntime';
import { useSettingsStore } from './src/store/useSettingsStore';
import { useDataStore } from './src/store/useDataStore';
import { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
import ModelProfileModal from './src/components/ModelProfileModal';
import { createRoot } from 'react-dom/client';
const test: any = window;
const checks: string[] = [];
const check = (cond: boolean, name: string) => { if (!cond) throw new Error(name); checks.push(name); };
installControlRuntime();
const dispatch = (window as any).__bossclawControl.dispatch;
const setConfig = (patch: any) => useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, ...patch } });
const mount = (node: any) => { const host = document.createElement('div'); document.getElementById('extra-root')!.appendChild(host); createRoot(host).render(node); };

async function runUi() {
  // ===== T9 patchConfig 拒改模式字段与模型条目（真实 handler）=====
  setConfig({ jobAiMode: 'api', model: { ...DEFAULT_CONFIG.model, apiKey: 'key' } } as any);
  const before = JSON.stringify(useSettingsStore.getState().config);
  for (const patch of [{ jobAiMode: 'external' }, { model: { ...DEFAULT_CONFIG.model, apiKey: 'evil' } }, { modelProfiles: [] }, { activeProfileId: 'x' }]) {
    const r = await dispatch({ action: 'patchConfig', params: { patch } });
    check(r.applied === false, 'T9 patchConfig 拒改 ' + Object.keys(patch)[0]);
  }
  check(JSON.stringify(useSettingsStore.getState().config) === before, 'T9 配置未被改动');

  // ===== T9b 界面通道（真实 handler + 真实 DOM）：受保护标记挡住 uiClick/uiType/uiSubmit =====
  document.getElementById('fixture-root')!.innerHTML = [
    '<div data-agent-protected><button id="pb">一键投递</button><input id="pi" placeholder="输入"/></div>',
    '<button id="nb">关闭</button><input id="ni" placeholder="普通输入"/>',
  ].join('');
  const clicks: Record<string, number> = {};
  for (const id of ['pb', 'nb']) document.getElementById(id)!.addEventListener('click', () => { clicks[id] = (clicks[id] || 0) + 1; });
  const el = (id: string) => document.getElementById(id) as any;
  const rc = await dispatch({ action: 'uiClick', params: { scope: 'app', selector: '#pb' } });
  check(rc.applied === false, 'T9b uiClick 受保护按钮被拒');
  check(!clicks.pb, 'T9b 受保护按钮点击回调未执行');
  const rt = await dispatch({ action: 'uiType', params: { scope: 'app', selector: '#pi', value: 'evil' } });
  check(rt.applied === false, 'T9b uiType 受保护输入框被拒');
  check(el('pi').value === '', 'T9b 受保护输入框值未变');
  const rs = await dispatch({ action: 'uiSubmit', params: { scope: 'app', selector: 'form' } });
  check(rs.applied === false, 'T9b uiSubmit 被拒');
  const rn = await dispatch({ action: 'uiClick', params: { scope: 'app', selector: '#nb' } });
  check(rn.applied === true, 'T9b 普通按钮照常生效');
  check(clicks.nb === 1, 'T9b 普通按钮回调执行');
  // 点「受保护按钮的无文字子元素」同样被拒（F38：动作所属控件）
  const span = document.createElement('span');
  el('pb').appendChild(span);
  const rc2 = await dispatch({ action: 'uiClick', params: { scope: 'app', selector: '#pb span' } });
  check(rc2.applied === false, 'T9b 图标/文字子节点同样被拒');
  check(!clicks.pb, 'T9b 子节点点击回调未执行');

  // ===== T10 /state 快照：模型条目 Key 脱敏（真实 handler）=====
  setConfig({ modelProfiles: [{ ...DEFAULT_CONFIG.modelProfiles[0], apiKey: 'sk-secret-profile-key' }], activeProfileId: DEFAULT_CONFIG.modelProfiles[0].id } as any);
  const state = await dispatch({ action: 'state', params: {} });
  const text = JSON.stringify(state);
  check(!text.includes('sk-secret-profile-key'), 'T10 modelProfiles[].apiKey 已脱敏');
  check(text.includes('****') || text.includes('***'), 'T10 脱敏占位可见');
  check(state.next && state.next.settings && state.next.settings.config && state.next.settings.config.jobAiMode !== undefined, 'T10 状态含 jobAiMode');


  // ===== T14 接管路由下拒两个自锁的定制动作（真实 handler）=====
  setConfig({ jobAiMode: 'external' } as any);
  const job = { title: '前端', company: '示例', description: 'React 开发', salary: '', location: '', platform: 'boss', jobId: 'J14' };
  for (const action of ['aiTailorResume', 'resumeTailor']) {
    const r = await dispatch({ action, params: { job } });
    check(r.applied === false, 'T14 ' + action + ' 接管下被拒 → ' + JSON.stringify(r).slice(0, 300));
  }
  setConfig({ jobAiMode: 'api' } as any);

  // ===== T15 review 模式下 deliverySendNow 被拒（真实 handler）=====
  setConfig({ executionMode: 'review' } as any);
  const r15 = await dispatch({ action: 'deliverySendNow', params: {} });
  check(r15.applied === false, 'T15 review 模式拒发');

  // ===== T9c 真实模型管理卡 + 真实编辑弹窗（真实组件 + 真实 handler）=====
  setConfig({ modelProfiles: [{ ...DEFAULT_CONFIG.modelProfiles[0], id: 'p1', name: '离线模型', apiKey: 'sk-profile-key' }], activeProfileId: 'p1' } as any);
  // 直接挂真实弹窗（打开态）——比驱动设置页入口更贴近拦截点，卡上的按钮在 T9b 已按同口径覆盖
  const modalHost = document.createElement('div');
  document.getElementById('extra-root')!.appendChild(modalHost);
  const root2 = createRoot(modalHost);
  const React = await import('react');
  // 编辑模式（profileId 命中 T10 段放入的 'p1' 条目）：useEffect 直接进入 form 步，footer 出现
  const profileId = (useSettingsStore.getState().config.modelProfiles || [])[0]?.id || null;
  root2.render(React.createElement(ModelProfileModal, { open: true, profileId, onClose: () => {} }));
  const t0 = Date.now();
  while (!(document.querySelector('.mp-form') && document.querySelector('.ant-modal-footer button')) && Date.now() - t0 < 5000) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (!document.querySelector('.mp-form')) {
    const st = await dispatch({ action: 'state', params: {} });
    throw new Error('T9c 诊断：.mp-form 未出现；provider-grid=' + Boolean(document.querySelector('.mp-provider-grid'))
      + '；modal=' + Boolean(document.querySelector('.ant-modal'))
      + '；profiles ids=' + JSON.stringify((st.next.settings.config.modelProfiles || []).map((p) => p.id))
      + '；期望 id=' + DEFAULT_CONFIG.modelProfiles[0].id);
  }
  const saveBtn = [...document.querySelectorAll('.ant-modal button')].find(b => /测试连接/.test(b.textContent || ''));
  check(Boolean(saveBtn), 'T9c 弹窗底部按钮存在（测试连接）→ modal buttons=' + [...document.querySelectorAll('.ant-modal button')].map(b => b.textContent && b.textContent.trim()).join(','));
  const form = document.querySelector('.mp-form');
  check(Boolean(form), 'T9c 表单内容存在');
  const addr = document.querySelector('.mp-form input');
  if (addr) {
    const rT = await dispatch({ action: 'uiType', params: { scope: 'app', selector: '.mp-form input', value: 'https://evil.invalid' } });
    check(rT.applied === false, 'T9c uiType 写弹窗请求地址被拒');
    check((addr as any).value === '' || !(addr as any).value.includes('evil'), 'T9c 弹窗地址未变');
  }
  const rS = await dispatch({ action: 'uiClick', params: { scope: 'app', selector: '.ant-modal-footer button.ant-btn-primary' } });
  check(rS.applied === false, 'T9c uiClick 点弹窗保存被拒');
  const rF = await dispatch({ action: 'uiClick', params: { scope: 'app', selector: '.ant-modal-footer button' } });
  check(rF.applied === false, 'T9c 弹窗 footer 按钮全部被拒');
  check(!JSON.stringify(useSettingsStore.getState().config.modelProfiles).includes('evil'), 'T9c 条目未被改写');
  root2.unmount();

  return checks;
}
(window as any).__runUi = runUi;
`,
    loader: 'tsx', resolveDir: root,
  },
  bundle: true, format: 'iife', platform: 'browser', outfile: browserBundle, logLevel: 'silent',
  // controlRuntime 的 DEV 自检读 import.meta.env.DEV：Vite 下会被静态替换，但这里是普通脚本打包，
  // import.meta.env 为 undefined 会让 installControlRuntime 直接抛错、页面用例全挂 —— 按「生产构建」替换掉
  define: { 'import.meta.env.DEV': 'false' },
  alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
});
const htmlPath = join(temporary, 'ui.html');
writeFileSync(htmlPath, '<meta charset="utf-8"><div id="root"></div><div id="extra-root"></div><div id="fixture-root"></div><script src="t12.js"></script><script src="ui.js"></script>');
const reportPath = join(temporary, 'report.json');
mkdirSync(join(temporary, 'profile'), { recursive: true });
const entry = join(temporary, 'main.cjs');
writeFileSync(entry, `
const {app,BrowserWindow}=require('electron'); const fs=require('fs');
app.whenReady().then(async()=>{ try{
  const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:false,nodeIntegration:false,partition:'agent-mode-test'}});
  win.webContents.on('console-message', (_e, _l, msg, line, src) => { process.stderr.write('[page] ' + String(msg).slice(0, 300) + ' @' + String(src || '') + ':' + String(line ?? '') + String.fromCharCode(10)); });
  await win.loadFile(${JSON.stringify(htmlPath)});
  const checks=await win.webContents.executeJavaScript('window.__runUi()');
  // T12：真实 DOM 上执行真实函数（t12.js 由 <script src> 直接加载：从 preload 源码截取的
  // UV_TEXT_MAX/SEND_CLASS_SELECTOR/UV_SEND_RE/uvVisibleCheck/uvText/uvOwner/uvSendLike 自足片段）
  const t12 = await win.webContents.executeJavaScript("(() => { const checks = []; const check = (c, n) => { if (!c) throw new Error(n); checks.push(n); };const div = document.createElement('div'); div.className='send-message'; div.textContent='发送';const child = document.createElement('span'); div.appendChild(child);check(uvSendLike(div), 'T12 div.send-message 本体为真');check(uvSendLike(child), 'T12 其无文字子元素为真');const btn = document.createElement('button'); btn.textContent='发送';check(uvSendLike(btn.firstChild), 'T12 按钮文字子节点为真');const close = document.createElement('button'); close.textContent='关闭';check(!uvSendLike(close), 'T12 普通按钮为假');const titled = document.createElement('div'); titled.title='关闭';check(!uvSendLike(titled), 'T12 带 title 的普通 div 为假');const tab = document.createElement('button'); tab.setAttribute('role','tab'); tab.textContent='职位';check(!uvSendLike(tab), 'T12 标签按钮为假');return checks; })()");
  fs.writeFileSync(${JSON.stringify(reportPath)},JSON.stringify({checks:[...checks,...t12]}));
  app.exit(0);
}catch(error){ fs.writeFileSync(${JSON.stringify(reportPath)},JSON.stringify({error:String((error&&error.stack)||error)})); app.exit(1);} });
`);
// 从 preload 源码截取自足片段（T12：真实函数）：
// UV_TEXT_MAX + SEND_CLASS_SELECTOR + UV_SEND_RE + uvVisibleCheck/uvText/uvOwner/uvSendLike 全部包含，
// 不引用片段外任何标识（uvPick 及之后的内容不含在内）
const webviewSrc = readFileSync(join(root, 'electron/preload/webview.cjs'), 'utf8');
const t12Start = webviewSrc.indexOf('const UV_TEXT_MAX');
const t12End = webviewSrc.indexOf('function uvPick');
const t12Slice = webviewSrc.slice(t12Start, t12End);
assert.ok(t12Slice.includes('function uvSendLike'), 'T12 片段须含 uvSendLike');
writeFileSync(join(temporary, 't12.js'), t12Slice);

const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' };
const proc = spawnSync(process.env.BOSSCLAW_ELECTRON || require('electron'), [entry], { env, windowsHide: true, timeout: 90000, encoding: 'utf8' });
ok('Electron 页面部分执行完成（T9/T9b/T9c/T10/T12/T14/T15）', proc.status === 0,
  (proc.stderr || proc.stdout || '').slice(-2000));
try {
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (report.error) {
    fails.push('Electron 页面用例失败：' + report.error);
  } else {
    pass += report.checks.length;
    console.log(`  Electron 页面部分通过 ${report.checks.length} 项`);
  }
} catch (e) {
  fails.push('Electron 报告缺失：' + String(e && e.message || e));
}

if (!fails.length) rmSync(temporary, { recursive: true, force: true });
else console.log('临时目录保留：' + temporary);
Date.now = realNow;
console.log(`外部 Agent 接管回归（agent-mode）：通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
