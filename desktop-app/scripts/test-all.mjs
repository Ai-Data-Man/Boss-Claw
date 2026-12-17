// test-all.mjs —— 一键跑全部「可离线、无外部运行时」回归
//
// 背景：
//   仓库里 40+ 个回归脚本各自独立可跑，但 19 个从未出现在 package.json 里，等于没有入口；
//   另有 4 个依赖 Electron / Playwright / 语音模型，混在一起就变成「跑一次红一片」，
//   于是没人再跑 —— 门槛缺失的真正后果不是缺命令，而是**没人执行**。
//
// 本脚本的分工：
//   · SUITES  = 纯逻辑 / DOM 仿真 / 文本解析类，秒级完成，可在 CI 无条件跑；
//   · SKIP    = 需要真实 Electron、Playwright Chromium 或语音模型的用例，写清原因后排除；
//   · GUARD   = 新增 `*-regression.mjs` / `*-smoke.mjs` 却既没进 SUITES 也没进 SKIP → 直接失败。
// 「清单型不变量」靠人眼必然漂移，这是审查里反复出现的教训。
//
// 用法：node scripts/test-all.mjs [--only mock-interview] [--list]

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptsDir = join(root, 'scripts');

/** 纯逻辑回归（顺序即执行顺序：先静态守卫，再领域逻辑，最后 IO/解析） */
const SUITES = [
  'ipc-channel-parity.mjs',
  // Python 未定义名守卫，覆盖合并误删 header_identity 赋值的回归。
  'py-undefined-names-regression.mjs',
  // 一键投递的首次招呼闭环与结果落账，不发送真实消息。
  'first-contact-regression.mjs',
  // A1~A7 事故级修复：出站闸门 / 相关性闸门 / 登录三态 / 采集核验 / 定时守卫 / 控制桥确认审计
  'accident-fixes-regression.mjs',
  // 止血四件：平台参数透传 / 隐身登录归因 / 首页成功率口径 / 开机自启回读
  'hygiene-fixes-regression.mjs',
  // 工作台搜索 / 组合筛选 / 排序 —— 出错的表现是「岗位静默消失」，只能靠断言守
  'workbench-filter-regression.mjs',
  // 待核实原因归类 + 投递失败诊断摘要（用户报障时能说清「卡在哪一步」）
  'diagnostics-regression.mjs',
  // 排障包：白名单 + 脱敏 —— 关键断言是「Key / Base URL / 简历正文不进包」
  'diag-pack-regression.mjs',
  // 免打扰时段（跨零点边界）+ 回复情商自检
  'notify-quiet-regression.mjs',
  // 删除可撤销缓冲（清理已投递点错了的唯一兜底）
  'undo-delete-regression.mjs',
  // 面试三段节奏（开场不压细节 / 中段加压 / 收尾不再开新考点）
  'interview-stages-regression.mjs',
  // 被过滤岗位要能解释、能捞回：分类口径 + 汇总面板接线（只改状态、不新增记录）
  'skip-summary-regression.mjs',
  // 面试日程：两个提醒时点的边界 / 同场只提醒一次 / 过期不提醒 / 改约重新计时
  'interview-schedule-regression.mjs',
  // 定时任务判据下沉主进程：容差窗口边界 / 去重 / 补触发只取最近一个（≤24h）/ 回执与降级
  'scheduler-main-regression.mjs',
  // 会话身份 / 城市码 / 重启鬼卡 / 引擎止损 / 删除确认 / 嵌套能力 / 投递通道判据 / 队列与任务出口
  // —— 失效后都不报错，只能靠断言守
  'runtime-fixes-regression.mjs',
  // 共用文件（README.md / .gitignore）不得出现私有仓库口径 —— 串味不报错，只能靠断言
  'repo-hygiene.mjs',
  // issue #24：Python 导入期从 app.asar.unpacked 读 electron/preload/liepin-im.cjs，
  // asarUnpack 漏掉它 → 桥进程 exit 1、四个平台全部不可用
  'packaging-unpack-regression.mjs',
  'theme-vars-regression.mjs',
  'css-guard-regression.mjs',
  'jsx-key-regression.mjs',
  // issue #13：antd Select 弹层偶发停在 -1000vw/-1000vh（检测 + 补发 resize）不得误伤正常弹层
  'select-popup-align-regression.mjs',
  // 2026-12-06：任务进度「删除任务」确认交互（Modal.confirm）—— 在「减少动画」开/关两种环境下
  // 连续 3 次打开/取消均可见、完整在视口内、可点；并守卫确认交互不再依赖 rc-trigger 弹层定位
  'delete-confirm-regression.mjs',
  // 2026-12-06：BOSS 城市码解析 —— 襄阳实测码值 / URL 含 city / citysites.json 数字码兼容 /
  // 未识别城市可见警告（原缺陷：襄阳静默解析失败 → 按账号定位城市采集）
  'city-code-regression.mjs',
  // 2026-12-07：Camoufox 引擎永久性失败分类 —— 内核未装/无 Python/安装中不再空转 3 轮重启，
  // 岗位错误与日志携带原因（原缺陷：误导性「多次重启失败」）
  'engine-failure-classify-regression.mjs',
  // 2026-12-07：设置→招聘平台隐身状态陈旧 —— refreshCamoufox 连带刷新平台行 + 30s 自愈轮询
  // + webview 登录按钮双通道提示（原缺陷：挂载时刻桥未热身 → 「未就绪」被钉死、隐身登录按钮禁用）
  'settings-platform-refresh-regression.mjs',
  // 2026-12-07：重启鬼卡片收口 —— 应用退出后 running/queued 卡片永久挂「采集中」；
  // 判据 updatedAt < 会话起点（活跃卡不误杀）
  'ghost-task-runs-regression.mjs',
  // 2026-12-08：远程岗位采集支持 —— 三平台无远程筛选维度，远程=城市维度取值（关键词前缀召回 +
  // 入库语义闸）。守住「默认关闭不变量」（与改码前基线逐项相等，夹具 fixtures/remote-jobs-baseline.json）
  // 与远程语义判定（远程办公 vs 远程面试陷阱）/ 硬约束豁免
  'remote-jobs-regression.mjs',
  // 2026-12-08：队列管理与投递路由四件套 —— 待沟通队列删除出口（在途双守卫 + Modal.confirm）/
  // 投递隐身路由判据真值表（engineRouting 唯一权威，engineMode=camoufox 生效、非 BOSS 同判据）/
  // 执行任务列表批删全选 / BOSS 隐身采集 JD 补齐（card.json securityId + 三档护栏）
  'queue-mgmt-regression.mjs',
  // 2026-12-10 reopen：定时沟通消费/结束 + 自动跟聊关闭语义 + 查看会话 —— 直接驱动真实
  // store/scheduler/camoufox 客户端（esbuild bundle + window.electron 桩 + 假时钟）：
  // approved_queue 消费与空队列收口（现场 259 岗 0/0 空转）、needsReply 关闭态转人工、
  // 生成期关开关不发、view 按 url 去重（第二次查看不再回落系统浏览器）、Python 查看会话单测
  'scheduled-chat-regression.mjs',
  'watchlist-regression.mjs',
  'watchlist-ui-smoke.mjs',
  // 2026-12-18：工作台平台多选持久化 —— 读取时净化（剔除其后被禁用的平台 / 去重 / 按优先级排序 /
  // 空值回填首个启用平台）+ 经 useAppStore persist 落盘后读回一致（原缺陷：组件内存态，重启后回落只选 BOSS）
  'workbench-platforms-regression.mjs',
  // 2026-12-15：最低薪资硬筛改区间覆盖语义（目标下限落在岗位区间内即达标，绝对下限另设）——
  // 真实 Settings 页渲染 + 输入/单位切换/窄栏布局断言 + 截图
  'salary-floor-ui-smoke.mjs',
  // 2026-12-17：统计页时间范围（今天 / 自定义起止）+ 选岗依据（加入 / 投递时间）+ 下钻明细 +
  // 关注暂存 / 关注已投；真实聚合器与导出模块，核心不变量「汇总数 = 明细条数 = 导出行数」
  'stats-range-regression.mjs',
  // 同功能的隔离 UI：真实 Stats 页渲染 + 范围切换 + 下钻抽屉 + 窄栏布局 + 截图
  'stats-ui-smoke.mjs',
  // issue #15：模型服务商预设与「切换服务商」必须逐字段一致（否则表现为「选不了其他模型」）
  'settings-provider-regression.mjs',
  // 2026-12-05：自签名网关修复 —— SSE 聚合 / 占位判定 / caPem 四层接线 / 本地自签 TLS 实测
  'llm-net-regression.mjs',
  // P1-4：HR 回复提醒 —— 会话聚合 / 两层开关 / 拒绝文案 / 点击回传接线
  'notify-reply-regression.mjs',
  // 外部 Agent 接管（2026-12）：路由矩阵 / 代数作废 / 停止信号 / 不可用处置与延迟重试 /
  // 护栏（界面通道与网页发送拦截，真实组件与真实 DOM 在 Electron 页面部分）/ 岗位匹配 / 会话身份
  'agent-mode-regression.mjs',
  // 外部 Agent 接管（提交 3）：会话记录——窗口头定位 / 数量绑定 / 事件 / 分页 / 导出导入 / 清空挂起 / 备份故障注入
  'conversation-store-regression.mjs',
  // P1-5 A 层：企业工商字段解析（多排版 / 金额与日期归一 / 噪声黑名单 / 只提示不评级）
  'company-biz-regression.mjs',
  // B/C 层：负面信号（中性词共现规则）+ AI 评级（无来源依据必须丢弃）
  'company-due-diligence-regression.mjs',
  // 求职进展（与 status 正交）—— 脏值归一 / 约面只前进 / 统计分布与漏斗面试数
  'progress-stage-regression.mjs',
  // 岗位探活 —— 误杀比漏判贵得多，重点断言「在招的绝不被判死」（fail-open）
  'liveness-regression.mjs',
  // 结果回收时间线 + 投递归因（只追加不覆盖 / 旧数据兼容 / 分母只算已投递）
  'outcome-attribution-regression.mjs',
  // 评分校准 —— 样本不足闭嘴 / 只判档位序关系 / 永不自动改分
  'calibration-regression.mjs',
  // 简历独立体检 —— 纯文本层不假装有洞察 / 缺失项不许说「必须补」
  'resume-checkup-regression.mjs',
  // 画像客观事实 —— 机构名里的学历词不算学历 / 真实学历按最高档 / 技术栈别名（GoFrame、ES）
  'profile-facts-regression.mjs',
  // 投后跟进节奏 —— 工作日口径 / 有进展必出队 / 草稿绝不自动发送
  'followup-regression.mjs',
  // 控制桥 schema —— 覆盖必须完整（漏一个动作就失败）/ 错误码 / 旧客户端兼容
  'control-schema-regression.mjs',
  // 个人故事库 —— 只搬运原文 / 来源逐字可追溯 / 失效只标记不删除
  'story-bank-regression.mjs',
  // 回流一：面试补强方向 —— 表达类优先且不进简历 / 不足两场不出结论 / 只读零 Token
  'interview-feedback-regression.mjs',
  // 岗位性质过滤 —— 否定表述不误判 / 甲方岗位不算外包 / 未说明制度一律放行
  'job-nature-filter-regression.mjs',
  // 长列表窗口化 —— 窗口算术封顶 / 「还有更多」判定 / 不许引入虚拟滚动库
  'list-window-regression.mjs',
  // Offer 对比 —— 年总包口径 / 权重归一 / 差异必须引用原文（缺原文判无法核对）
  'offer-compare-regression.mjs',
  'context-budget-regression.mjs',
  // issue #10：写失败必须可见（配额耗尽时数据静默不落盘 → 重启后进度回退）
  'persist-health-regression.mjs',
  // issue #10 根治：队列迁到主进程文件（原子写 / .bak 回退 / 防抖单飞 / 迁移验真）
  'queue-store-regression.mjs',
  'activity-window-regression.mjs',
  'cooldown-regression.mjs',
  'delivery-throttle-regression.mjs',
  'score-regression.mjs',
  'mock-interview-score-regression.mjs',
  'mock-interview-report-regression.mjs',
  'mock-interview-prompt-regression.mjs',
  'mock-interview-delivery-regression.mjs',
  'bank-recall-regression.mjs',
  'bank-repo-smoke.mjs',
  'llm-json-regression.mjs',
  // issue #28：输出长度字段名（max_tokens / max_completion_tokens）与 temperature 的模型口径 ——
  // gpt-5.x 起只认新字段，写死旧字段会让「测试连接」直接 400
  'llm-params-regression.mjs',
  // 版本更新检查：版本比较用字符串会静默判错（2.10.0 < 2.9.0），必须断言
  'update-check-regression.mjs',
  'material-path-regression.mjs',
  'greeting-regression.mjs',
  'humanize-regression.mjs',
  'tailor-job-regression.mjs',
  'tailor-batch-regression.mjs',
  'liepin-im-regression.mjs',
  'liepin-apply-regression.mjs',
  'liepin-jd-regression.mjs',
  'liepin-url-regression.mjs',
  'zhaopin-jd-regression.mjs',
  'zhaopin-url-regression.mjs',
  'doc-parse-regression.mjs',
  'pdf-parse-regression.mjs',
  'edge-tts-protocol-regression.mjs',
  'edge-tts-service-regression.mjs',
  'voice-repo-regression.mjs',
  'speech-pack-switch-regression.mjs',
  'voice-pack-regression.mjs',
  'tts-stream-regression.mjs',
  'tts-pcm-regression.mjs',
  // 网关动态能力探测：/v1/models 解析（上下文/思考等级/模态/工具）与缓存、思考开关联动
  'model-capabilities-regression.mjs',
  // 多平台「按平台选标签」：boss-api 目标标签 / joblist 拒绝非 BOSS / 采集标签回收后按平台重选
  'platform-tab-routing-regression.mjs',
];

