// 隔离驱动实际 Camoufox 客户端和工作台投递函数，不访问平台、不读取用户数据。
import assert from 'node:assert/strict';
import { build, transform } from 'esbuild';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'bossclaw-first-contact-'));
const require = createRequire(import.meta.url);
let passed = 0;
const failures = [];
const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};
globalThis.document = {
  addEventListener() {}, removeEventListener() {}, visibilityState: 'visible',
  documentElement: { getAttribute: () => 'light' },
};
const requests = [];
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  electron: { camoufoxCall: async (action, payload) => {
    requests.push({ action, payload });
    return { ok: true, sent: true, outcome: 'sent', textConfirmed: true };
  } },
};
async function test(name, run) {
  try { await run(); passed++; }
  catch (error) { failures.push(`${name}: ${error.stack || error}`); }
}
try {
  const out = join(temp, 'logic.cjs');
  await build({
    stdin: { resolveDir: root, loader: 'ts', contents: `
export { camoufoxSend } from './src/lib/bossclaw/camoufox';
export { resolveFirstContactResult } from './src/lib/bossclaw/firstContactResult';
export { useSettingsStore } from './src/store/useSettingsStore';
export { platformSupports } from './src/lib/bossclaw/platforms';
` },
    bundle: true, platform: 'node', format: 'cjs', outfile: out,
    alias: { '@': join(root, 'src') }, logLevel: 'silent',
  });
  const M = require(out);
  await test('BOSS 首次投递携带身份和附件配置，0 延迟不被默认值覆盖', async () => {
    await M.camoufoxSend('fixture-id', '您好，希望进一步沟通该岗位。', 'windows', 'boss', {
      url: 'https://offline.invalid/job', company: '夹具科技', recruiterName: '招聘者甲', title: '工程师',
    }, { sendOnlineResume: true, sendResumeImage: true, resumeImages: [{ name: 'fixture.png', data: 'data:image/png;base64,AA==' }], attachmentDelaySeconds: 0 });
    const { action, payload } = requests.at(-1);
    assert.equal(action, 'send');
    assert.equal(payload.company, '夹具科技');
    assert.equal(payload.recruiterName, '招聘者甲');
    assert.equal(payload.jobTitle, '工程师');
    assert.equal(payload.sendOnlineResume, true);
    assert.equal(payload.sendResumeImage, true);
    assert.equal(payload.resumeImages.length, 1);
    assert.equal(payload.attachmentDelaySeconds, 0);
    assert.equal(payload.mode, undefined, '不以 auto/reply 模式调用会话自动沟通');
  });
  await test('桥返回未知待核实原因时归入安全枚举，不让岗位卡崩溃', () => {
    const result = M.resolveFirstContactResult({ ok: false, needsReview: true, reviewReason: '文字气泡未确认', code: 501 }, 'boss');
    assert.equal(result.kind, 'needs_review');
    assert.equal(result.reason, 'no_bubble');
  });
  const cases = [
    ['本次气泡已确认', { ok: true, sent: true, outcome: 'sent', textConfirmed: true }, 'sent'],
    ['旧 API 成功没有气泡证据', { ok: true, sent: true, method: 'api' }, 'needs_review'],
    ['结构化成功也必须有气泡确认', { ok: true, sent: true, outcome: 'sent' }, 'needs_review'],
    ['真实历史联系', { ok: false, outcome: 'already_contacted', code: 701 }, 'already_contacted'],
    ['HR 待人工回复', { ok: false, outcome: 'manual_reply', code: 700 }, 'manual_reply'],
    ['普通失败文案含继续沟通', { ok: false, outcome: 'failed', code: 500, message: '未找到聊天输入框，需继续沟通多次' }, 'failed'],
    ['仅建立会话不证明已经联系', { ok: false, outcome: 'failed', code: 500, message: '已建立会话但招呼语未发送' }, 'failed'],
    ['没有明确结果的旧桥', { ok: false, code: 500, message: '已建立会话但未确认' }, 'needs_review'],
    ['气泡待核实', { ok: false, code: 501, outcome: 'needs_review' }, 'needs_review'],
    ['无法辨认的桥协议不转普通重试', { ok: false, outcome: 'unknown', code: 500 }, 'needs_review'],
    ['风控不被成功布尔值盖过', { ok: true, sent: true, code: 35 }, 'failed'],
    ['身份冲突', { ok: false, outcome: 'failed', code: 602, conflict: true }, 'failed'],
    ['外部网申', { ok: false, code: 600, external: true }, 'external'],
    ['非 BOSS 历史已投', { ok: true, sent: true, method: 'liepin-already' }, 'already_contacted', 'liepin'],
    ['非 BOSS 现有成功协议', { ok: true, sent: true, method: 'browser' }, 'sent', 'liepin'],
    ['文字已发附件失败', { ok: false, sent: true, outcome: 'sent', textConfirmed: true, message: '附件发送失败' }, 'sent'],
  ];
  for (const [name, input, expected, platform = 'boss'] of cases) {
    await test(name, () => assert.equal(M.resolveFirstContactResult(input, platform).kind, expected));
  }

  const main = readFileSync(join(root, 'electron/main.cjs'), 'utf8');
  const ipcStart = main.indexOf("safeHandle('jc:camoufox-call',");
  const ipcEnd = main.indexOf('\n});', ipcStart) + 4;
  const { validateOutboundText } = require(join(root, 'electron/lib/outbound-text.cjs'));
  await test('真实主进程发送入口透传身份附件与结构化结果，准备拒绝不伪装待核实', async () => {
    for (const scenario of ['success', 'reject', 'no-python', 'timeout']) {
      let handler;
      let posted;
      const context = vm.createContext({
        safeHandle: (_name, fn) => { handler = fn; }, validateOutboundText,
        detectPython: async () => scenario === 'no-python' ? null : 'offline-python',
        ensureCamoufoxDeps: async () => ({ python: 'offline-python' }),
        checkCamoufoxEngine: async () => true,
        camoufoxProcess: {}, CAMOUFOX_PORT: 1, CAMOUFOX_TOKEN: 'offline-fixture-token',
        AbortSignal, dlog() {}, writeLoginStale() {}, clearLoginStale() {},
        fetch: async (_url, init) => {
          posted = JSON.parse(init.body);
          if (scenario === 'timeout') throw new Error('This operation was aborted');
          return { json: async () => ({ ok: true, sent: true, outcome: 'sent', textConfirmed: true }) };
        },
      });
      vm.runInContext(main.slice(ipcStart, ipcEnd), context);
      const result = await handler(null, 'send', {
        jobId: 'offline', greeting: scenario === 'reject' ? 'undefined' : '您好，希望进一步沟通该岗位。',
        company: '夹具科技', recruiterName: '招聘者甲', jobTitle: '工程师',
        sendResumeImage: true, sendOnlineResume: true, resumeImages: [{ name: 'fixture', data: 'offline' }], attachmentDelaySeconds: 0,
      });
      const outcome = M.resolveFirstContactResult(result, 'boss');
      if (scenario === 'success') {
        assert.equal(outcome.kind, 'sent');
        assert.equal(posted.company, '夹具科技');
        assert.equal(posted.recruiterName, '招聘者甲');
        assert.equal(posted.sendResumeImage, true);
        assert.equal(posted.resumeImages.length, 1);
        assert.equal(posted.attachmentDelaySeconds, 0);
      } else if (scenario === 'timeout') {
        assert.equal(outcome.kind, 'needs_review');
        assert.ok(posted, '请求已下发，不能断言未发送');
      } else {
        assert.equal(outcome.kind, 'failed');
        assert.equal(posted, undefined, '准备拒绝没有下发发送请求');
      }
    }
  });
  const source = readFileSync(join(root, 'src/pages/Workbench.tsx'), 'utf8');
  const start = source.indexOf('  const deliverCamoufox = async');
  const end = source.indexOf('  /** 通道 C：', start);
  assert.ok(start >= 0 && end > start);
  const compiled = await transform(`${source.slice(start, end)}\nglobalThis.deliverCamoufox = deliverCamoufox;`, { loader: 'ts' });
  async function run(result, options = {}) {
    const item = {
      id: 'offline', status: 'approved_queue', deliveryGreeting: '您好，希望进一步沟通该岗位。', createdAt: 1,
      job: { platform: options.platform || 'boss', jobId: 'offline', url: 'https://offline.invalid/job', company: '夹具科技', recruiterName: '招聘者甲', title: '工程师' },
      ...options.item,
    };
    const config = { camoufox: { os: 'windows' }, sendResumeImage: true, sendOnlineResume: true, attachmentDelaySeconds: 0 };
    const effects = { sends: [], pauses: [], logs: [], next: 0, delivered: 0, released: 0, claimed: 0 };
    const patch = (_id, change) => Object.assign(item, change);
    const settings = { getState: () => ({ config, setConfig: (change) => Object.assign(config, change) }) };
    const context = vm.createContext({
      useDataStore: { getState: () => ({ pending: [item], imageResumes: [{ name: 'fixture.png', data: 'data:image/png;base64,AA==' }] }) },
      useSettingsStore: settings,
      useAppStore: { getState: () => ({ autoAssist: true }) },
      shouldPreferStealthChannel: () => true, extractEncryptJobId: () => 'offline',
      claimDelivery: () => { effects.claimed++; return true; },
      releaseDelivery: () => { effects.released++; },
      camoufoxStatus: async () => ({ ready: options.ready !== false }),
      platformSupports: M.platformSupports, resolveFirstContactResult: M.resolveFirstContactResult,
      camoufoxSend: async (...args) => {
        effects.sends.push(args);
        if (options.throwSend) throw new Error('offline transport interrupted');
        return result;
      },
      updatePending: patch, setApplyStage() {}, recomputeStats() {},
      addLog: (...args) => effects.logs.push(args),
      pauseAssist: (reason) => effects.pauses.push(reason),
      requestRunNext: () => { effects.next++; },
      handleDelivered: () => { effects.delivered++; patch(item.id, { status: 'sent', sentAt: 123456 }); },
      awaitDeliveryGap: async () => {}, deliveryAbortRef: { current: Boolean(options.cancelled) },
      deliveryInFlightRef: { current: false }, applyTraceRef: { current: [] },
      buildDiagnostics: () => [], isCamoufoxStopCode: (code) => [32, 35, 36].includes(code),
      nextCooldownUntil: () => 999999, classifyRiskCode: () => 'fixture',
    });
    vm.runInContext(compiled.code, context);
    await context.deliverCamoufox(item);
    return { item, effects, config };
  }
  await test('工作台独立落账成功，透传真实身份与附件，不转 opened', async () => {
    const { item, effects } = await run({ ok: true, sent: true, outcome: 'sent', textConfirmed: true });
    assert.equal(item.status, 'sent');
    assert.equal(effects.delivered, 1);
    assert.equal(effects.sends.length, 1);
    assert.equal(effects.sends[0][4].company, '夹具科技');
    assert.equal(effects.sends[0][5].attachmentDelaySeconds, 0);
    assert.equal(effects.sends[0][5].resumeImages.length, 1);
    assert.equal(effects.released, 1);
  });
  for (const outcome of ['already_contacted', 'manual_reply', 'external']) {
    await test(`工作台 ${outcome} 不发送跟聊，不算今日成功`, async () => {
      const { item, effects } = await run({ ok: false, sent: false, outcome });
      assert.equal(item.status, 'skipped');
      assert.equal(item.sentAt, undefined);
      assert.equal(item.retryable, false);
      assert.equal(effects.delivered, 0);
      assert.equal(effects.next, 1);
      assert.equal(effects.sends.length, 1);
    });
  }
  await test('找不到窗口明确失败并暂停，继续沟通文案不触发转队列', async () => {
    const { item, effects } = await run({ ok: false, outcome: 'failed', code: 500, message: '未找到聊天输入框，需继续沟通多次' });
    assert.equal(item.status, 'failed');
    assert.equal(effects.next, 0);
    assert.equal(effects.pauses.length, 1);
    assert.equal(effects.delivered, 0);
  });
  await test('发送证据不足必须待核实，不能普通重试', async () => {
    const { item, effects } = await run({ ok: false, outcome: 'needs_review', code: 501 });
    assert.equal(item.needsReview, true);
    assert.equal(item.retryable, false);
    assert.equal(item.sentAt, undefined);
    assert.equal(effects.next, 0);
    assert.equal(effects.pauses.length, 1);
  });
  await test('发送尝试后的风控保留待核实证据，同时进入冷却', async () => {
    const { item, config } = await run({ ok: false, outcome: 'needs_review', needsReview: true, code: 35 });
    assert.equal(item.needsReview, true);
    assert.equal(item.riskBlocked, true);
    assert.equal(item.retryable, false);
    assert.equal(config.pausedUntil, 999999);
  });
  await test('请求下发后异常不假定未发出，标待核实并释放锁', async () => {
    const { item, effects } = await run(null, { throwSend: true });
    assert.equal(item.needsReview, true);
    assert.equal(item.retryable, false);
    assert.equal(effects.released, 1);
    assert.equal(effects.next, 0);
  });
  await test('风控强制冷却，身份冲突禁止重试', async () => {
    for (const code of [32, 35, 36, 602]) {
      const { item, effects, config } = await run({ ok: false, outcome: 'failed', code });
      assert.equal(item.riskBlocked, true);
      assert.equal(item.retryable, false);
      assert.equal(effects.pauses.length, 1);
      assert.equal(effects.next, 0);
      assert.equal(config.pausedUntil, code === 602 ? undefined : 999999);
    }
  });
  await test('文字成功附件失败仍记 sent，暂停且不允许重发文字', async () => {
    const { item, effects } = await run({ ok: true, sent: true, outcome: 'sent', textConfirmed: true, attachmentWarnings: ['在线简历入口不可用'] });
    assert.equal(item.status, 'sent');
    assert.equal(item.sentAt, 123456);
    assert.equal(item.retryable, false);
    assert.match(item.error, /附件/);
    assert.equal(effects.delivered, 1);
    assert.equal(effects.sends.length, 1);
    assert.equal(effects.pauses.length, 1);
  });
  for (const item of [{ needsReview: true }, { riskBlocked: true }, { sentAt: 1 }, { replySentAt: 1 }]) {
    await test(`已有发送证据或待核实的岗位不下发 ${JSON.stringify(item)}`, async () => {
      const { effects } = await run(null, { item });
      assert.equal(effects.sends.length, 0);
      assert.equal(effects.claimed, 0);
      assert.equal(effects.pauses.length, 1);
    });
  }
  for (const options of [{ ready: false }, { cancelled: true }]) {
    await test(`准备失败或用户暂停不下发 ${JSON.stringify(options)}`, async () => {
      const { item, effects } = await run(null, options);
      assert.equal(item.status, 'approved_queue');
      assert.equal(effects.sends.length, 0);
      assert.equal(effects.released, 1);
    });
  }
  const retryStart = source.indexOf('  const onRetryAllFailed = () => {');
  const retryEnd = source.indexOf('\n  };', retryStart) + 5;
  const retryCompiled = await transform(`${source.slice(retryStart, retryEnd)}\nglobalThis.retryAll = onRetryAllFailed;`, { loader: 'ts' });
  await test('批量重试只入队明确可重试失败，不带走待核实或已有发送记录', () => {
    let pending = [
      { id: 'retry', status: 'failed' },
      { id: 'uncertain', status: 'failed', needsReview: true },
      { id: 'history', status: 'failed', sentAt: 1 },
      { id: 'reply', status: 'failed', replySentAt: 1 },
      { id: 'unsafe', status: 'failed', retryable: false },
      { id: 'risk', status: 'failed', riskBlocked: true },
    ];
    let started = 0;
    const context = vm.createContext({
      useDataStore: { getState: () => ({ pending }) },
      setPending: (next) => { pending = next; },
      message: { info() {} }, addLog() {}, recomputeStats() {},
      startDelivery: () => { started++; },
    });
    vm.runInContext(retryCompiled.code, context);
    context.retryAll();
    assert.equal(started, 1);
    assert.deepEqual(pending.filter((p) => p.status === 'approved_queue').map((p) => p.id), ['retry']);
  });
  const singleRetryStart = source.indexOf('  const onRetry = (id: string) => {');
  const singleRetryEnd = source.indexOf('\n  };', singleRetryStart) + 5;
  const singleRetryCompiled = await transform(`${source.slice(singleRetryStart, singleRetryEnd)}\nglobalThis.retry = onRetry;`, { loader: 'ts' });
  await test('单条重试也不能清掉待核实或既有发送证据，普通失败仍可重试', () => {
    for (const protectedFields of [{ needsReview: true }, { sentAt: 1 }, { replySentAt: 1 }, { riskBlocked: true }, {}]) {
      const item = { id: 'single', status: 'failed', ...protectedFields };
      let changes = 0;
      const context = vm.createContext({
        useDataStore: { getState: () => ({ pending: [item] }) },
        updatePending: (_id, patch) => { changes++; Object.assign(item, patch); },
        message: { warning() {} }, addLog() {},
      });
      vm.runInContext(singleRetryCompiled.code, context);
      context.retry('single');
      const protectedItem = Object.keys(protectedFields).length > 0;
      assert.equal(changes, protectedItem ? 0 : 1);
      assert.equal(item.status, protectedItem ? 'failed' : 'pending');
    }
  });
  await test('附件阶段风控保留文字成功，同时进入冷却', async () => {
    const { item, config, effects } = await run({ ok: false, sent: true, outcome: 'sent', textConfirmed: true, code: 35, attachmentWarnings: ['附件阶段遇到安全验证'] });
    assert.equal(item.status, 'sent');
    assert.equal(effects.delivered, 1);
    assert.equal(config.pausedUntil, 999999);
    assert.ok(effects.pauses.length >= 1);
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
if (process.argv.includes('--python')) {
  const candidates = [process.env.BOSSCLAW_PYTHON];
  try {
    const state = JSON.parse(readFileSync(join(homedir(), '.bossclaw/engine-state.json'), 'utf8'));
    if (typeof state.python === 'string') candidates.push(state.python);
  } catch { /* 无已安装引擎时尝试系统 Python */ }
  candidates.push(process.platform === 'win32' ? 'py' : 'python3', 'python');
  const python = candidates.filter(Boolean).find((candidate) =>
    spawnSync(candidate, ['-I', '-c', 'import playwright.sync_api'], { windowsHide: true, encoding: 'utf8' }).status === 0);
  if (!python) {
    failures.push('Python 离线验证未执行：未找到带 Playwright 的 Python，请设置 BOSSCLAW_PYTHON');
  } else {
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
    if (!env.BOSSCLAW_TEST_BROWSER && process.platform === 'win32') {
      const cache = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'ms-playwright');
      if (existsSync(cache)) {
        const installed = readdirSync(cache).filter((entry) => /^chromium-\d+$/.test(entry)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const entry of installed) {
          const exe = join(cache, entry, 'chrome-win64/chrome.exe');
          if (!existsSync(exe)) continue;
          env.BOSSCLAW_TEST_BROWSER = exe;
          env.BOSSCLAW_TEST_ENGINE = 'chromium';
          break;
        }
      }
    }
    for (const name of ['test_first_contact.py', 'test_chat_context.py', 'test_identity_relax.py', 'test_browser_identity.py', 'test_native_zoom.py']) {
      await test(`Python 离线 ${name}`, () => {
        const result = spawnSync(python, ['-I', '-m', 'unittest', 'discover', '-s', join(root, 'camoufox/tests'), '-p', name, '-v'], {
          cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 120_000,
        });
        const output = `${result.stdout || ''}${result.stderr || ''}`;
        if (result.status !== 0) process.stderr.write(output);
        else if (/\bskipped=/.test(output)) console.log(`${name}: 存在跳过项\n${output.trim()}`);
        else console.log(`${name}: ${/Ran \d+ tests?/.exec(output)?.[0] || '已执行'}，通过`);
        assert.equal(result.status, 0, `${name} exit=${result.status}${result.signal ? `/${result.signal}` : ''}`);
        assert.ok(!/\bskipped=/.test(output), `${name} 有未执行用例，显式 Python 专项不能视为验证通过`);
      });
    }
  }
}
console.log(`[first-contact] 通过 ${passed} 项，失败 ${failures.length} 项`);
for (const failure of failures) console.error(failure);
process.exitCode = failures.length ? 1 : 0;
