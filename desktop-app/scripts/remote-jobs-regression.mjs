// remote-jobs-regression.mjs —— 远程岗位采集支持回归
//
// 为什么需要它（2026-12-08 平台实测）：
//   BOSS/猎聘/智联三平台都**没有「远程」筛选维度**（BOSS 全量城市表 407 城 + 373 区级零远程节点），
//   远程只能靠「关键词前缀召回 + 入库语义判定」。远程岗的 location 是公司注册地，
//   不豁免就全被城市硬约束误杀；而「远程面试」（面试线上、实际坐班）会被「远程」关键词误召回。
//
//   本回归守住两组不变量：
//   ① 默认关闭：目标城市不含「远程」时，队列/归一化/硬约束输出与**改码前基线逐项相等**
//      （基线夹具 scripts/fixtures/remote-jobs-baseline.json 采自 commit 1a092b8 的真实模块输出）
//   ② 远程开启：队列形态 / 语义闸正反例 / 硬约束豁免 / 无关键字边界 符合修复 spec A2–A7
//
// 用法：node scripts/remote-jobs-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build, transform } from 'esbuild';
import vm from 'node:vm';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-remote-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  const outfile = join(temporary, 'remote.cjs');
  await build({
    stdin: {
      contents: "export * from './src/lib/bossclaw/remoteJobs'; export * from './src/lib/bossclaw/searchUrl'; export * from './src/lib/bossclaw/platformUrls'; export * from './src/lib/bossclaw/jobMatch'; export * from './src/lib/bossclaw/targetLocations'; export * from './src/lib/bossclaw/tasksListFilter';",
      loader: 'ts', resolveDir: root,
    },
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
  });
  const m = require(outfile);

  // ===== 固定夹具（与基线采集脚本逐字一致）=====
  const plan = {
    version: 1, confirmed: true, updatedAt: 0, appliedAt: 0, profileSignature: '',
    items: [
      { id: 'd1', source: 'profile', custom: false, sourceName: '后端', name: '后端开发工程师', enabled: true, priority: 1, score: 80, reason: '', matchedSkills: [], gaps: [], keywords: ['后端开发工程师', 'Java开发'], updatedAt: 0 },
      { id: 'd2', source: 'profile', custom: false, sourceName: '运维', name: '运维工程师', enabled: true, priority: 2, score: 75, reason: '', matchedSkills: [], gaps: [], keywords: ['运维工程师'], updatedAt: 0 },
    ],
  };
  const cfgBase = { targetLocations: ['襄阳', '武汉'], employmentTypes: ['全职'], experiences: [], degrees: [], companyScale: '不限', salary: '不限' };
  const cfgNoLoc = { ...cfgBase, targetLocations: [] };
  const cfgNoKw = { ...cfgBase, collectWithoutKeyword: true };
  const mk = (over) => ({ title: 'Java开发', company: 'X', location: '', salary: '15-20K', description: '', ...over });
  const profile = (locations) => ({ facts: { skills: [] }, primaryDirections: [], secondaryDirections: [], searchKeywords: [], hardConstraints: { locations, employmentTypes: ['全职'] }, excludeDirections: [], summary: '' });

  // ===== A1 默认关闭不变量：与改码前基线逐项相等 =====
  const baselinePath = join(root, 'scripts', 'fixtures', 'remote-jobs-baseline.json');
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const cur = {
    boss: m.buildSearchQueue(plan, cfgBase),
    bossNoLoc: m.buildSearchQueue(plan, cfgNoLoc),
    bossNoKw: m.buildSearchQueue(plan, cfgNoKw),
    liepin: m.buildPlatformSearchQueue('liepin', plan, cfgBase),
    zhaopin: m.buildPlatformSearchQueue('zhaopin', plan, cfgBase),
    job51: m.buildPlatformSearchQueue('job51', plan, cfgBase),
    normalize: {
      a: m.normalizeTargetLocations('襄阳,武汉'),
      b: m.normalizeTargetLocations(['武汉', '襄阳', '武汉']),
      c: m.normalizeTargetLocations('不限,全国,杭州'),
      d: m.normalizeTargetLocations(''),
    },
    hard: {
      inCity: m.collectHardBlocks(mk({ location: '襄阳·襄城区' }), profile(['襄阳']), {}),
      outCity: m.collectHardBlocks(mk({ location: '宁波·鄞州区' }), profile(['襄阳']), {}),
      undecidable: m.collectHardBlocks(mk({ location: '全国' }), profile(['襄阳']), {}),
      empty: m.collectHardBlocks(mk({ location: '' }), profile(['襄阳']), {}),
    },
  };
  for (const key of Object.keys(baseline)) {
    ok(`A1 默认关闭不变量：${key} 与改码前基线逐项相等`, JSON.stringify(cur[key]) === JSON.stringify(baseline[key]));
  }

  // ===== A2 远程开启：队列形态 =====
  const cfgRemote = { ...cfgBase, targetLocations: ['远程'] };
  const cfgMixed = { ...cfgBase, targetLocations: ['襄阳', '远程'] };
  const bossR = m.buildSearchQueue(plan, cfgRemote);
  ok('A2 BOSS 远程队列项 location=远程', bossR.length > 0 && bossR.every((q) => q.location === '远程'), JSON.stringify(bossR.map((q) => q.location)));
  ok('A2 BOSS 远程 URL 关键词带远程前缀且城市=全国码', bossR.every((q) => /query=[^&]*%E8%BF%9C%E7%A8%8B/.test(q.url) && /city=100010000/.test(q.url)), bossR[0] && bossR[0].url);
  ok('A2 BOSS 远程队列项 keyword 保留原关键词（任务卡/断点键稳定）', bossR.every((q) => !/远程/.test(q.keyword)));
  const bossM = m.buildSearchQueue(plan, cfgMixed);
  const locsM = [...new Set(bossM.map((q) => q.location))];
  ok('A2 BOSS 叠加模式：襄阳 + 远程 两种取值并存', locsM.includes('襄阳') && locsM.includes('远程'), JSON.stringify(locsM));
  const xyItems = bossM.filter((q) => q.location === '襄阳');
  ok('A2 BOSS 叠加模式：襄阳项不带远程前缀', xyItems.length > 0 && xyItems.every((q) => !/query=[^&]*%E8%BF%9C%E7%A8%8B/.test(q.url)));
  for (const pf of ['liepin', 'zhaopin', 'job51']) {
    const q = m.buildPlatformSearchQueue(pf, plan, cfgRemote);
    ok(`A2 ${pf} 远程队列项 location=远程且关键词带前缀`, q.length > 0 && q.every((x) => x.location === '远程' && decodeURIComponent(x.url).includes('远程')), q[0] && q[0].url);
    ok(`A2 ${pf} 远程 URL 不含具体城市参数（全国/无城市段）`, q.every((x) => !/[?&]jobArea=\d/.test(x.url) && !/jl\d+/.test(x.url)));
  }

  // 实际工作台采集函数应把远程查询传给桥，不只把前缀写在未使用的 URL 里。
  const workbench = readFileSync(join(root, 'src/pages/Workbench.tsx'), 'utf8');
  const collectStart = workbench.indexOf('  const runCamoufoxCollect = async');
  const collectEnd = workbench.indexOf('\n  const camoufoxJobToMeta', collectStart);
  const collectCode = await transform(workbench.slice(collectStart, collectEnd) + '\nglobalThis.run = runCamoufoxCollect;', { loader: 'ts' });
  for (const [location, keyword, expected] of [
    ['远程', 'Java 开发', '远程Java 开发'], ['远程', '远程开发', '远程开发'], ['武汉', 'Java 开发', 'Java 开发'],
  ]) {
    const calls = [];
    const config = { camoufox: { enabled: true, pages: 1, os: 'windows' }, platforms: {} };
    const context = vm.createContext({
      config, profile: {}, directionPlan: { confirmed: true }, cfxActiveRef: { current: false },
      ingestedSeenRef: { current: new Set() }, useSettingsStore: { getState: () => ({ config }) },
      isLockedOut: () => false, message: { warning() {} },
      camoufoxStatus: async () => ({ ready: true, engine: { loggedIn: true } }), loadBossCityCodes: async () => {},
      filterQueueByRunIds: (_platform, queue) => queue,
      buildSearchQueue: () => [{ keyword, location, employmentType: '全职' }],
      setCfxCollecting() {}, addLog() {}, resolveCityCode: () => location === '武汉' ? '101200100' : '',
      bossCriteriaFromQueueItem: () => ({}), describePlatformCriteria: () => '', platformLabel: value => value,
      collectRunId: () => 'offline', markCollectRun() {},
      camoufoxSearch: async (...args) => { calls.push(args); return { ok: true, jobs: [] }; },
      collectFaultScope: () => 'platform', isCamoufoxStopCode: () => false, isCamoufoxEnvCode: () => false,
      keywordLabel: value => value, sleep: async () => {}, settleCollectRuns() {}, recomputeStats() {},
      useAppStore: { getState: () => ({ autoAssist: false }) },
      isRemoteLocation: m.isRemoteLocation, remoteSearchKeyword: m.remoteSearchKeyword,
    });
    vm.runInContext(collectCode.code, context);
    await context.run('boss');
    ok(`A2 实际 Camoufox 请求关键词 ${location}/${keyword}`, calls.length === 1 && calls[0][0] === expected, JSON.stringify(calls));
    ok(`A2 实际 Camoufox 请求城市 ${location}`, calls[0]?.[1] === (location === '武汉' ? '101200100' : '100010000'));
  }

  // ===== R 组：定向重采被入口检查拒绝时必须收口卡片（2026-12-18 现场缺陷回归）=====
  // 现场：风控冷却期内点任务卡「重新采集」→ 卡片被置「已加入采集队列」→ 工作台在冷却检查处
  // 只弹 toast 就返回 → 卡片永远停在排队态、按钮被禁用（「该任务正在执行中」），日志不留痕迹。
  const refuseRun = async (over, platform, runIds) => {
    const settled = [], warned = [], logged = [], searched = [];
    const config = { camoufox: { enabled: true, pages: 1, os: 'windows' }, platforms: {} };
    const context = vm.createContext({
      config, profile: {}, directionPlan: { confirmed: true }, cfxActiveRef: { current: false },
      ingestedSeenRef: { current: new Set() }, useSettingsStore: { getState: () => ({ config }) },
      isLockedOut: () => false, cooldownRemaining: () => 9 * 60000, message: { warning: (t) => warned.push(t) },
      camoufoxStatus: async () => ({ ready: true, engine: { loggedIn: true } }), loadBossCityCodes: async () => {},
      filterQueueByRunIds: (_platform, queue) => queue,
      buildSearchQueue: () => [{ keyword: 'Java', location: '武汉', employmentType: '全职' }],
      setCfxCollecting() {}, addLog: (level, msg) => logged.push(`${level}:${msg}`), resolveCityCode: () => '101200100',
      bossCriteriaFromQueueItem: () => ({}), describePlatformCriteria: () => '', platformLabel: (value) => value,
      collectRunId: () => 'offline', markCollectRun() {},
      camoufoxSearch: async (...args) => { searched.push(args); return { ok: true, jobs: [] }; },
      collectFaultScope: () => 'platform', isCamoufoxStopCode: () => false, isCamoufoxEnvCode: () => false,
      keywordLabel: (value) => value, sleep: async () => {},
      settleCollectRuns: (ids, label) => settled.push({ ids, label }), recomputeStats() {},
      useAppStore: { getState: () => ({ autoAssist: false }) },
      isRemoteLocation: m.isRemoteLocation, remoteSearchKeyword: m.remoteSearchKeyword,
      ...over,
    });
    vm.runInContext(collectCode.code, context);
    return { outcome: await context.run(platform, runIds), settled, warned, logged, searched };
  };
  const CARD = ['cr_liepin_后端开发工程师_武汉_不限'];
  {
    const r = await refuseRun({ isLockedOut: () => true }, 'liepin', CARD);
    ok('R1 冷却期拒绝定向重采：返回 skip 且不发搜索', r.outcome === 'skip' && r.searched.length === 0);
    ok('R1 冷却期拒绝定向重采：卡片收口并写明原因',
      r.settled.length === 1 && r.settled[0].ids === CARD && /^未执行：账号处于冷却期（剩余约 9 分钟）/.test(r.settled[0].label),
      JSON.stringify(r.settled));
    ok('R1 冷却期拒绝定向重采：日志留痕且带平台名',
      r.logged.some((line) => line.startsWith('warn:') && /冷却期（剩余约 9 分钟）/.test(line) && /（liepin）$/.test(line)),
      JSON.stringify(r.logged));
    ok('R1 冷却期拒绝定向重采：仍然弹出提示', r.warned.length === 1 && /冷却期/.test(r.warned[0]));
  }
  {
    const r = await refuseRun({ camoufoxStatus: async () => ({ ready: false, message: '内核缺失' }) }, 'liepin', CARD);
    ok('R2 引擎未就绪拒绝定向重采：卡片收口', r.outcome === 'skip' && r.settled.length === 1
      && /^未执行：Camoufox 引擎未就绪：内核缺失/.test(r.settled[0].label) && r.searched.length === 0, JSON.stringify(r.settled));
  }
  {
    const r = await refuseRun({ camoufoxStatus: async () => ({ ready: true, engine: { loggedIn: false } }) }, 'zhaopin', CARD);
    ok('R3 未登录拒绝定向重采：卡片收口并写明平台', r.outcome === 'skip' && r.settled.length === 1
      && /未登录 Camoufox/.test(r.settled[0].label) && r.logged.some((line) => /（zhaopin）$/.test(line)), JSON.stringify(r.settled));
  }
  {
    const r = await refuseRun({ isLockedOut: () => true }, 'liepin', undefined);
    ok('R4 非定向采集（无卡片）被拒：只提示与留痕，不碰任务卡', r.outcome === 'skip' && r.settled.length === 0 && r.warned.length === 1);
  }

  // ===== A3/A4 语义闸 =====
  const yes = [
    ['Java（远程办公）', ''],
    ['高级Java工程师（远程）', ''],
    ['java大数据开发（居家办公）', ''],
    ['Java开发工程师', '工作方式：可远程，每周到岗一天'], // JD 才写远程
    ['社群运营专员+全国远程+五险一金', ''],
    ['java 架构师/专家 远程', ''],
  ];
  for (const [t, d] of yes) ok(`A3 语义闸正例放行：${t.slice(0, 16)}`, m.isRemoteWork(t, '', d) === true);
  const no = [
    ['Java开发-远程面试', ''],
    ['Java开发（远程面试+面试简单）', ''],
    ['java开发工程师（远程面试）', ''],
    ['Java开发', '视频面试，线下面试也可'], // 仅面试语境
    ['Java开发工程师', ''], // 无任何远程信号
  ];
  for (const [t, d] of no) ok(`A4 语义闸反例判非远程：${t.slice(0, 18)}`, m.isRemoteWork(t, '', d) === false);
  ok('A3 办公信号 + 面试信号并存 → 仍判远程', m.isRemoteWork('Java（远程办公），远程面试', '', '') === true);
  ok('A4 「远程面试」被「远程」关键词误召回的形态 → 判非远程', m.isRemoteWork('远程Java开发-远程面试', '', '') === false);

  // ===== A5 硬约束豁免 =====
  const pR = profile(['远程']);
  const pM = profile(['襄阳', '远程']);
  ok('A5 目标=[远程]：远程办公岗注册地宁波 → 不拦', m.collectHardBlocks(mk({ title: 'Java（远程办公）', location: '宁波·鄞州区' }), pR, {}).length === 0);
  ok('A5 目标=[襄阳,远程]：远程办公岗注册地深圳 → 不拦', m.collectHardBlocks(mk({ title: 'Java（远程办公）', location: '深圳·南山区' }), pM, {}).length === 0);
  ok('A5 目标=[襄阳,远程]：非远程外地坐班岗 → 仍拦', m.collectHardBlocks(mk({ location: '宁波·鄞州区' }), pM, {}).some((b) => /不在目标城市/.test(b)));
  ok('A5 目标=[襄阳,远程]：「远程面试」陷阱岗 → 仍被城市约束拦（非远程办公）', m.collectHardBlocks(mk({ title: 'Java开发-远程面试', location: '上海·浦东新区' }), pM, {}).some((b) => /不在目标城市/.test(b)));
  ok('A5 目标=[襄阳,远程]：拦截文案不含「远程」这个伪城市', !/（[^）]*远程[^）]*）/.test((m.collectHardBlocks(mk({ location: '宁波·鄞州区' }), pM, {}).find((b) => /不在目标城市/.test(b)) || '')));
  ok('A5 目标=[襄阳]（无远程）：远程办公岗注册地宁波 → 照拦（默认关闭不变量）', m.collectHardBlocks(mk({ title: 'Java（远程办公）', location: '宁波·鄞州区' }), profile(['襄阳']), {}).some((b) => /不在目标城市/.test(b)));
  const lm = m.computeLocalMatch(mk({ title: 'Java（远程办公）', location: '宁波·鄞州区' }), pR, {});
  ok('A5 地点维度：目标=[远程] 远程办公岗 → 100 分 + 证据「远程办公岗」', lm.dimensions.location === 100 && lm.evidence.some((e) => /远程办公岗/.test(e)), JSON.stringify({ loc: lm.dimensions.location, ev: lm.evidence }));

  // ===== A6 无关键字模式 =====
  const noKwR = m.buildSearchQueue(plan, cfgNoKw);
  ok('A6 无关键字模式：不含远程时输出与基线相等（已由 A1 bossNoKw 覆盖）', JSON.stringify(noKwR) === JSON.stringify(baseline.bossNoKw));
  const noKwMixed = m.buildSearchQueue(plan, { ...cfgNoKw, targetLocations: ['襄阳', '远程', '武汉'] });
  ok('A6 无关键字模式：远程取值被跳过，其余城市保留', noKwMixed.length === 2 && noKwMixed.every((q) => q.location !== '远程') && new Set(noKwMixed.map((q) => q.location)).size === 2, JSON.stringify(noKwMixed.map((q) => q.location)));
  const noKwOnlyR = m.buildSearchQueue(plan, { ...cfgNoKw, targetLocations: ['远程'] });
  ok('A6 无关键字模式：只有远程 → 队列为空（不退化成全国推荐）', noKwOnlyR.length === 0, JSON.stringify(noKwOnlyR));

  // ===== A7 归一化 =====
  ok('A7 「远程办公/远程岗」归一为「远程」并去重', JSON.stringify(m.normalizeTargetLocations('襄阳,远程办公,远程岗,远程')) === JSON.stringify(['襄阳', '远程']));
  ok('A7 isRemoteLocation 容忍写法', m.isRemoteLocation('远程') && m.isRemoteLocation('远程办公') && m.isRemoteLocation(' 远程岗 ') && !m.isRemoteLocation('襄阳') && !m.isRemoteLocation('全国'));
  ok('A7 remoteSearchKeyword 不重复加前缀', m.remoteSearchKeyword('远程java') === '远程java' && m.remoteSearchKeyword('java') === '远程java' && m.remoteSearchKeyword('居家办公') === '居家办公');

  // ===== A8 源码守卫（接线不被悄悄拆掉）=====
  const jobMatch = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'jobMatch.ts'), 'utf8');
  ok('A8 硬约束第 4 条接入远程豁免', /isRemoteWork\(job\.title, job\.cardText, job\.description\)/.test(jobMatch) && /isRemoteLocation\(city\)/.test(jobMatch));
  const su = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'searchUrl.ts'), 'utf8');
  ok('A8 BOSS 队列构建接入远程（关键词前缀 + 全国城市）', /remoteSearchKeyword\(keyword\)/.test(su) && /remote \? '全国' : location/.test(su));
  const pu = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'platformUrls.ts'), 'utf8');
  ok('A8 其余平台队列构建接入远程', /remoteSearchKeyword\(keyword\)/.test(pu) && /isRemoteLocation\(location\)/.test(pu));

  // ===== 已安装产物核对（存在时）：远程关键词前缀逻辑在产物里可寻 =====
  const installedAsar = process.env.BOSSCLAW_INSTALLED_ASAR
    || (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'BossClaw', 'resources', 'app.asar')
      : null);
  if (installedAsar && existsSync(installedAsar)) {
    try {
      const asar = require('@electron/asar');
      const entries = asar.listPackage(installedAsar).map(String);
      let hit = false;
      for (const e of entries.filter((x) => /\.js$/.test(x))) {
        try {
          const text = asar.extractFile(installedAsar, e.replace(/^[\\/]+/, '')).toString('utf8');
          // 数据锚点：证据文案「远程办公岗（注册地不影响）」为新代码独有
          if (text.includes('远程办公岗（注册地不影响）')) { hit = true; break; }
        } catch { /* skip */ }
      }
      ok('A8 本机已安装产物含远程支持', hit, `未命中说明新包未安装 —— ${installedAsar}`);
    } catch (e) {
      ok('A8 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }

  // ===== T 组：任务进度列表过滤（2026-12-17 现场缺陷回归）=====
  // 现场：已投递 Tab 选「远程」，列表仍显示 50 个武汉岗——状态 Tab 下 `return p.status===filter`
  // 提前短路，城市/重点关注整段失效（合并裁决把条件顺序放错）；且远程归档只喂标题+地点，
  // 「仅 JD 写支持远程」的岗混进注册地城市。判定抽为 tasksListFilter 纯函数后在此逐条断言。
  const item = (over = {}) => ({
    id: over.id || 't1', status: 'sent', createdAt: 1,
    job: { title: '高级后端开发', company: 'X', location: '武汉·洪山区', platform: 'boss', ...over.job },
    ...over,
  });
  // T1 状态 Tab 下城市过滤必须生效（现场缺陷本体：已投递 + 远程 → 武汉岗不可见）
  ok('T1 已投递 Tab + 城市=远程 → 武汉岗不可见', m.passesTasksFilter(item(), { filter: 'sent', showIgnored: false, cityFilter: '远程' }) === false);
  ok('T1 已投递 Tab + 城市=远程 → 远程岗可见', m.passesTasksFilter(item({ job: { location: '远程' } }), { filter: 'sent', showIgnored: false, cityFilter: '远程' }) === true);
  ok('T1 状态 Tab 不匹配的岗位不可见', m.passesTasksFilter(item({ status: 'pending' }), { filter: 'sent', showIgnored: false }) === false);
  // T2 状态 Tab 下只看重点关注同样生效（同一短路波及）
  ok('T2 已投递 Tab + 只看重点关注 → 未星标不可见', m.passesTasksFilter(item(), { filter: 'sent', showIgnored: false, onlyStarred: true }) === false);
  ok('T2 已投递 Tab + 只看重点关注 → 星标可见', m.passesTasksFilter(item({ starred: true }), { filter: 'sent', showIgnored: false, onlyStarred: true }) === true);
  // T3 「全部」Tab 语义不回归：sent 隐藏、忽略态默认隐藏、showIgnored 放行
  ok('T3 全部 Tab 隐藏 sent', m.passesTasksFilter(item(), { filter: 'all', showIgnored: false }) === false);
  ok('T3 全部 Tab 默认隐藏 ignored', m.passesTasksFilter(item({ status: 'ignored' }), { filter: 'all', showIgnored: false }) === false);
  ok('T3 全部 Tab showIgnored 放行 ignored', m.passesTasksFilter(item({ status: 'ignored' }), { filter: 'all', showIgnored: true }) === true);
  ok('T3 关注暂存任何 Tab 不可见', m.passesTasksFilter(item({ status: 'watchlisted' }), { filter: 'all', showIgnored: true }) === false);
  // T4 远程归档喂全语料（缺陷②）：仅 JD 写「支持远程」的注册地岗也要归「远程」
  ok('T4 仅 JD 写支持远程 → 归远程档', m.cityOfJob({ title: 'Java开发', location: '宁波', description: '本岗位支持远程办公，分布式协作' }) === '远程');
  ok('T4 仅卡片文本写居家办公 → 归远程档', m.cityOfJob({ title: 'Java开发', location: '深圳', cardText: '居家办公 五险' }) === '远程');
  ok('T4 标题含远程岗 → 归远程档', m.cityOfJob({ title: '远程Java工程师', location: '乌鲁木齐' }) === '远程');
  ok('T4 无远程信号的注册地岗 → 归注册城市', m.cityOfJob({ title: 'Java开发', location: '武汉·洪山区' }) === '武汉');
  ok('T4 远程面试（非办公）→ 不归远程档', m.cityOfJob({ title: 'Java开发', location: '武汉', description: '流程：远程面试，到岗坐班' }) === '武汉');
  ok('T4 地点为规范「远程」→ 归远程档', m.cityOfJob({ location: '远程' }) === '远程');
  ok('T4 空地点 → 未标注', m.cityOfJob({}) === '未标注');
  // T5 城市=武汉 时远程岗被排除（用户诉求的反向：远程不再混进城市档）
  ok('T5 城市=武汉 → 远程岗不可见', m.passesTasksFilter(item({ job: { location: '远程' } }), { filter: 'sent', showIgnored: false, cityFilter: '武汉' }) === false);
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[远程岗位回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