/** 需外部运行时的用例：file → 原因（改这里之前先确认环境真的具备） */
const SKIP = new Map([
  ['tailor-iteration-regression.mjs', '需真实 Electron 窗口 + offscreen 截图（无显示环境会「等待超时」）'],
  ['webview-send-regression.mjs', '需 Playwright Chromium 二进制（npx playwright install chromium）'],
  ['webview-native-send-regression.mjs', '需真实 Electron <webview> 运行时（node node_modules/electron/install.js）'],
  ['mock-interview-tts-smoke.mjs', '需本地语音模型（sherpa-onnx）与音频输出'],
  ['mock-interview-tts-service-smoke.mjs', '需本地语音模型（sherpa-onnx）'],
  ['mock-interview-tts-stream-smoke.mjs', '需本地语音模型（流式合成）'],
  ['mock-interview-voice-vits-smoke.mjs', '需 VITS 音色模型'],
  ['mock-interview-voice-melo-smoke.mjs', '需 MeloTTS 音色模型'],
  ['mock-interview-clone-smoke.mjs', '需 ZipVoice 克隆模型'],
  ['mock-interview-asr-smoke.mjs', '需 ASR 模型（model.int8.onnx）'],
]);

const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf('--only');
const only = onlyIdx >= 0 ? String(argv[onlyIdx + 1] || '') : '';
if (argv.includes('--list')) {
  for (const f of SUITES) console.log('  ' + f);
  console.log(`\n跳过 ${SKIP.size} 个（需外部运行时）：`);
  for (const [f, why] of SKIP) console.log(`  - ${f}：${why}`);
  process.exit(0);
}

