// queue-mgmt-regression.mjs —— 队列管理与投递路由回归（2026-12-08 四件套）
//
// 为什么需要它（用户 2026-12-08 实测四问题）：
//   A. 自动沟通「待沟通岗位队列」删不了岗位——删除按钮只渲染 sent/failed 两态，
//      且确认用 Popconfirm（「减少动画」下 rc-trigger 弹层屏外，第 5 例同根因）；
//   B. 切换隐身引擎后投递仍走 webview——采集判据 camoufox.enabled（engineMode 联动翻转），
//      投递判据却还要 camoufox.prefer（独立小开关不随 engineMode 翻转），非 BOSS 平台
//      更是无条件走 webview DOM；
//   C. 任务进度「执行任务列表」没有批量删除 / 全选；
//   D. 隐身采集的 BOSS 岗位 description 恒空——joblist.json jobList 节点实测 47 键无
//      jobDesc/postDescription（format_jobs 映射死字段），AI 分析只能按职位名判断。
//
// 本回归守住五组不变量：
//   A1–A5  待沟通队列删除出口（全状态可删 / 在途双守卫 / Modal.confirm / 计数同步）
//   B1–B5  投递路由判据真值表（engineRouting 唯一权威）与三处接线、外部网申跳过
//   C1–C3  执行任务列表勾选 / 全选 / 批删（执行中不可选、删除复检）
//   D1–D5  BOSS JD 补齐（card.json securityId 通道 + 三档护栏 + hrActive 透传）
//   E      已安装产物锚点（存在时）
//
// 用法：node scripts/queue-mgmt-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-qmgmt-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

