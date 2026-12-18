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
      contents: "export { shouldPreferStealthChannel } from './src/lib/bossclaw/engineRouting'; export { resolveFirstContactResult } from './src/lib/bossclaw/firstContactResult';",
      loader: 'ts', resolveDir: root,
    },
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
  });
  const { shouldPreferStealthChannel, resolveFirstContactResult } = require(outfile);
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
  ok('B5 外部网申被识别为 external（工作台落账行为见 first-contact-regression）', resolveFirstContactResult({ ok: false, external: true, code: 600 }, 'boss').kind === 'external');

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
  ok('D1 fill_boss_jd 走 card.json 通道取 postDescription（securityId→encryptJobId 双候选）', /def fill_boss_jd\(page, raw_jobs\)/.test(py) && /def _boss_card_queries\(j: dict\) -> list/.test(py) && /card\.json\?\{qs\}/.test(py) && /card\.get\('postDescription'\)/.test(py));
  ok('D1 search_jobs 在页面会话内调用（with 块内、成功码才补）', /if last_code in \(0, None\) and all_jobs:\s*\n\s*fill_boss_jd\(page, all_jobs\)/.test(py));
  ok('D2 三档护栏：总量上限 / 连续失败熔断 / 间隔节流 / 9000 截断', /JD_FILL_MAX_PER_RUN = 300/.test(py) && /JD_FILL_FAIL_STREAK = 4/.test(py) && /JD_FILL_DESCRIPTION_MAX = 9000/.test(py) && /human_sleep\(JD_FILL_GAP_SECONDS/.test(py));
  ok('D3 失败静默不阻断（异常只计数不抛出）', /def fill_boss_jd[\s\S]*?except Exception:\s*\n\s*continue[\s\S]*?else:\s*\n\s*streak \+= 1/.test(py));
  ok('D4 已有 jobDesc / 无任何卡片标识跳过', /if str\(j\.get\('jobDesc'\) or ''\)\.strip\(\):\s*\n\s*continue[\s\S]*?queries = _boss_card_queries\(j\)\s*\n\s*if not queries:\s*\n\s*continue/.test(py));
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

  // ===== F 窗口后台化 / 身份诊断 / view 通道（2026-12-09）=====
  const pySrc = readFileSync(join(root, 'camoufox', 'camoufox_server.py'), 'utf8');
  const commonPy = readFileSync(join(root, 'camoufox', 'platforms', 'common.py'), 'utf8');
  ok('F1 open_browser 支持后台化（background 形参 + 启动即最小化）', /def open_browser\([^)]*background: bool \| None = None\)/.test(commonPy) && /minimize_platform_windows\(\)/.test(commonPy));
  ok('F1 最小化只匹配 camoufox 进程（不误伤用户 Firefox）', /'camoufox' in exe\.rsplit\('\/', 1\)\[-1\]/.test(commonPy.replace(/\\\\/g, '\\')));
  ok('F1 login 显式可见（background=False 豁免）', /def do_login[\s\S]{0,300}open_browser\([^)]*background=False\)/.test(pySrc));
  ok('F1 bring_to_front 仅可见模式执行（后台模式跳过）', /if not background_mode_default\(\):\s*\n\s*target_page\.bring_to_front\(\)/.test(pySrc));
  ok('F1 请求级开关：do_POST 应用 body.background', /if 'background' in body:/.test(pySrc) && /set_background_mode\(bool\(body\.get\('background'\)\)\)/.test(pySrc));
  const camoufoxTs = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'camoufox.ts'), 'utf8');
  ok('F1 渲染层 camoufoxCall 注入 backgroundMode（请求级下发）', /merged\.background = useSettingsStore\.getState\(\)\.config\.camoufox\?\.backgroundMode !== 'visible'/.test(camoufoxTs));
  ok('F1 设置默认后台（defaults）+ 类型', /backgroundMode\?: 'background' \| 'visible'/.test(readFileSync(join(root, 'src', 'lib', 'bossclaw', 'types.ts'), 'utf8')) && /backgroundMode: 'background',/.test(readFileSync(join(root, 'src', 'lib', 'bossclaw', 'defaults.ts'), 'utf8')));
  ok('F2 身份 500 带诊断（identityProbe）', /"identityProbe": probe/.test(pySrc));
  ok('F2 弹窗也不绕过空身份校验（行为见 Python identity/chat_context）', !/on_job_detail and not exp_name and not exp_company:/.test(pySrc));
  ok('F2 头部候选含 2026-12 新结构（真机取证：旧候选 0 命中致 500）', pySrc.includes('.top-info-content,[class*="top-info-content"],.user-info-wrap') && /companyNewStyle/.test(pySrc));
  ok('F5 系统消息过滤含竞争者 PK 通知（真机实证：三岗位打招呼被它劫持成分跟聊等待）', /你与该职位竞争者|竞争者PK|超过竞争者/.test(pySrc) && pySrc.includes('查看详细分析'));
  ok('F5 count 只认真实 HR 消息（只有系统通知的会话不算已建立，须发打招呼）', pySrc.includes('if (fromHr && !sys) {'));
  ok('F2 截断前缀匹配（≥2 字且 expected 开头）', /def _truncated_prefix/.test(pySrc) && /exp\.startswith\(prefix\)/.test(pySrc));
  const acStore = codeOnly(readFileSync(join(root, 'src', 'store', 'useAutoChatStore.ts'), 'utf8'));
  ok('F2 渲染层：身份 500 → continue（不再停整批），602 仍 stop', /result\.code === 500 && \/无法确认当前聊天目标身份\/\.test\(String\(result\.message/.test(acStore) && /身份证据不足已跳过/.test(acStore));
  // F3 行为验收移 scheduled-chat-regression V1/P1（会话式查看 + 连续打开）；此处只守路由接线
  ok('F3 桥 /view 走会话式 view_open（打开即返回，不再阻塞 230s 等关窗）', /parsed\.path == '\/view'/.test(pySrc) && /view_sessions\.view_open\(platform, os_name, url/.test(pySrc) && !/deadline = time\.time\(\) \+ 230/.test(pySrc));
  ok('F3 logout/clear 前释放查看会话（profile 占用与 Cookie 回写）', /view_sessions\.view_teardown\(platform\)/.test(pySrc));
  ok('F3 主进程 pathMap 含 view', /view: '\/view'/.test(readFileSync(join(root, 'electron', 'main.cjs'), 'utf8')));
  ok('F3 camoufoxView（background=false 恒可见）', /export function camoufoxView\(/.test(camoufoxTs) && /camoufoxCall\('view', \{ url, platform, os: os \|\| undefined, background: false \}\)/.test(camoufoxTs));
  ok('F3 AutoChat 打开岗位：viewChannelFor 分流（stealth 直连隐身查看）', /viewChannelFor\(cfg\) === 'stealth'/.test(codeOnly(readFileSync(join(root, 'src', 'pages', 'AutoChat.tsx'), 'utf8'))) && /camoufoxView\(url, String\(p\.job\?\.platform \|\| 'boss'\)/.test(readFileSync(join(root, 'src', 'pages', 'AutoChat.tsx'), 'utf8')));
  ok('F4 非 BOSS already 不计本次成功，不移交 opened 队列', resolveFirstContactResult({ ok: true, sent: true, method: 'liepin-already' }, 'liepin').kind === 'already_contacted');
  // ===== F6 批量沟通入口（2026-12-09 S13）：零已批准但有待确认时不再死禁用 =====
  const acFull = readFileSync(join(root, 'src', 'pages', 'AutoChat.tsx'), 'utf8');
  ok('F6 按钮判据：已批准与可批准待确认双空才禁用', acFull.includes('disabled={queueCount === 0 && approvableCount === 0}'));
  ok('F6 空队列+有待确认 → 确认框「批准全部并开始」（显式批准，不静默外发）', acFull.includes('批准全部并开始') && acFull.includes('待确认岗位均无求职招呼语'));
  ok('F6 批准走 approved 态（自动沟通引擎只消费 approved/opened，approved_queue 会掉队）', /status: 'approved' as const, approvedAt: Date\.now\(\)/.test(acFull));
  ok('F6 无招呼语拦截后仍 start()（批准生效即开跑，缺招呼语者留待确认）', acFull.includes('个岗位缺少招呼语，未入队（留在「待确认」）`);') && /未入队（留在「待确认」）`\);\s*\n\s*start\(\);/.test(acFull));

  // ===== H 自动跟聊开关（2026-12-10：用户定盘只自动初次沟通）=====
  const tkCode = codeOnly(readFileSync(join(root, 'src', 'pages', 'Tasks.tsx'), 'utf8'));
  const typesSrc = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'types.ts'), 'utf8');
  const defaultsSrc = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'defaults.ts'), 'utf8');
  const acStoreFull = readFileSync(join(root, 'src', 'store', 'useAutoChatStore.ts'), 'utf8');
  ok('H1 hrAutoReply 配置字段（types）+ 默认 true（defaults，保现状）', typesSrc.includes('hrAutoReply?: boolean') && defaultsSrc.includes('hrAutoReply: true'));
  // H2 行为验收移 scheduled-chat-regression E7/E8（转人工收口/发送边界）；此处只守接线
  ok('H2 chatJob 门控：BOSS 关闭态 needsReply 转人工、非 BOSS 招聘方已先发消息（hasHrMessage）一律转人工，不补发招呼语（行为见 scheduled-chat E7/E8、L1–L4）',
    /const handOverToHuman = result\.needsReply\s*&& \(platform === 'boss' \? useSettingsStore\.getState\(\)\.config\.hrAutoReply === false : result\.hasHrMessage === true\);/.test(acStoreFull)
      && acStoreFull.includes('HR 已回复：按设置不自动跟聊，请在会话中手动处理'));
  ok('H3 跟聊监听启动门控（关闭态拒绝；store 层覆盖 UI 外入口）',
    acFull.includes('要恢复请先打开右侧「HR 回复自动跟聊」开关')
      && /setWatch: \(on\) => \{[\s\S]{0,700}hrAutoReply === false/.test(acStoreFull));
  ok('H4 设置卡开关 UI 接线（AutoChat 页；关开关即停在跑监听）', acFull.includes('HR 回复自动跟聊') && /setConfig\(\{ hrAutoReply: v \}\)/.test(acFull) && /watchRunning\) setWatch\(false\)/.test(acFull));
  // ===== I 城市过滤 + 重点关注（2026-12-10 交付二；2026-12-17 判定抽到 tasksListFilter 纯函数，行为断言在 remote-jobs-regression T 组）=====
  const tlf = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'tasksListFilter.ts'), 'utf8');
  ok('I1 城市归档：远程语义复用 isRemoteWork（喂全语料）+ location 首段（同市不同区不分裂）',
    /isRemoteWork\(j\.title \|\| '', j\.cardText \|\| '', j\.description \|\| '', j\.location \|\| ''\)/.test(tlf) && tlf.includes("loc.split(/[·\\s]/)[0]"));
  ok('I2 starred 字段 + 星标切换按钮', typesSrc.includes('starred?: boolean') && /updatePending\(p\.id, \{ starred: !p\.starred \}\)/.test(tkCode));
  ok('I3 过滤叠加：城市 × 重点关注 × 状态经 passesTasksFilter（状态 Tab 不再短路）',
    /passesTasksFilter\(p, \{ filter, showIgnored, cityFilter, onlyStarred \}\)/.test(tkCode) && tlf.includes('if (opts.cityFilter && cityOfJob(p.job) !== opts.cityFilter) return false;') && tlf.includes('if (opts.onlyStarred && !p.starred) return false;') && tkCode.includes('只看重点关注') && tkCode.includes('按城市过滤'));
  // ===== J Tasks 查看详情跟随引擎（2026-12-10 reopen 重写；行为验收在 scheduled-chat-regression V1/V2）=====
  ok('J1 Tasks 查看详情走 openDetailByEngine（不再直连 external.open）', !/external\.open\(/.test(tkCode) && /onClick=\{\(\) => openDetailByEngine\(p\.job\)\}/.test(tkCode));
  ok('J2 openDetailByEngine 用 viewChannelFor 分流；stealth 失败只提示、不换引擎；webview/cloak 走跨页请求',
    /openDetailByEngine[\s\S]{0,500}viewChannelFor\(cfg\)[\s\S]{0,400}camoufoxView\(/.test(tkCode)
      && tkCode.includes('requestJobView')
      && !tkCode.includes('改用系统浏览器打开'));

  // ===== G 工作台「打开」入口跟随引擎（2026-12-09 引入；2026-12-10 reopen 改 viewChannelFor + 失败不换引擎）=====
  ok('G1 四处打开入口统一 openJobByEngine（源码无 openInNewTab(p.job.url / activeItem.job.url 直连）', !/openInNewTab\((p|activeItem)\.job\.url/.test(wb) && (wb.match(/openJobByEngine\(/g) || []).length >= 4);
  ok('G2 openJobByEngine 判据 viewChannelFor（查看语义独立）+ 走 camoufoxView', /const openJobByEngine = useCallback[\s\S]{0,700}viewChannelFor\(cfg\)[\s\S]{0,400}camoufoxView\(/.test(wb));
  ok('G3 查看失败不自动换引擎（提示真实原因；回落文案已按 2026-12-10 reopen 移除）', !wb.includes('改用内置浏览器打开') && wb.includes('隐身查看失败'));

  // ===== K 清空待确认（2026-12-11：删除式清空，与忽略的永久语义区分；机制断言在 scheduled-chat K1/K2）=====
  ok('K3 onClearPending 走 removePendingMany（删除而非标 ignored）', /const onClearPending[\s\S]{0,700}removePendingMany\(/.test(wb));
  ok('K3 清空确认文案写明可重采语义', wb.includes('以后采集到相同岗位时会重新进入'));
  ok('K3 全部忽略文案含永久警示 + 清空待确认入口存在', /以后不会再被采集进来/.test(wb) && /onClick=\{onRejectAll\}/.test(wb) && /onClick=\{onClearPending\}/.test(wb));
  // ===== K4 清空投递队列（2026-12-11 amend：确认过但未投的整批清掉，删除式可重采）=====
  ok('K4 入口双引擎守卫（投递 running/autoAssist + 自动沟通 chatRunning）', /const onClearQueue[\s\S]{0,900}autoAssist[\s\S]{0,300}chatRunning/.test(wb));
  ok('K4 onOk 实时复查双引擎（防确认框期间启动的竞态）', /onClearQueue[\s\S]{0,1800}onOk[\s\S]{0,400}getState\(\)\.autoAssist \|\| useAutoChatStore[\s\S]{0,80}chatRunning/.test(wb));
  ok('K4 清空走 removePendingMany（删除式）+ 范围=已确认未投三态', /const onClearQueue[\s\S]{0,2000}removePendingMany\(/.test(wb) && wb.includes("QUEUE_STATES = ['approved_queue', 'approved', 'opened']"));
  ok('K4 确认文案写明可重采', /const onClearQueue[\s\S]{0,1200}以后采集到相同岗位会重新进入/.test(wb));
  // K5 布局回归（用户 2026-12-11 截图实证：工具栏塞 6 键把按钮文字挤断）：
  // 三阶段清空按钮只挂各自标签的提示条右侧（与「清理已投递」同构），工具栏恢复主操作三键
  ok('K5 清空按钮挂对应标签提示条（pending/approved_queue/sent 三分支）',
    /filter === 'pending' && \([\s\S]{0,500}onClick=\{onClearPending\}/.test(wb)
      && /filter === 'approved_queue' && \([\s\S]{0,500}onClick=\{onClearQueue\}/.test(wb)
      && /filter === 'sent' && \([\s\S]{0,500}onClick=\{onClearDelivered\}/.test(wb));
  ok('K5 工具栏主操作组不再塞清空按钮（恢复三键）', !/wb-filter-toolbar__right[\s\S]{0,600}onClear(Pending|Queue|Delivered)/.test(wb));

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