// ===== 守卫：脚本目录里的回归/冒烟用例必须登记 =====
// 注意：`onDisk` 只取 *-regression / *-smoke 用于「孤儿检查」；「已不存在」必须与**全部**
// 脚本文件比对 —— 否则 guard 类脚本（ipc-channel-parity / repo-hygiene 等不遵命名约定的）
// 每次都会被误报成「文件已不存在」。
const onDiskAll = readdirSync(scriptsDir);
const onDisk = onDiskAll.filter((f) => /-(regression|smoke)\.mjs$/.test(f));
const registered = new Set([...SUITES, ...SKIP.keys()]);
const orphans = onDisk.filter((f) => !registered.has(f)).sort();
if (orphans.length) {
  console.error(`\n❌ 有 ${orphans.length} 个回归脚本未登记（既不在 SUITES 也不在 SKIP）：`);
  for (const f of orphans) console.error('  - ' + f);
  console.error('\n请把它加进本文件：能离线跑 → SUITES；需要外部运行时 → SKIP 并写明原因。');
  process.exit(1);
}
const missing = [...registered].filter((f) => !onDiskAll.includes(f));
if (missing.length) {
  console.warn(`\n⚠️ 登记表里有 ${missing.length} 个文件已不存在，请清理：${missing.join(', ')}`);
}