// 剥离行注释与块注释（含 JSX 内注释）——注释里解释「为什么不用 Popconfirm」的说明文字
// 本身会含关键词，守卫查的是代码不是文档（2026-12-06 教训）。
function codeOnly(src) {
  return String(src)
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

try {
  // ===== B1 路由判据真值表（engineRouting 唯一权威，bundle 后跑真函数）=====
  const outfile = join(temporary, 'routing.cjs');
  await build({
    stdin: {
      contents: "export { shouldPreferStealthChannel } from './src/lib/bossclaw/engineRouting';",
      loader: 'ts', resolveDir: root,
    },
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
  });
  const { shouldPreferStealthChannel } = require(outfile);
  const TRUTH = [
    [{ camoufox: { enabled: true, prefer: true }, engineMode: 'webview' }, true, 'prefer 遗留开关（旧行为不变）'],
    [{ camoufox: { enabled: true, prefer: false }, engineMode: 'camoufox' }, true, 'engineMode=camoufox 显式切引擎'],
    [{ camoufox: { enabled: true, prefer: false }, engineMode: 'webview' }, false, '默认不变量：两开关全关走 webview'],
    [{ camoufox: { enabled: false, prefer: true }, engineMode: 'camoufox' }, false, '引擎未启用不路由隐身'],
    [{ camoufox: { enabled: false, prefer: false }, engineMode: 'webview' }, false, '全关'],
    [{ camoufox: { enabled: true, prefer: true }, engineMode: 'camoufox' }, true, '双开'],
    [{ camoufox: { enabled: true, prefer: false }, engineMode: 'cloak' }, false, 'cloak 不算隐身投递（Settings 已声明不支持）'],
    [{ camoufox: { enabled: true, prefer: true }, engineMode: 'cloak' }, true, 'prefer 遗留通道在 cloak 模式也保留（与旧判据逐字一致）'],
    [{ camoufox: { enabled: false, prefer: false }, engineMode: undefined }, false, 'engineMode 缺失'],
  ];
  for (const [cfg, want, label] of TRUTH) {
    ok(`B1 真值表：${label} → ${want}`, shouldPreferStealthChannel(cfg) === want,
      `got ${shouldPreferStealthChannel(cfg)}`);
  }
  ok('B1 入参空安全（null/undefined → false）', shouldPreferStealthChannel(null) === false && shouldPreferStealthChannel(undefined) === false);

  // ===== B2–B5 投递通道接线（源码守卫，注释剥离后判）=====
  const wb = codeOnly(readFileSync(join(root, 'src', 'pages', 'Workbench.tsx'), 'utf8'));
  ok('B2 runNext 分派用 shouldPreferStealthChannel（不再手写 enabled&&prefer）', /const stealth = shouldPreferStealthChannel\(sendCfg\)/.test(wb) && !/if \(cfx0\.enabled && cfx0\.prefer\) \{ await deliverCamoufox/.test(wb));
  ok('B2 非 BOSS 平台在隐身模式下走 deliverCamoufox（先于 deliverNonBoss）', /if \(pf !== 'boss'\) \{\s*if \(stealth\) \{ await deliverCamoufox\(candidate\); return; \}\s*await deliverNonBoss\(candidate, url\); return;/.test(wb.replace(/\n/g, '\n')));
  ok('B2 BOSS 平台隐身分支仍接 deliverCamoufox', /if \(stealth\) \{ await deliverCamoufox\(candidate\); return; \}\s*await deliverBossDom\(candidate, url\);/.test(wb));
  ok('B3 deliverCamoufox 内部守卫与分派同判据（防「分派进守卫退」静默挂起）', /if \(!shouldPreferStealthChannel\(cfgC\)\) return;/.test(wb));
  ok('B3 deliverCamoufox 按 platform 取登录态（camoufoxStatus(pf)）', /const st = await camoufoxStatus\(pf\);/.test(wb));
  const camoufox = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'camoufox.ts'), 'utf8');
  ok('B4 camoufoxSend 载荷带 platform 与非 BOSS job 字段', /export function camoufoxSend\([\s\S]{0,200}platform: string = 'boss'[\s\S]{0,600}jobTitle: job\.title \|\| ''/.test(camoufox));
  ok('B4 Workbench 投递调用传 platform 与 job 字段', /camoufoxSend\(jobId, greeting, cfx0\.os, pf, \{/.test(wb));
  ok('B5 外部网申（external/code 600）→ skipped 而非 failed+暂停', /result\.external === true \|\| code === 600[\s\S]{0,300}status: 'skipped'/.test(wb));

  // ===== A1–A5 待沟通队列删除出口 =====
  const ac = codeOnly(readFileSync(join(root, 'src', 'pages', 'AutoChat.tsx'), 'utf8'));
  ok('A1/A4 Popconfirm 全部移除（连 import；确认走居中 Modal.confirm）', !ac.includes('Popconfirm') && /const onDeleteQueueItem = useCallback\([\s\S]{0,800}Modal\.confirm\(/.test(ac));
  ok('A1 删除按钮对队列内全部岗位渲染（不再限 sent/failed）', !/\(p\.status === 'sent' \|\| p\.status === 'failed'\) && \([\s\S]{0,200}删除/.test(ac) && /onClick=\{\(\) => onDeleteQueueItem\(p\)\}/.test(ac));
  ok('A2 在途守卫 1：正在沟通（activeChatId）拒删并提示', /if \(p\.id === activeChatId\) \{[\s\S]{0,120}message\.warning\('该岗位正在沟通中，请先停止批量沟通后再删除'\);/.test(ac));
  ok('A3 在途守卫 2：投递锁占用（isDeliveryClaimed）拒删并提示', /isDeliveryClaimed\(p\.id, String\(p\.job\?\.platform \|\| 'boss'\)\)/.test(ac) && /message\.warning\('该岗位正在投递中，请先暂停投递引擎后再删除'\);/.test(ac));
  ok('A5 删除落地 removePending + addLog + recomputeStats', /const onDeleteQueueItem[\s\S]{0,1600}removePending\(p\.id\)[\s\S]{0,400}recomputeStats\(\)/.test(ac));

  // ===== C1–C3 执行任务列表批量删除 =====
  const tk = codeOnly(readFileSync(join(root, 'src', 'pages', 'Tasks.tsx'), 'utf8'));
  ok('C1 行勾选存在且执行中/排队中不可选', /checkedRuns\.has\(t\.id\)[\s\S]{0,200}disabled=\{isTaskBusy\(t\)\}/.test(tk));
  ok('C1 全选开关（可选行全勾）', /const onToggleAllRuns = \(\) => \{[\s\S]{0,400}selectableRuns\.every\(\(t\) => prev\.has\(t\.id\)\)/.test(tk));
  ok('C1 全选排除执行中任务（selectableRuns = 非 busy）', /taskRuns\.filter\(\(t\) => !isTaskBusy\(t\)\)/.test(tk));
  ok('C2 批删走 Modal.confirm 且 onOk 复检执行态（store 现值）', /const onDeleteCheckedRuns[\s\S]{0,900}Modal\.confirm\([\s\S]{0,700}useDataStore\.getState\(\)\.taskRuns[\s\S]{0,300}isTaskBusy\(cur\)/.test(tk));
  ok('C2 批删落地 removeTaskRun 并清空勾选', /del\.forEach\(\(t\) => removeTaskRun\(t\.id\)\);[\s\S]{0,300}setCheckedRuns\(new Set\(\)\)/.test(tk));
  ok('C3 无勾选时批删按钮禁用', /disabled=\{!checkedRuns\.size\}/.test(tk));
  ok('C 单行删除守卫未被批删改动（running 复检仍在）', /const onDeleteTask[\s\S]{0,900}cur\.status === 'running'/.test(tk));

  // ===== D1–D5 BOSS 隐身采集 JD 补齐（Python 侧）=====
  const py = readFileSync(join(root, 'camoufox', 'camoufox_server.py'), 'utf8');
  ok('D1 fill_boss_jd 走 card.json securityId 通道取 postDescription', /def fill_boss_jd\(page, raw_jobs\)/.test(py) && /job\/card\.json\?securityId=\{quote\(sec, safe=''\)\}/.test(py) && /card\.get\('postDescription'\)/.test(py));
  ok('D1 search_jobs 在页面会话内调用（with 块内、成功码才补）', /if last_code in \(0, None\) and all_jobs:\s*\n\s*fill_boss_jd\(page, all_jobs\)/.test(py));
  ok('D2 三档护栏：总量上限 / 连续失败熔断 / 间隔节流 / 9000 截断', /JD_FILL_MAX_PER_RUN = 300/.test(py) && /JD_FILL_FAIL_STREAK = 4/.test(py) && /JD_FILL_DESCRIPTION_MAX = 9000/.test(py) && /human_sleep\(JD_FILL_GAP_SECONDS/.test(py));
  ok('D3 失败静默不阻断（异常只计数不抛出）', /def fill_boss_jd[\s\S]*?except Exception:\s*\n\s*streak \+= 1/.test(py));
  ok('D4 已有 jobDesc / 无 securityId 跳过', /if not sec or str\(j\.get\('jobDesc'\) or ''\)\.strip\(\):\s*\n\s*continue/.test(py));
  ok('D5 hrActive 回填并进 format_jobs 输出', /j\['hrActive'\] = str\(card\.get\('activeTimeDesc'\) or ''\)\.strip\(\)/.test(py) && /"hrActive": j\.get\('hrActive', ''\)/.test(py));
  ok('D5 hrActive 透传到渲染层（CamoufoxJob 类型 + camoufoxJobToMeta）', /hrActive\?: string/.test(camoufox) && /hrActive: j\.hrActive \|\| ''/.test(wb));

  // ===== D6 Python 纯逻辑单测（本机有引擎 venv 时执行；无则记跳过不失败）=====
  const engineState = join(homedir(), '.bossclaw', 'engine-state.json');
  let pyNote = '本机无 camoufox venv（engine-state.json 缺失），跳过 Python 单测';
  if (existsSync(engineState)) {
    try {
      const pyExe = JSON.parse(readFileSync(engineState, 'utf8')).python;
      if (pyExe && existsSync(pyExe)) {
        const r = spawnSync(pyExe, [join(root, 'camoufox', 'tests', 'test_boss_jd_fill.py')], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
        ok('D6 Python 单测（fill_boss_jd 7 例）', r.status === 0, String(r.stderr || r.stdout || '').split('\n').slice(-4).join(' '));
        pyNote = null;
      }
    } catch (e) { pyNote = 'engine-state.json 解析失败：' + String((e && e.message) || e); }
  }
  if (pyNote) console.log('  ⚠ ' + pyNote);

  // ===== E 已安装产物核对（存在时）：A2 在途守卫文案为新代码独有锚点 =====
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
          if (text.includes('该岗位正在沟通中，请先停止批量沟通后再删除')) { hit = true; break; }
        } catch { /* skip */ }
      }
      ok('E 本机已安装产物含待沟通队列删除守卫', hit, `未命中说明新包未安装 —— ${installedAsar}`);
    } catch (e) {
      ok('E 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[队列管理与投递路由回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
