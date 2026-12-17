// 统计页时间范围 / 选岗依据 / 下钻一致性回归（零新增依赖）
//
// 为什么需要它（2026-12-17 用户现场）：
//   ① 统计只能看近 7 天 / 近 30 天 / 全部，看不到「今天」与任意时间段；
//   ② 页面只有汇总数字，点开看不到是哪些岗位；
//   ③ 岗位按「加入时间」选人，定时任务分天消费队列时今天投出的多是前几天采的岗位，
//      「今天」按加入时间会严重少算（现场：12-10 投出 31 个，其中 14 个是 12-09 晚上采的）；
//   ④ 汇总里没有「关注暂存 / 关注已投」—— 后者需要岗位记录上留有「曾经特别关注」的标记。
//
// 做法：沿用项目惯例，esbuild 把真实模块打成临时 CJS 再 require；夹具按现场数据分布形态构造。
// 核心不变量：**页面上每个计数 = statsBucketItems 下钻得到的岗位条数**（汇总与明细同判定），
// 以及 **明细 CSV 行数 = 快照 total**（导出与页面同判定）。
//
// 用法：node scripts/stats-range-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

let pass = 0;
const failures = [];
function check(name, actual, expected) {
  const ok = typeof expected === 'function'
    ? expected(actual)
    : Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass += 1;
  else failures.push(`${name}\n      期望：${typeof expected === 'function' ? '(自定义判据)' : JSON.stringify(expected)}\n      实际：${JSON.stringify(actual)}`);
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-stats-range-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export * from './src/lib/bossclaw/statsAggregate.ts';",
        "export { buildDetailRows, buildSummaryRows, exportFilename } from './src/lib/bossclaw/statsExport.ts';",
        "export { PROGRESS_STAGE_META } from './src/lib/bossclaw/progressStage.ts';",
        "export { buildStatsReportHtml } from './src/lib/bossclaw/statsReport.ts';",
      ].join('\n'),
      resolveDir: root,
      sourcefile: 'stats-range-regression-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
    tsconfig: join(root, 'tsconfig.json'),
  });
  const M = createRequire(import.meta.url)(outfile);

  /* ===== 夹具：按现场数据分布形态 ===== */
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m, 0, 0).getTime(); // 2026-12
  const NOW = at(17, 10, 30);
  const DAY = 86_400_000;
  const mk = (id, created, extra = {}) => ({
    id,
    createdAt: created,
    status: 'pending',
    deliveryGreeting: '您好，希望有机会进一步沟通。',
    job: { platform: 'boss', jobId: id, title: `岗位${id}`, company: `公司${id.slice(0, 2)}`, location: '武汉·洪山区', salary: '15-25K', url: `https://offline.invalid/job/${id}` },
    analysis: { score: 75, decision: 'recommend', greeting: '您好，希望有机会进一步沟通。' },
    ...extra,
  });
  const pending = [
    // 昨晚采、今早投（定时任务分天消费队列的典型形态）
    mk('a1', at(16, 22, 30), { status: 'sent', sentAt: at(17, 9, 10) }),
    mk('a2', at(16, 23, 0), { status: 'sent', sentAt: at(17, 9, 40), analysis: { score: 62, decision: 'cautious', greeting: 'x' } }),
    // 今天采：一个已投、一个待确认、一个在关注暂存
    mk('b1', at(17, 10, 0), { status: 'sent', sentAt: at(17, 10, 5) }),
    mk('b2', at(17, 10, 10)),
    mk('b3', at(17, 10, 20), { status: 'watchlisted', watchlistedAt: at(17, 10, 21) }),
    // 12-10 前后：当天采当天投 / 前一晚采次日投 / 关注暂存放行后投出（关注已投）
    mk('c1', at(10, 2, 0), { status: 'sent', sentAt: at(10, 21, 55) }),
    mk('c2', at(9, 22, 0), { status: 'sent', sentAt: at(10, 22, 10) }),
    mk('c3', at(10, 1, 0), { status: 'sent', sentAt: at(10, 22, 0), watchlistedAt: at(10, 1, 30) }),
    // 缺投递时间的已投递记录（历史数据缺口）/ 失败 / 已回复 / 已约面
    mk('d1', at(8, 10, 0), { status: 'sent', watchlistedAt: at(8, 10, 5) }),
    mk('d2', at(8, 11, 0), { status: 'failed', analysis: { score: 30, decision: 'reject', greeting: 'x' } }),
    mk('d3', at(8, 12, 0), { status: 'sent', sentAt: at(8, 12, 30), replySentAt: at(9, 9, 0) }),
    mk('d4', at(7, 9, 0), { status: 'sent', sentAt: at(7, 10, 0), progressStage: 'interview_scheduled', job: { platform: 'liepin', title: '岗位d4', company: '公司d4', location: '上海', url: 'https://offline.invalid/job/d4' } }),
    // 一个非 BOSS 平台 + 一个无分析
    mk('e1', at(7, 11, 0), { status: 'ignored', analysis: undefined, job: { platform: 'zhaopin', title: '岗位e1', company: '公司e1', location: '上海·浦东新区', url: 'https://offline.invalid/job/e1' } }),
  ];
  const taskRuns = [
    { id: 'run1', status: 'success', directionName: '后端' },
    { id: 'run2', status: 'success', directionName: 'AI 应用' },
  ];
  pending.find((p) => p.id === 'a1').runId = 'run1';
  pending.find((p) => p.id === 'a2').runId = 'run2';
  pending.find((p) => p.id === 'b1').runId = 'runX'; // runId 查不到 → 未归属方向
  const cfg = { platforms: { boss: { enabled: true, priority: 1, dailyTarget: 10 }, liepin: { enabled: false, priority: 2, dailyTarget: 0 }, zhaopin: { enabled: false, priority: 3, dailyTarget: 0 }, job51: { enabled: false, priority: 4, dailyTarget: 0 } } };
  const base = { pending, taskRuns, directionPlan: null, config: cfg, now: NOW };
  const snap = (over) => M.buildStatsSnapshot({ ...base, ...over });
  const items = (s, ref, list = pending) => M.statsBucketItems(list, s, taskRuns, ref);

  /* ===== A. 今天：两种选岗依据 ===== */
  const todayCreated = snap({ range: 'today' });
  check('A1 今天·按加入时间 → total = 今天采的 3 个', todayCreated.total, 3);
  check('A1 今天·按加入时间 → 已投递 1 / 待确认 1 / 关注暂存 1', [todayCreated.sent, todayCreated.counts.pending, todayCreated.attention.held], [1, 1, 1]);
  const todaySent = snap({ range: 'today', axis: 'sent' });
  check('A2 今天·按投递时间 → total = 今天投出的 3 个（含 2 个昨晚采的，现场缺陷本体）', todaySent.total, 3);
  check('A2 今天·按投递时间 → 昨晚采的两个在范围内', items(todaySent, { kind: 'all' }).map((p) => p.id).sort(), ['a1', 'a2', 'b1']);
  check('A2 今天·按投递时间 → 缺投递时间的已投递记录单独计数 1', todaySent.untimed, 1);
  check('A2 今天·按投递时间 → 关注暂存不在投递人群里（held=0）', todaySent.attention.held, 0);
  check('A3 按加入时间时 untimed 恒为 0', todayCreated.untimed, 0);

  /* ===== B. 自定义范围：硬上界 + 结束日为今天截到现在 ===== */
  const dec10sent = snap({ range: 'custom', custom: { from: at(10, 0), to: at(10, 0) }, axis: 'sent' });
  check('B1 12-10 单日·按投递时间 → 3 个（当天投出，含前一晚采的 c2）', dec10sent.total, 3);
  check('B1 12-10 单日·按投递时间 → 今天的投递被上界排除', items(dec10sent, { kind: 'all' }).some((p) => p.id === 'a1'), false);
  check('B1 bounded=true 且 windowEnd 为当日 23:59:59.999', [dec10sent.bounded, dec10sent.windowEnd], [true, at(10, 23, 59) + 59_999]);
  check('B1 12-10 单日·按投递时间 → 关注已投 1（c3）', dec10sent.attention.delivered, 1);
  const dec10created = snap({ range: 'custom', custom: { from: at(10, 0), to: at(10, 0) } });
  check('B2 12-10 单日·按加入时间 → 这批岗位 2 个（c2 是 12-09 采的，不在内）', dec10created.total, 2);
  const untilToday = snap({ range: 'custom', custom: { from: at(10, 0), to: at(17, 0) }, axis: 'sent' });
  check('B3 12-10~今天·按投递时间 → 6 个，windowEnd 截到现在', [untilToday.total, untilToday.windowEnd], [6, NOW]);
  const bad1 = snap({ range: 'custom', custom: { from: at(12, 0), to: at(10, 0) } });
  check('B4 自定义起止颠倒 → 不抛错，退回今天', [bad1.range.key, bad1.windowStart], ['today', at(17, 0)]);
  const bad2 = snap({ range: 'custom', custom: { from: NaN, to: at(10, 0) } });
  check('B5 自定义起点非法 → 不抛错，退回今天', bad2.range.key, 'today');

  /* ===== C. 小时桶：单日范围按小时 ===== */
  check('C1 今天 → 按小时归桶，桶数 = 当前小时 + 1（11）', [todaySent.trendGranularity, todaySent.trend.length], ['hour', 11]);
  check('C1 今天 → 9 点桶投出 2、10 点桶投出 1', [todaySent.trend[9].sent, todaySent.trend[10].sent], [2, 1]);
  check('C1 今天 → 「新增」按加入时间：10 点桶 3', todaySent.trend[10].added, 3);
  check('C1 小时桶标签形如 9:00', todaySent.trend[9].label, '9:00');
  check('C2 过去的单日 → 24 个小时桶', dec10sent.trend.length, 24);
  check('C2 12-10 → 21 点桶 1、22 点桶 2', [dec10sent.trend[21].sent, dec10sent.trend[22].sent], [1, 2]);
  const d7 = snap({ range: '7d' });
  check('C3 近 7 天仍按天归桶（既有行为不变）', [d7.trendGranularity, d7.trend.length], ['day', 7]);

  /* ===== D. 既有预设行为不变 ===== */
  check('D1 近 7 天·按加入时间 → windowStart 为 12-11 零点，total 5', [d7.windowStart, d7.total], [at(11, 0), 5]);
  check('D1 近 7 天不设上界（bounded=false）', d7.bounded, false);
  const allSent = snap({ range: 'all', axis: 'sent' });
  check('D2 全部·按投递时间 → 起点取最早投递日 12-07', allSent.windowStart, at(7, 0));
  check('D2 全部·按投递时间 → total 8（缺投递时间的 d1 不计入）', allSent.total, 8);
  check('D2 全部·按投递时间 → 关注已投 1（d1 缺投递时间不计入）', allSent.attention.delivered, 1);
  const allCreated = snap({ range: 'all' });
  check('D3 全部·按加入时间 → total 13，关注已投 2（c3、d1）', [allCreated.total, allCreated.attention.delivered], [13, 2]);
  check('D4 默认选岗依据为加入时间（不传 axis）', d7.axis, 'created');
  check('D5 轴取非法值 → 按加入时间处理', snap({ range: '7d', axis: 'bogus' }).axis, 'created');

  /* ===== E. 范围文字 / 文件名 / 汇总行 ===== */
  check('E1 今天·按投递时间 → 范围文字带依据', M.rangeText(todaySent), '按投递时间 今天（2026-12-17）');
  check('E1 近 7 天·按加入时间 → 范围文字格式不变', M.rangeText(d7), '2026-12-11 ~ 2026-12-17');
  check('E1 自定义单日 → 范围文字为该日', M.rangeText(dec10sent), '按投递时间 2026-12-10');
  check('E2 文件名：按加入时间保持原样', M.exportFilename('detail', d7, 'csv'), 'BossClaw-岗位明细-近7天-20261217.csv');
  check('E2 文件名：按投递时间带依据', M.exportFilename('detail', todaySent, 'csv'), 'BossClaw-岗位明细-今天-按投递时间-20261217.csv');
  const summaryCsv = M.buildSummaryRows(todaySent, { pending, taskRuns, config: cfg }).map((r) => r.join('|'));
  check('E3 汇总 CSV 含「选岗依据」与「关注暂存 / 关注已投」行', ['元信息|选岗依据|按投递时间', '特别关注|关注暂存', '特别关注|关注已投'].every((s) => summaryCsv.some((r) => r.startsWith(s))), true);
  check('E3 缺投递时间时汇总 CSV 标注未计入条数', summaryCsv.some((r) => r.startsWith('元信息|缺投递时间的已投递记录|1 条未计入')), true);
  check('E4 口径说明：按投递时间时写明失败岗位不在本视图', todaySent.notes.some((n) => n.includes('失败岗位没有投递时间记录')), true);
  check('E4 口径说明：缺投递时间的条数如实写出', todaySent.notes.some((n) => n.includes('1 条「已投递」记录缺少投递成功时间')), true);

  const reportHtml = String(M.buildStatsReportHtml(todaySent, 'test'));
  check('E5 PDF 报表含选岗依据文字', reportHtml.includes('按投递时间'), true);
  check('E5 PDF 报表含关注已投行', reportHtml.includes('关注已投'), true);
  check('E5 PDF 报表含缺投递时间的口径说明', reportHtml.includes('缺少投递成功时间'), true);

  /* ===== F. 导出与页面同判定：明细 CSV 行数 = 快照 total ===== */
  for (const [label, s] of [
    ['今天·加入', todayCreated], ['今天·投递', todaySent], ['12-10·投递', dec10sent], ['12-10~今天·投递', untilToday], ['近7天', d7], ['全部·投递', allSent], ['全部·加入', allCreated],
  ]) {
    const rows = M.buildDetailRows(pending, s);
    check(`F 明细 CSV 行数 = total（${label}）`, rows.length - 1, s.total);
    check(`F 明细 CSV 表头不变（${label}）`, rows[0].length, 17);
  }

  /* ===== G. 下钻一致性：页面上每个计数 = 明细条数 ===== */
  const eqCount = (label, s, ref, expected) => check(`G ${label}`, items(s, ref).length, expected);
  for (const [label, s] of [['全部·加入', allCreated], ['今天·投递', todaySent], ['12-10·投递', dec10sent]]) {
    eqCount(`${label}：全部`, s, { kind: 'all' }, s.total);
    for (const m of M.STATS_STATUS_META) eqCount(`${label}：状态 ${m.label}`, s, { kind: 'status', status: m.key }, s.counts[m.key]);
    eqCount(`${label}：待处理`, s, { kind: 'waiting' }, s.waiting);
    eqCount(`${label}：跳过/忽略`, s, { kind: 'skippedIgnored' }, s.skippedIgnored);
    eqCount(`${label}：关注暂存`, s, { kind: 'attention', key: 'held' }, s.attention.held);
    eqCount(`${label}：关注已投`, s, { kind: 'attention', key: 'delivered' }, s.attention.delivered);
    eqCount(`${label}：已回复`, s, { kind: 'funnel', key: 'replied' }, s.funnel.replied);
    eqCount(`${label}：面试`, s, { kind: 'funnel', key: 'interview' }, s.funnel.interviewCount);
    for (const k of ['recommend', 'cautious', 'reject']) eqCount(`${label}：决策 ${k}`, s, { kind: 'decision', key: k }, s.decisions[k]);
    eqCount(`${label}：分数 高`, s, { kind: 'scoreBand', key: 'high' }, s.scoreBands.high);
    eqCount(`${label}：分数 中`, s, { kind: 'scoreBand', key: 'mid' }, s.scoreBands.mid);
    eqCount(`${label}：分数 低`, s, { kind: 'scoreBand', key: 'low' }, s.scoreBands.low);
    eqCount(`${label}：未分析`, s, { kind: 'scoreBand', key: 'none' }, s.scoreBands.none);
    for (const k of ['strong', 'match', 'cautious', 'unfit']) eqCount(`${label}：档位 ${k}`, s, { kind: 'fit', key: k }, s.fitLevels[k]);
    for (const m of M.PROGRESS_STAGE_META) eqCount(`${label}：进展 ${m.key}`, s, { kind: 'progress', key: m.key }, s.progressStages.counts[m.key]);
    eqCount(`${label}：未标记进展`, s, { kind: 'progress', key: 'unknown' }, s.progressStages.unknown);
    for (const r of s.platformCross) {
      eqCount(`${label}：平台 ${r.label} 岗位数`, s, { kind: 'platform', key: r.key }, r.total);
      eqCount(`${label}：平台 ${r.label} 已投递`, s, { kind: 'attrPlatform', key: r.key }, r.sent);
    }
    for (const r of s.directionCross) eqCount(`${label}：方向 ${r.label}`, s, { kind: 'direction', key: r.key }, r.total);
    for (const [name, n] of s.companyTop) eqCount(`${label}：公司 ${name}`, s, { kind: 'company', key: name }, n);
    for (const [name, n] of s.cityTop) eqCount(`${label}：城市 ${name}`, s, { kind: 'city', key: name }, n);
    for (const r of s.attribution.byFitLevel) eqCount(`${label}：归因 ${r.label}`, s, { kind: 'attrFit', key: r.key }, r.sent);
  }
  check('G 下钻标题可读', [M.statsBucketTitle({ kind: 'attention', key: 'delivered' }), M.statsBucketTitle({ kind: 'platform', key: 'boss' }), M.statsBucketTitle({ kind: 'scoreBand', key: 'none' })], ['关注已投', '平台：BOSS直聘', '匹配分 未分析']);
  check('G 关注已投明细只含带标记且已投出的岗位', items(allCreated, { kind: 'attention', key: 'delivered' }).map((p) => p.id).sort(), ['c3', 'd1']);
  check('G 关注暂存明细只含仍在暂存的岗位', items(allCreated, { kind: 'attention', key: 'held' }).map((p) => p.id), ['b3']);

  /* ===== H. QA 回归：脏数据与异常路径下「汇总数 = 明细条数」仍然成立 ===== */
  // 负分 / 未知状态 / 失败却残留投递时间 —— 都能经控制桥通用更新或新增进入真实数据
  const dirty = [
    mk('n1', NOW - 3 * DAY, { analysis: { score: -5, decision: 'recommend', greeting: 'x' } }),
    mk('g1', NOW - 3 * DAY, { status: 'ghost' }),
    mk('f1', NOW - 2 * DAY, { status: 'failed', sentAt: NOW - 2 * DAY }),
    mk('s1', NOW - DAY, { status: 'sent', sentAt: NOW - DAY }),
    mk('h1', NOW - DAY, { status: 'watchlisted' }),
  ];
  const dirtyBase = { pending: dirty, taskRuns: [], directionPlan: null, config: cfg, now: NOW };
  const dAll = M.buildStatsSnapshot({ ...dirtyBase, range: 'all' });
  check('H1 负分归「未分析」，分数分布与下钻一致', [dAll.scoreBands.none, items(dAll, { kind: 'scoreBand', key: 'none' }, dirty).length, items(dAll, { kind: 'scoreBand', key: 'low' }, dirty).length], [1, 1, 0]);
  check('H2 未知状态按待确认计，状态分布与下钻一致', [dAll.counts.pending, items(dAll, { kind: 'status', status: 'pending' }, dirty).length], [2, 2]);
  check('H2 未知状态计入待处理，与下钻一致', [dAll.waiting, items(dAll, { kind: 'waiting' }, dirty).length], [2, 2]);
  const dSent = M.buildStatsSnapshot({ ...dirtyBase, range: 'all', axis: 'sent' });
  check('H3 失败但残留投递时间的岗位不算「投出岗位」（按投递时间全部 = 1，且 total 恒等于已投递数）', [dSent.total, dSent.sent], [1, 1]);
  check('H3 按投递时间：关注暂存不在人群里，交叉表失败数为 0', [dSent.attention.held, dSent.failed, dSent.platformCross.every((r) => r.failed === 0 && r.total === r.sent)], [0, 0, true]);
  check('H4 按加入时间：失败岗位照常计入', dAll.failed, 1);
  const sentReport = String(M.buildStatsReportHtml(todaySent, 'test'));
  const createdReport = String(M.buildStatsReportHtml(d7, 'test'));
  check('H5 按投递时间的 PDF 报表不再出现旧口径（副标题 / 成功率 / 待处理 / 失败列）',
    [sentReport.includes('按加入时间落在所选范围内统计'), sentReport.includes('>投递成功率<'), sentReport.includes('>待处理<'), sentReport.includes('<th class="n">成功率</th>'), sentReport.includes('>失败<')].every((v) => v === false), true);
  check('H5 按投递时间的 PDF 报表带新口径（投出岗位 / 已回复率 / 投出后的进展）',
    ['>投出岗位<', '已回复率', '投出后的进展'].every((k) => sentReport.includes(k)), true);
  check('H5 按加入时间的 PDF 报表保持原样（成功率 / 待处理 / 失败列都在）',
    ['>投递成功率<', '>待处理<', '<th class="n">成功率</th>'].every((k) => createdReport.includes(k)), true);
  check('H6 归因下钻标题用中文档位与平台名', [M.statsBucketTitle({ kind: 'attrFit', key: 'strong' }), M.statsBucketTitle({ kind: 'attrPlatform', key: 'boss' })], ['已投递 · 推荐', '已投递 · BOSS直聘']);
  if (failures.length) {
    console.error(`\n[统计范围回归] 失败 ${failures.length} 项 / 通过 ${pass} 项\n`);
    for (const f of failures) console.error(`  ✗ ${f}\n`);
    process.exitCode = 1;
  } else {
    console.log(`[统计范围回归] 全部通过：${pass} 项断言`);
  }
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 偶发占用，忽略 */ }
}