const list = only ? SUITES.filter((f) => f.includes(only)) : SUITES;
if (!list.length) {
  console.error(`❌ --only ${only} 没有匹配任何用例`);
  process.exit(1);
}

const TIMEOUT_MS = 180_000;
const results = [];
const started = Date.now();

for (const [i, file] of list.entries()) {
  const label = `[${i + 1}/${list.length}] ${file}`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(scriptsDir, file)], {
    cwd: root,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    windowsHide: true,
  });
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  results.push({ file, ok, ms, status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` });
  if (ok) {
    process.stdout.write(`  ✓ ${label}  ${(ms / 1000).toFixed(1)}s\n`);
  } else {
    process.stdout.write(`  ✗ ${label}  ${(ms / 1000).toFixed(1)}s  (exit ${r.status}${r.signal ? '/' + r.signal : ''})\n`);
  }
}

const failed = results.filter((x) => !x.ok);
console.log(`\n[全部回归] ${results.length - failed.length}/${results.length} 通过，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
if (failed.length) {
  for (const f of failed) {
    const tail = f.out.trim().split('\n').slice(-12).join('\n');
    console.error(`\n--- 失败：${f.file} (exit ${f.status}) ---\n${tail}`);
  }
  console.error(`\n共 ${failed.length} 个套件失败。单跑排查：node scripts/<file>`);
  process.exit(1);
}
console.log(`已跳过 ${SKIP.size} 个需外部运行时的用例（--list 查看原因）。`);
