// 数据统计聚合层 —— 统计页 / CSV 导出 / PDF 报表 / 控制桥共用的**唯一数据源**。
//
// 为什么单独成层：
//   1) 原实现把聚合写在页面组件里，同一份 pending 在渲染期被反复全量遍历（状态分布 8 次、
//      趋势 7 次、汇总 1 次、卡片 pct 若干次）。岗位上千条时每帧都在扫描全表。
//      这里改为**单遍扫描**建 Map，页面/导出/报表都消费同一快照，口径天然一致。
//   2) 原实现「已投递」趋势用 createdAt（加入日期）冒充投递日期 —— 上周加入、今天投递的
//      岗位会被算进上周的柱子。这里改用 `PendingItem.sentAt`（真实投递成功时间）。
//   3) 原实现「今日目标达成」用累计已投递当分子，与「每日上限」语义倒错。这里改用
//      今日 sentAt 计数，与 `effectiveDailyCap`（每日上限）对齐。
//      口径对称要求（批次 14 补）：`effectiveDailyCap` 只累加**已启用**平台的额度，故今日
//      已投递的分子也**只统计已启用平台**，否则关闭平台后会显示「今日 150 / 目标 120」越界值。
//   4) 原实现的状态分布漏了 `opened`（已打开沟通窗未发送），导致各状态占比合计不足 100%。
//      这里 STATUS_META 覆盖全部 PendingStatus 成员。
//
// 口径约定（页面/CSV/PDF/agent 四处同源，禁止各自再算一遍）：
//   - 岗位维度指标（总数 / 状态 / 决策 / 分数 / 公司 / 城市 / 交叉视图）按**选岗依据**（axis：
//     加入时间 createdAt 或投递成功时间 sentAt，见 StatsAxis）是否落在所选时间范围内筛选；
//     页面上每个计数都能经 statsBucketItems 下钻到同一批岗位（汇总数 = 明细条数）。
//   - 趋势图「新增」按 createdAt 归桶；「已投递」按 sentAt 归桶（两者样本不受对方范围影响，
//     因此趋势柱合计与已投递卡片可能不等 —— 这是时间序列与存量指标的固有差异，UI 已注明）。
//   - 「今日目标」独立于时间范围，按 sentAt 统计今日已投递数；**分子分母均只计已启用平台**（口径对称）。
//   - 平均匹配分只统计有 `analysis.score` 的记录，未分析的不计入分母（图上标注样本数）。

import type {
  AppConfig,
  Decision,
  DirectionPlan,
  JobPlatform,
  PendingItem,
  PendingStatus,
  ProgressStage,
  TaskRun,
} from './types';
import { cleanCompanyName } from './jobDisplay';
import { platformLabel, platformEnabled } from './platforms';
import { effectiveDailyCap } from './safety';
import { selectedDirectionItems } from './directions';
import { fitLevelFromScore, type FitLevel } from './fitLevel';
import { normalizeProgressStage, progressStageLabel } from './progressStage';
// 结果归因统一走 outcome 时间线（旧数据由 outcomeTimeline 用 progressStage 合成单事件）
import { outcomeSummary } from './outcome';
import { STATUS_COLORS } from '../../theme';

/* ============================ 时间范围 ============================ */

/**
 * 选岗依据：用岗位的哪个时间判断它是否落在统计范围内。
 *   - created：加入时间（既有口径）——「这段时间采进来的那批岗位」；
 *   - sent：投递成功时间——「这段时间投出去的岗位」。定时任务分天消费队列时，
 *     今天投出的多是前几天采的岗位，只有这个依据能回答「今天投了多少」。
 * 失败没有时间戳，按投递时间选岗时失败岗位不在统计内。
 */
export type StatsAxis = 'created' | 'sent';

export const STATS_AXIS_META: Record<StatsAxis, { label: string; note: string }> = {
  created: { label: '按加入时间', note: '统计这段时间加入的岗位及其当前状态' },
  sent: { label: '按投递时间', note: '统计这段时间投出的岗位及其后续进展' },
};

export type StatsRangeKey = 'today' | '7d' | '30d' | 'all' | 'custom';

export interface StatsRangeMeta {
  key: StatsRangeKey;
  /** Segmented 上显示的短标签 */
  label: string;
  /** 文件名/报表抬头用的短口径（不含空格） */
  slug: string;
  /** null = 不限（以最早记录为起点） */
  days: number | null;
}

export const STATS_RANGES: readonly StatsRangeMeta[] = [
  { key: 'today', label: '今天', slug: '今天', days: 1 },
  { key: '7d', label: '近 7 天', slug: '近7天', days: 7 },
  { key: '30d', label: '近 30 天', slug: '近30天', days: 30 },
  { key: 'all', label: '全部', slug: '全部', days: null },
  { key: 'custom', label: '自定义', slug: '自定义', days: null },
] as const;

/** 默认范围（页面初始值与控制桥的兜底）；自定义范围必须显式带起止日，不做默认 */
export const DEFAULT_STATS_RANGE: Exclude<StatsRangeKey, 'custom'> = '7d';

export function statsRangeMeta(key: StatsRangeKey): StatsRangeMeta {
  return STATS_RANGES.find((r) => r.key === key) || STATS_RANGES.find((r) => r.key === DEFAULT_STATS_RANGE) || STATS_RANGES[0];
}

/** 自定义范围的起止日（毫秒时间戳，日粒度；调用方给到当地 0 点即可，内部会再取整） */
export interface StatsCustomRange {
  from: number;
  to: number;
}

export interface StatsWindow {
  start: number;
  end: number;
  /** true = end 是硬上界（自定义范围）；预设范围的 end 是「现在」，不设上界 */
  bounded: boolean;
  meta: StatsRangeMeta;
}

/**
 * 把范围选择解析成时间窗。纯函数、不抛错：自定义起止缺失或颠倒时，按「今天」处理，
 * 保证任何输入都有可用窗口（控制桥的外部参数也走这里）。
 * @param earliest 范围内最早记录的时间戳；null = 没有任何记录（「全部」退回近 7 天空窗口）
 */
export function resolveStatsWindow(
  range: StatsRangeKey,
  custom: StatsCustomRange | undefined,
  now: number,
  earliest: number | null
): StatsWindow {
  const todayStart = startOfDay(now);
  const key = statsRangeMeta(range).key;
  if (key === 'custom') {
    const from = startOfDay(Number(custom?.from));
    const to = startOfDay(Number(custom?.to));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return { start: todayStart, end: now, bounded: false, meta: { key: 'today', label: '今天', slug: '今天', days: 1 } };
    }
    // 结束日是今天或未来 → 截到「现在」；否则取结束日全天
    const end = to >= todayStart ? now : to + DAY_MS - 1;
    const text = from === to ? fmtDate(from) : `${fmtDate(from)}至${fmtDate(to)}`;
    return { start: from, end, bounded: true, meta: { key: 'custom', label: text, slug: text, days: null } };
  }
  if (key === 'today') return { start: todayStart, end: now, bounded: false, meta: statsRangeMeta('today') };
  const meta = statsRangeMeta(key);
  if (meta.days === null) {
    return { start: earliest !== null ? startOfDay(earliest) : startOfDay(now - 6 * DAY_MS), end: now, bounded: false, meta };
  }
  return { start: startOfDay(now - (meta.days - 1) * DAY_MS), end: now, bounded: false, meta };
}

/* ============================ 状态 / 决策元数据 ============================ */

/** 岗位状态口径（覆盖全部 PendingStatus 成员；顺序即页面展示顺序） */
export const STATS_STATUS_META: { key: PendingStatus; label: string; color: string; hint: string }[] = [
  { key: 'watchlisted', label: '关注暂存', color: '#D48806', hint: '单独保留，明确加入投递队列前不投递' },
  { key: 'pending', label: '待确认', color: '#8C93A3', hint: 'AI 已分析、等待你确认是否投递' },
  { key: 'approved', label: '待投递', color: '#3B82F6', hint: '已确认、进入投递队列' },
  { key: 'approved_queue', label: '投递中', color: '#06B6D4', hint: '正在执行投递' },
  { key: 'opened', label: '已打开', color: '#A78BFA', hint: '已打开沟通窗口、尚未发送文字气泡' },
  { key: 'sent', label: '已投递', color: STATUS_COLORS.success, hint: '投递成功' },
  { key: 'failed', label: '失败', color: STATUS_COLORS.danger, hint: '投递失败，可重试或忽略' },
  { key: 'skipped', label: '已跳过', color: '#CBD5E1', hint: '未投递（外部网申 / 命中过滤条件等）' },
  { key: 'rejected', label: '不推荐', color: STATUS_COLORS.warning, hint: 'AI 判定不推荐' },
  { key: 'ignored', label: '已忽略', color: '#E2E8F0', hint: '人工忽略' },
];

/** 归入「待处理」的状态：尚未产生投递结果、仍需要推进的岗位 */
export const WAITING_STATUSES: PendingStatus[] = ['pending', 'approved', 'approved_queue', 'opened'];

export const STATS_DECISION_META: Record<Decision, { label: string; color: string }> = {
  recommend: { label: '推荐投递', color: STATUS_COLORS.success },
  cautious: { label: '谨慎投递', color: STATUS_COLORS.warning },
  reject: { label: '不推荐', color: STATUS_COLORS.danger },
};

/** 「匹配（65-80）」档的中性青绿 —— 与品牌色系同族但不等于 success，故独立常量（审查 #114）。 */
export const MATCH_SCORE_COLOR = '#13B5AC';

/** 提示词四档适配度口径（strong >80 / match 65-80 / cautious 50-64 / unfit <50） */
export const STATS_FIT_LEVEL_META: { key: FitLevel; label: string; scoreRange: string; color: string; hint: string }[] = [
  { key: 'strong', label: '推荐', scoreRange: '81-100', color: STATUS_COLORS.success, hint: 'AI 整体裁决：高度吻合（81-100分）' },
  { key: 'match', label: '匹配', scoreRange: '65-80', color: MATCH_SCORE_COLOR, hint: 'AI 整体裁决：正常达标（65-80分）' },
  { key: 'cautious', label: '谨慎', scoreRange: '50-64', color: STATUS_COLORS.warning, hint: 'AI 整体裁决：存在缺口（50-64分），需人工确认' },
  { key: 'unfit', label: '不推荐', scoreRange: '<50', color: STATUS_COLORS.danger, hint: 'AI 整体裁决：门槛不符或方向错位（0-49分）' },
];

export type MatchDimensionKey = 'skill' | 'direction' | 'experience' | 'education' | 'salary' | 'location';

export const STATS_DIMENSION_META: { key: MatchDimensionKey; label: string; hint: string }[] = [
  { key: 'skill', label: '核心技能', hint: '岗位专业技能与简历掌握程度的契合度' },
  { key: 'direction', label: '发展方向', hint: '岗位业务定位与期望方向的贴合度' },
  { key: 'experience', label: '工作经验', hint: '岗位年限与行业背景要求的匹配度' },
  { key: 'education', label: '学历门槛', hint: '院校层级与学历达标程度' },
  { key: 'salary', label: '薪资契合', hint: '岗位薪资区间与期望薪资的重合度' },
  { key: 'location', label: '工作地点', hint: '岗位工作城市与目标城市的符合度' },
];

/**
 * 任务状态中文口径（TaskRun.status）。
 * 页面与导出统一走这里 —— 原实现直接把英文枚举渲染成 mini-label（裸英文外露）。
 */
export const TASK_STATUS_LABEL: Record<string, string> = {
  running: '进行中',
  success: '已完成',
  failed: '失败',
  skipped: '已跳过',
  ignored: '已忽略',
  waiting_review: '待复核',
  queued: '排队中',
  pending: '待处理',
};

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] || status;
}

/* ============================ 快照结构 ============================ */

export type TrendGranularity = 'hour' | 'day' | 'week' | 'month';

export interface TrendBucket {
  key: string;
  /** 轴标签（M/D 或 M月） */
  label: string;
  /** tooltip / 导出用完整口径 */
  fullLabel: string;
  added: number;
  sent: number;
  /** 该桶内有 AI 分数的记录均分；无样本为 null */
  avgScore: number | null;
  analyzed: number;
}

export interface CrossRow {
  key: string;
  label: string;
  total: number;
  sent: number;
  failed: number;
  waiting: number;
  /** sent / (sent + failed)；分母为 0 时为 null */
  successRate: number | null;
  avgScore: number | null;
}

/**
 * 投递归因行：一条「分组 → 结果」的转化统计。
 *
 * 分子分母口径：
 *  - 分母 `sent` 只统计 `status === 'sent'`（**已投递成功**）的岗位 —— 没投出去的不进归因，
 *    否则「回复率」会被大量待确认岗位稀释成噪音；
 *  - `replied` 含 HR 拒绝（HR 表态了就是回复过），`silent` = sent − replied（真正的沉默）；
 *  - `interview` / `offer` 是 `replied` 的子集，不是互斥分类（同一条岗位可以既回复又约面）。
 */
export interface AttributionRow {
  key: string;
  label: string;
  sent: number;
  replied: number;
  interview: number;
  offer: number;
  rejected: number;
  /** 已投递但没有收到任何回复（且未拒绝） */
  silent: number;
  replyRate: number | null;
  interviewRate: number | null;
}

/** 归因快照：按适配档位 / 按平台两个维度 */
export interface AttributionBlock {
  byFitLevel: AttributionRow[];
  byPlatform: AttributionRow[];
  /** 参与归因的样本总数（已投递岗位数） */
  sampleTotal: number;
  /** 低于该样本量的分组只展示、不据此下结论（UI 标「样本不足」） */
  minSample: number;
}

/**
 * 归因的最小样本量。20 不是统计学术语，而是**产品口径**：低于 20 条的任何比例都只是噪音，
 * 用它去改评分提示词只会过拟合。评分校准也用同一个阈值，别各写一份。
 */
export const ATTRIBUTION_MIN_SAMPLE = 20;

export interface StatsSnapshot {
  range: StatsRangeMeta;
  /** 选岗依据（加入时间 / 投递成功时间） */
  axis: StatsAxis;
  generatedAt: number;
  /** 时间范围起点（all 时起点取最早记录） */
  windowStart: number;
  /** 时间范围终点；仅 bounded=true（自定义范围）时是硬上界 */
  windowEnd: number;
  bounded: boolean;
  /**
   * 状态为「已投递」但没有投递成功时间的记录数。它们无法归入任何时段，
   * 按投递时间选岗时不计入（也不按加入时间去猜）；按加入时间选岗时恒为 0。
   */
  untimed: number;
  /**
   * 特别关注：范围内仍在「关注暂存」的岗位数（held），与经过特别关注后已投出的岗位数（delivered）。
   * delivered 依赖岗位记录上的 watchlistedAt 标记；标记引入之前放行并投出的暂存岗位没有留痕，不计入。
   */
  attention: { held: number; delivered: number };
  /** 范围内是否有数据（用于决定页面上是否显示空态） */
  hasData: boolean;

  /** 范围内岗位数（按 axis 指定的时间选入） */
  total: number;
  counts: Record<PendingStatus, number>;
  sent: number;
  failed: number;
  skippedIgnored: number;
  waiting: number;
  rejected: number;
  opened: number;

  decisions: Record<Decision, number>;
  decisionTotal: number;
  analyzed: number;
  /** 有有效 AI 分数的岗位数（平均分的分母） */
  scored: number;
  analysisCoverage: number;
  avgScore: number | null;
  scoreBands: { high: number; mid: number; low: number; none: number; total: number };
  /** 推荐投递率 recommend / decisionTotal（0-1），分母为 0 时为 null */
  recommendRate: number | null;
  /** 优质高分率 (score >= 70) / scored（0-1），分母为 0 时为 null */
  highScoreRate: number | null;
  /** 四档适配度分布计数（strong / match / cautious / unfit） */
  fitLevels: Record<FitLevel, number>;
  /** 六维契合度均分（0-100），样本无该维度则为 null */
  dimensionAvg: Record<MatchDimensionKey, number | null>;
  /** 高频匹配优势 Top N（[标签, 频次]） */
  topStrengths: [string, number][];
  /** 常见关注风险与差距 Top N（[标签, 频次]） */
  topCautions: [string, number][];

  /** 今日投递成功数（按 sentAt，独立于时间范围） */
  todaySent: number;
  dailyTarget: number;
  goalPct: number;

  /** sent / (sent + failed)，全范围为样本 */
  successRate: number | null;

  /**
   * 投递漏斗（转化看板）：采集 → 投递 → 打开沟通窗 → 收到回复 → 面试。
   * - discovered：范围内岗位数（已入队视角的采集量）
   * - sent / opened / replied：同上的状态与 replySentAt 派生；**replied ⊆ sent**（回复条目 status 仍为 sent）
   * - interviewCount：progressStage 为已约面 / 已面试 / 已获 Offer 的岗位数（起有真实来源）
   * - replyRate：replied / sent（最核心的转化指标，分母 0 时为 null）
   * - openRate：opened / sent
   */
  funnel: {
    discovered: number;
    sent: number;
    opened: number;
    replied: number;
    interviewCount: number;
    replyRate: number | null;
    openRate: number | null;
  };

  /**
   * 求职流程进展分布：与 status 正交，分母为范围内岗位总数；
   * 缺失 / 非法值（含旧数据）统一归入 `unknown`，不报错。
   */
  progressStages: {
    counts: Record<ProgressStage, number>;
    unknown: number;
    total: number;
    /** 已标记（非 unknown）的条数 */
    marked: number;
  };

  /**
   * 投递归因：把「结果」按适配档位 / 平台切开，回答「哪一档真的更容易收到回复」。
   * 分母是已投递岗位；样本 < minSample 的分组不得据此下结论（UI 会显式标注）。
   */
  attribution: AttributionBlock;

  companyTop: [string, number][];
  cityTop: [string, number][];
  directionTop: [string, number][];
  platformCross: CrossRow[];
  directionCross: CrossRow[];
  /** 任务状态分布（已转中文口径，按数量降序） */
  runStatus: { key: string; label: string; value: number }[];
  taskTotal: number;
  /** 范围内出现的平台数（非「已启用平台数」） */
  platformCount: number;
  directionCount: number;

  trend: TrendBucket[];
  trendGranularity: TrendGranularity;

  /** 口径说明（PDF 页脚与页面提示共用） */
  notes: string[];
}

/* ============================ 内部工具 ============================ */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** 非法/缺失时间戳安全归零（避免 new Date(undefined) → NaN 悄悄丢数据） */
function safeTs(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 周一为一周起点 */
function mondayOf(ts: number): number {
  const d = new Date(startOfDay(ts));
  const dow = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

function startOfMonth(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function fmtMD(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 按粒度决定趋势桶：「今天」与单日自定义范围按小时（单日只有一个天桶，看不出节奏）；
 * 「全部」按跨度自适应（短期内按天、中期按周、长期按月）。
 */
function pickGranularity(range: StatsRangeKey, spanDays: number): TrendGranularity {
  if ((range === 'today' || range === 'custom') && spanDays <= 1) return 'hour';
  if (range === '7d' || range === '30d') return 'day';
  if (spanDays <= 14) return 'day';
  if (spanDays <= 120) return 'week';
  return 'month';
}

interface Bucket { key: string; label: string; fullLabel: string; start: number }

function buildBuckets(gran: TrendGranularity, windowStart: number, windowEnd: number): Bucket[] {
  const out: Bucket[] = [];
  if (gran === 'hour') {
    // 只建到 windowEnd 所在的小时：看「今天」时不会出现一排还没发生的空桶
    const base = startOfDay(windowStart);
    const lastHour = Math.floor((windowEnd - base) / HOUR_MS);
    for (let h = 0; h <= lastHour; h += 1) {
      const cur = base + h * HOUR_MS;
      const hour = new Date(cur).getHours();
      out.push({ key: `h${cur}`, label: `${hour}:00`, fullLabel: `${fmtDate(cur)} ${hour}:00`, start: cur });
    }
    return out;
  }
  if (gran === 'day') {
    let cur = startOfDay(windowStart);
    const last = startOfDay(windowEnd);
    while (cur <= last) {
      out.push({ key: `d${cur}`, label: fmtMD(cur), fullLabel: fmtDate(cur), start: cur });
      cur += DAY_MS;
    }
    return out;
  }
  if (gran === 'week') {
    let cur = mondayOf(windowStart);
    const last = startOfDay(windowEnd);
    while (cur <= last) {
      const end = cur + 6 * DAY_MS;
      out.push({
        key: `w${cur}`,
        label: fmtMD(cur),
        fullLabel: `${fmtDate(cur)} ~ ${fmtDate(Math.min(end, last))}`,
        start: cur,
      });
      cur += 7 * DAY_MS;
    }
    return out;
  }
  let cur = startOfMonth(windowStart);
  const last = startOfDay(windowEnd);
  while (cur <= last) {
    const d = new Date(cur);
    out.push({
      key: `m${cur}`,
      label: `${d.getMonth() + 1}月`,
      fullLabel: `${d.getFullYear()}年${d.getMonth() + 1}月`,
      start: cur,
    });
    cur = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  }
  return out;
}

/** 时间戳 → 桶下标（桶连续，按粒度做算术定位，无需查找 Map） */
function bucketIndexOf(ts: number, gran: TrendGranularity, buckets: Bucket[]): number {
  if (buckets.length === 0) return -1;
  const base = buckets[0].start;
  let idx: number;
  if (gran === 'hour') idx = Math.floor((ts - base) / HOUR_MS);
  else if (gran === 'day') idx = Math.round((startOfDay(ts) - base) / DAY_MS);
  else if (gran === 'week') idx = Math.round((mondayOf(ts) - base) / (7 * DAY_MS));
  else {
    const a = new Date(base);
    const b = new Date(ts);
    idx = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  }
  return idx >= 0 && idx < buckets.length ? idx : -1;
}

/** 计数 Map → 降序 Top N（同数量按名称稳定排序，避免每次渲染顺序抖动） */
function topN(map: Map<string, number>, n: number): [string, number][] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .slice(0, n);
}

/** 清洗并提取优势/风险的精炼标签文本 */
function cleanInsightTag(raw: unknown, maxLen = 14): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  // 去除 Markdown 粗体/行内代码等符号
  s = s.replace(/[*`_~]/g, '');
  // 去除前置序号如 "1. "、"- "、"· "、"（1）"
  s = s.replace(/^([0-9]+[.\-、]|[•·\-*]|\([0-9]+\))\s*/, '').trim();
  // 若包含破折号或长横线，如「岗位要求 React — 简历具备 React 开发经历」，提取后半句作为亮点
  if (s.includes('—') || s.includes('——')) {
    const parts = s.split(/——|—/).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1 && parts[1].length >= 2) s = parts[1];
  } else if (s.includes('：') || s.includes(':')) {
    const parts = s.split(/[：:]/).map((p) => p.trim()).filter(Boolean);
    // 若冒号前很短（2-10字，如技能名“Docker/K8s”），优先用冒号前的技能名作为标签；否则用后半句
    if (parts[0].length >= 2 && parts[0].length <= 10) s = parts[0];
    else if (parts.length > 1 && parts[1].length >= 2) s = parts[1];
  }
  // 若含有逗号/分号/顿号且整体较长，提取第一个短句核心（如“3天迭代节奏快、需软硬协同...” → “3天迭代节奏快”）
  if (s.length > maxLen && /[，,；;、]/.test(s)) {
    const segments = s.split(/[，,；;、]/).map((p) => p.trim()).filter(Boolean);
    if (segments.length > 0 && segments[0].length >= 2) {
      s = segments[0];
    }
  }
  // 去除末尾常见标点
  s = s.replace(/[。，；;,.!！?？]+$/, '').trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen - 1) + '…';
  }
  return s;
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return numerator / denominator;
}

interface CrossAcc {
  label: string;
  total: number;
  sent: number;
  failed: number;
  waiting: number;
  scoreSum: number;
  analyzed: number;
}

/** 归因累加器（P0-2）：只收已投递样本，字段与 AttributionRow 一一对应 */
interface AttrAcc {
  label: string;
  sent: number;
  replied: number;
  interview: number;
  offer: number;
  rejected: number;
}

/** 适配档位的展示顺序（从高到低），归因表的行序与它一致 */
const FIT_ATTR_ORDER: FitLevel[] = ['strong', 'match', 'cautious', 'unfit'];

/**
 * 归因 Map → 行数组。
 * @param order 指定行序（档位用）；缺省按样本量降序
 */
function toAttrRows(acc: Map<string, AttrAcc>, order?: readonly string[]): AttributionRow[] {
  const rows = [...acc.entries()].map(([key, v]) => ({
    key,
    label: v.label,
    sent: v.sent,
    replied: v.replied,
    interview: v.interview,
    offer: v.offer,
    rejected: v.rejected,
    silent: Math.max(0, v.sent - v.replied),
    replyRate: rate(v.replied, v.sent),
    interviewRate: rate(v.interview, v.sent),
  }));
  if (order) {
    const rank = (k: string) => {
      const i = order.indexOf(k);
      return i < 0 ? order.length : i;
    };
    rows.sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label, 'zh-Hans-CN'));
  } else {
    rows.sort((a, b) => b.sent - a.sent || a.label.localeCompare(b.label, 'zh-Hans-CN'));
  }
  return rows;
}

function toCrossRows(acc: Map<string, CrossAcc>): CrossRow[] {
  return [...acc.entries()]
    .map(([key, v]) => ({
      key,
      label: v.label,
      total: v.total,
      sent: v.sent,
      failed: v.failed,
      waiting: v.waiting,
      successRate: rate(v.sent, v.sent + v.failed),
      avgScore: v.analyzed > 0 ? v.scoreSum / v.analyzed : null,
    }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, 'zh-Hans-CN'));
}

/* ============================ 主入口 ============================ */

interface StatsInputBase {
  pending: PendingItem[];
  taskRuns: TaskRun[];
  directionPlan: DirectionPlan | null;
  config: AppConfig | null | undefined;
  /** 选岗依据；缺省按加入时间（既有口径） */
  axis?: StatsAxis;
  /** 可注入的「现在」（便于测试与报表对齐） */
  now?: number;
}

/** range='custom' 必须带起止日：用可辨识联合让「选了自定义却没有日期」在类型上写不出来 */
export type BuildStatsInput = StatsInputBase &
  ({ range: 'today' | '7d' | '30d' | 'all'; custom?: undefined } | { range: 'custom'; custom: StatsCustomRange });

/** 岗位的「选岗时间」：按 axis 取加入时间或投递成功时间；缺失返回 null */
/** 按投递时间选岗时要求当前状态确为「已投递」：岗位被重新入队后失败会残留 sentAt，
 *  那种记录不算「投出岗位」，否则卡片、状态汇总、交叉表会对不上。 */
export function statsMemberTime(item: PendingItem, axis: StatsAxis): number | null {
  return axis === 'sent' ? (item.status === 'sent' ? safeTs(item.sentAt) : null) : safeTs(item.createdAt);
}

/** 状态归一：未知状态（脏数据 / 外部注入）按「待确认」计。聚合循环与下钻桶共用，两边不会分叉。 */
export function statsStatusOf(item: PendingItem): PendingStatus {
  return STATS_STATUS_META.some((m) => m.key === item.status) ? item.status : 'pending';
}

export type StatsScoreBand = 'high' | 'mid' | 'low' | 'none';

/** 匹配分数分档：没有分析、没有有效分数或负分都归「未分析」；70 / 40 为界。聚合与下钻共用。 */
export function statsScoreBandOf(item: PendingItem): StatsScoreBand {
  const s = item.analysis?.score;
  if (!item.analysis || typeof s !== 'number' || !Number.isFinite(s) || s < 0) return 'none';
  return s >= 70 ? 'high' : s >= 40 ? 'mid' : 'low';
}

/** 适配档位：有 fitLevel 优先，缺失时由有效分数（≥0）反推。聚合与下钻共用。 */
export function statsFitOf(item: PendingItem): FitLevel | null {
  if (!item.analysis) return null;
  const s = item.analysis.score;
  return item.analysis.fitLevel || (typeof s === 'number' && Number.isFinite(s) && s >= 0 ? fitLevelFromScore(s) : null) || null;
}

/** 岗位是否落在快照的统计范围内（页面、CSV 明细、报表共用这一个判定） */
export function isItemInStatsScope(
  item: PendingItem,
  snapshot: Pick<StatsSnapshot, 'axis' | 'windowStart' | 'windowEnd' | 'bounded'>
): boolean {
  const t = statsMemberTime(item, snapshot.axis);
  return t !== null && t >= snapshot.windowStart && (!snapshot.bounded || t <= snapshot.windowEnd);
}

export function buildStatsSnapshot(input: BuildStatsInput): StatsSnapshot {
  const now = input.now ?? Date.now();
  const axis: StatsAxis = input.axis === 'sent' ? 'sent' : 'created';
  const pending = Array.isArray(input.pending) ? input.pending : [];
  const taskRuns = Array.isArray(input.taskRuns) ? input.taskRuns : [];
  const todayStart = startOfDay(now);

  /* ---- 时间窗口：「全部」以最早记录为起点（按选岗依据取时间），无记录则退回近 7 天 ---- */
  const memberTimes = pending.map((p) => statsMemberTime(p, axis)).filter((v): v is number => v !== null);
  const earliest = memberTimes.length ? Math.min(...memberTimes) : null;
  const { start: windowStart, end: windowEnd, bounded, meta: range } = resolveStatsWindow(input.range, input.custom, now, earliest);

  const spanDays = Math.max(1, Math.round((startOfDay(windowEnd) - windowStart) / DAY_MS) + 1);
  const trendGranularity = pickGranularity(range.key, spanDays);
  const buckets = buildBuckets(trendGranularity, windowStart, windowEnd);

  /* ---- 单遍扫描：范围内存量指标 + 趋势桶 ---- */
  const counts = Object.fromEntries(STATS_STATUS_META.map((m) => [m.key, 0])) as Record<PendingStatus, number>;
  const decisions: Record<Decision, number> = { recommend: 0, cautious: 0, reject: 0 };
  const companyMap = new Map<string, number>();
  const cityMap = new Map<string, number>();
  const platformAcc = new Map<string, CrossAcc>();
  const directionAcc = new Map<string, CrossAcc>();
  // 归因累加器：只收已投递（sent）样本，避免待确认岗位把回复率稀释成噪音
  const fitAttrAcc = new Map<string, AttrAcc>();
  const platformAttrAcc = new Map<string, AttrAcc>();
  const trendAdded = new Array<number>(buckets.length).fill(0);
  const trendSent = new Array<number>(buckets.length).fill(0);
  const trendScoreSum = new Array<number>(buckets.length).fill(0);
  const trendAnalyzed = new Array<number>(buckets.length).fill(0);

  let total = 0;
  let analyzed = 0;
  // 特别关注：仍在暂存 / 经过暂存后已投出（后者靠 watchlistedAt 标记，放行时不清）
  let attentionHeld = 0;
  let attentionDelivered = 0;
  // 漏斗末环「已回复」计数：见下方 PendingItem.replySentAt 判定处。
  let replied = 0;
  // 漏斗「面试」与进展分布：progressStage 是唯一来源，旧数据无该字段归入 unknown。
  let interviews = 0;
  let progressMarked = 0;
  const progressCounts: Record<ProgressStage, number> = {
    replied: 0,
    interview_scheduled: 0,
    interviewed: 0,
    offer: 0,
    rejected_by_hr: 0,
  };
  let scored = 0;
  let scoreSum = 0;
  let scoreNone = 0;
  let scoreHigh = 0;
  let scoreMid = 0;
  let scoreLow = 0;

  const fitLevels: Record<FitLevel, number> = { strong: 0, match: 0, cautious: 0, unfit: 0 };
  const dimKeys: MatchDimensionKey[] = ['skill', 'direction', 'experience', 'education', 'salary', 'location'];
  const dimSums: Record<MatchDimensionKey, number> = { skill: 0, direction: 0, experience: 0, education: 0, salary: 0, location: 0 };
  const dimCounts: Record<MatchDimensionKey, number> = { skill: 0, direction: 0, experience: 0, education: 0, salary: 0, location: 0 };
  const strengthMap = new Map<string, number>();
  const cautionMap = new Map<string, number>();

  // runId → 方向名（pending 只有 runId，方向要回查 taskRuns）
  const runDirection = new Map<string, string>();
  taskRuns.forEach((r) => {
    if (r?.id) runDirection.set(String(r.id), String(r.directionName || '').trim() || '未归属方向');
  });

  for (const p of pending) {
    const created = safeTs(p.createdAt);
    const sentAt = safeTs(p.sentAt);
    // 选岗判定与 isItemInStatsScope 同口径：预设范围不设上界（既有行为），自定义范围以结束日为硬上界
    const memberTs = axis === 'sent' ? sentAt : created;
    const inScope = memberTs !== null && memberTs >= windowStart && (!bounded || memberTs <= windowEnd);

    // 趋势「新增」：按加入时间归桶（全量，受桶窗口约束）
    if (created !== null) {
      const i = bucketIndexOf(created, trendGranularity, buckets);
      if (i >= 0) trendAdded[i] += 1;
    }
    // 趋势「已投递」：按真实投递成功时间归桶（修复原 createdAt 冒充问题）
    if (sentAt !== null) {
      const i = bucketIndexOf(sentAt, trendGranularity, buckets);
      if (i >= 0) trendSent[i] += 1;
    }

    // 分数趋势：分数属于岗位本身，按加入时间归桶
    const score = typeof p.analysis?.score === 'number' && Number.isFinite(p.analysis.score) ? p.analysis.score : null;
    if (score !== null && created !== null) {
      const i = bucketIndexOf(created, trendGranularity, buckets);
      if (i >= 0) {
        trendScoreSum[i] += score;
        trendAnalyzed[i] += 1;
      }
    }

    if (!inScope) continue;

    total += 1;
    const st = statsStatusOf(p);
    counts[st] += 1;
    if (st === 'watchlisted') attentionHeld += 1;
    if (st === 'sent' && p.watchlistedAt) attentionDelivered += 1;
    // 已回复（漏斗最后一环）：HR 来消息后 AI 跟聊回复成功即有 replySentAt。
    // 该条 status 仍为 'sent'，故 replied ⊆ sent，天然构成漏斗而不重复计数。
    if (p.replySentAt) replied += 1;

    // 求职进展：缺失 / 脏数据不报错，统一按「未标记」处理。
    const stage = normalizeProgressStage(p.progressStage);
    if (stage) {
      progressCounts[stage] += 1;
      progressMarked += 1;
      if (stage === 'interview_scheduled' || stage === 'interviewed' || stage === 'offer') interviews += 1;
    }

    if (p.analysis?.decision && decisions[p.analysis.decision] !== undefined) decisions[p.analysis.decision] += 1;

    if (p.analysis) {
      analyzed += 1;
      // 分档与适配档位都走共享函数：页面上的汇总数与下钻明细条数不可能分叉
      const band = statsScoreBandOf(p);
      if (band === 'none') scoreNone += 1;
      else {
        scored += 1;
        scoreSum += score ?? 0;
        if (band === 'high') scoreHigh += 1;
        else if (band === 'mid') scoreMid += 1;
        else scoreLow += 1;
      }

      const fit = statsFitOf(p);
      if (fit && fitLevels[fit] !== undefined) {
        fitLevels[fit] += 1;
      }

      // 六维分数累加
      const dims = p.analysis.dimensions;
      if (dims) {
        for (const k of dimKeys) {
          const v = dims[k];
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            dimSums[k] += v;
            dimCounts[k] += 1;
          }
        }
      }

      // 高频匹配优势统计
      if (Array.isArray(p.analysis.matchedEvidence)) {
        for (const item of p.analysis.matchedEvidence) {
          const tag = cleanInsightTag(item);
          if (tag && tag.length >= 2) {
            strengthMap.set(tag, (strengthMap.get(tag) || 0) + 1);
          }
        }
      }

      // 关注风险与差距门槛统计
      const cautions = [
        ...(Array.isArray(p.analysis.hardBlocks) ? p.analysis.hardBlocks : []),
        ...(Array.isArray(p.analysis.risks) ? p.analysis.risks : []),
        ...(Array.isArray(p.analysis.gaps) ? p.analysis.gaps : []),
      ];
      for (const item of cautions) {
        const tag = cleanInsightTag(item);
        if (tag && tag.length >= 2) {
          cautionMap.set(tag, (cautionMap.get(tag) || 0) + 1);
        }
      }
    } else {
      scoreNone += 1;
    }

    const company = cleanCompanyName(p.job?.company);
    if (company) companyMap.set(company, (companyMap.get(company) || 0) + 1);
    const city = String(p.job?.location || '').trim();
    if (city) cityMap.set(city, (cityMap.get(city) || 0) + 1);

    const pf = (p.job?.platform || 'boss') as JobPlatform;
    const pfAcc = platformAcc.get(pf) || { label: platformLabel(pf), total: 0, sent: 0, failed: 0, waiting: 0, scoreSum: 0, analyzed: 0 };
    pfAcc.total += 1;
    if (st === 'sent') pfAcc.sent += 1;
    else if (st === 'failed') pfAcc.failed += 1;
    else if (WAITING_STATUSES.includes(st)) pfAcc.waiting += 1;
    // L-21：与 dimensionAvg 口径对齐（要求 v>=0）—— 原实现只用 `score !== null`，负分也被计入均分
    if (score !== null && score >= 0) { pfAcc.scoreSum += score; pfAcc.analyzed += 1; }
    platformAcc.set(pf, pfAcc);

    const dirKey = p.runId ? runDirection.get(String(p.runId)) || '未归属方向' : '未归属方向';
    const dirAcc = directionAcc.get(dirKey) || { label: dirKey, total: 0, sent: 0, failed: 0, waiting: 0, scoreSum: 0, analyzed: 0 };
    dirAcc.total += 1;
    if (st === 'sent') dirAcc.sent += 1;
    else if (st === 'failed') dirAcc.failed += 1;
    else if (WAITING_STATUSES.includes(st)) dirAcc.waiting += 1;
    // L-21：同上游口径（v>=0）保持一致
    if (score !== null && score >= 0) { dirAcc.scoreSum += score; dirAcc.analyzed += 1; }
    directionAcc.set(dirKey, dirAcc);

    // ---- 投递归因：只统计真正投出去（status=sent）的岗位 ----
    // 结果一律从 outcome 时间线读（旧数据由 outcomeSummary → outcomeTimeline 用 progressStage 兜底），
    // 不在这里另算一套「有没有回复」的判定 —— 那会和统计页其它口径分叉。
    if (st === 'sent') {
      const res = outcomeSummary(p);
      const bump = (acc: Map<string, AttrAcc>, key: string, label: string) => {
        const cur = acc.get(key) || { label, sent: 0, replied: 0, interview: 0, offer: 0, rejected: 0 };
        cur.sent += 1;
        if (res.replied) cur.replied += 1;
        if (res.interview) cur.interview += 1;
        if (res.offer) cur.offer += 1;
        if (res.rejected) cur.rejected += 1;
        acc.set(key, cur);
      };
      const fitKey = statsFitOf(p);
      if (fitKey) {
        const meta = STATS_FIT_LEVEL_META.find((m) => m.key === fitKey);
        bump(fitAttrAcc, fitKey, meta?.label || fitKey);
      }
      bump(platformAttrAcc, pf, platformLabel(pf));
    }
  }

  /* ---- 今日投递（独立于时间范围，按 sentAt） ---- */
  // ⚠️ 口径必须与 `dailyTarget`（= effectiveDailyCap，只累加**已启用**平台的额度）**同源**：
  // 分子若统计全部平台（含已关闭的），则用户关闭某平台后今日进度会显示越界值
  // （如「今日 150 / 目标 120」），PDF 报表的 hbar 也会溢出。
  // 这正是批次 13「额度/用量口径不对称」在**统计与展示路径**的漏网处 —— 与 enforcement
  // 路径（checkDeliveryGuards / controlRuntime.autochatStep）同一条规则。
  // 已启用平台的判定与 `effectiveDailyCap` 共用 `platformEnabled`，确保两侧永远同源。
  const cfgForStats = input.config || ({} as AppConfig);
  let todaySent = 0;
  for (const p of pending) {
    const sentAt = safeTs(p.sentAt);
    if (sentAt === null || sentAt < todayStart) continue;
    const pf = (p.job?.platform ?? 'boss') as JobPlatform;
    if (platformEnabled(cfgForStats, pf)) todaySent += 1;
  }

  /* ---- 任务维度（现有口径：任务数量与方向 Top 仍按 taskRuns） ---- */
  const runStatusMap = new Map<string, number>();
  const directionMap = new Map<string, number>();
  taskRuns.forEach((r) => {
    const st = String(r?.status || 'pending');
    runStatusMap.set(st, (runStatusMap.get(st) || 0) + 1);
    const name = String(r?.directionName || '').trim();
    if (name) directionMap.set(name, (directionMap.get(name) || 0) + 1);
  });

  // 与上面的 todaySent 同源：分母只累加**已启用**平台，分子亦然（见 todaySent 处注释）。
  const dailyTarget = Math.max(1, effectiveDailyCap(cfgForStats));

  // 已投递却没有投递成功时间的记录：按投递时间选岗时它们进不了任何时段，单独计数并如实提示
  const untimed =
    axis === 'sent' ? pending.filter((p) => p.status === 'sent' && safeTs(p.sentAt) === null).length : 0;

  const snapshot: StatsSnapshot = {
    range,
    axis,
    generatedAt: now,
    windowStart,
    windowEnd,
    bounded,
    untimed,
    attention: { held: attentionHeld, delivered: attentionDelivered },
    hasData: pending.length > 0 || taskRuns.length > 0,

    total,
    counts,
    sent: counts.sent,
    failed: counts.failed,
    skippedIgnored: counts.skipped + counts.ignored,
    waiting: WAITING_STATUSES.reduce((s, k) => s + counts[k], 0),
    rejected: counts.rejected,
    opened: counts.opened,

    decisions,
    decisionTotal: decisions.recommend + decisions.cautious + decisions.reject,
    analyzed,
    scored,
    analysisCoverage: rate(analyzed, total) ?? 0,
    avgScore: scored > 0 ? scoreSum / scored : null,
    scoreBands: { high: scoreHigh, mid: scoreMid, low: scoreLow, none: scoreNone, total: scoreHigh + scoreMid + scoreLow + scoreNone },
    recommendRate: rate(decisions.recommend, decisions.recommend + decisions.cautious + decisions.reject),
    highScoreRate: scored > 0 ? scoreHigh / scored : null,
    fitLevels,
    dimensionAvg: {
      skill: dimCounts.skill > 0 ? Math.round(dimSums.skill / dimCounts.skill) : null,
      direction: dimCounts.direction > 0 ? Math.round(dimSums.direction / dimCounts.direction) : null,
      experience: dimCounts.experience > 0 ? Math.round(dimSums.experience / dimCounts.experience) : null,
      education: dimCounts.education > 0 ? Math.round(dimSums.education / dimCounts.education) : null,
      salary: dimCounts.salary > 0 ? Math.round(dimSums.salary / dimCounts.salary) : null,
      location: dimCounts.location > 0 ? Math.round(dimSums.location / dimCounts.location) : null,
    },
    topStrengths: topN(strengthMap, 5),
    topCautions: topN(cautionMap, 5),

    todaySent,
    dailyTarget,
    goalPct: Math.min(100, Math.round((todaySent / dailyTarget) * 100)),

    successRate: rate(counts.sent, counts.sent + counts.failed),

    funnel: {
      discovered: total,
      sent: counts.sent,
      opened: counts.opened,
      replied,
      // 来自 progressStage（已约面 / 已面试 / 已获 Offer）。旧数据无该字段时为 0，
      // 属「暂无记录」而非「没有面试」—— 页面提示已注明来源。
      interviewCount: interviews,
      replyRate: rate(replied, counts.sent),
      openRate: rate(counts.opened, counts.sent),
    },

    progressStages: {
      counts: progressCounts,
      unknown: Math.max(0, total - progressMarked),
      total,
      marked: progressMarked,
    },

    attribution: {
      byFitLevel: toAttrRows(fitAttrAcc, FIT_ATTR_ORDER),
      byPlatform: toAttrRows(platformAttrAcc),
      // 分母口径：已投递总数（含没有分析结果、无法归档的岗位）
      sampleTotal: counts.sent,
      minSample: ATTRIBUTION_MIN_SAMPLE,
    },

    companyTop: topN(companyMap, 8),
    cityTop: topN(cityMap, 8),
    directionTop: topN(directionMap, 8),
    platformCross: toCrossRows(platformAcc),
    directionCross: toCrossRows(directionAcc),
    runStatus: [...runStatusMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, value]) => ({ key, label: taskStatusLabel(key), value })),
    taskTotal: taskRuns.length,
    platformCount: platformAcc.size,
    directionCount: selectedDirectionItems(input.directionPlan).length,

    trend: buckets.map((b, i) => ({
      key: b.key,
      label: b.label,
      fullLabel: b.fullLabel,
      added: trendAdded[i],
      sent: trendSent[i],
      analyzed: trendAnalyzed[i],
      avgScore: trendAnalyzed[i] > 0 ? trendScoreSum[i] / trendAnalyzed[i] : null,
    })),
    trendGranularity,

    notes: buildNotes(range, trendGranularity, axis, untimed),
  };

  return snapshot;
}

function buildNotes(range: StatsRangeMeta, gran: TrendGranularity, axis: StatsAxis, untimed: number): string[] {
  const granText = gran === 'hour' ? '按小时' : gran === 'day' ? '按天' : gran === 'week' ? '按周' : '按月';
  const axisName = axis === 'sent' ? '投递成功时间' : '加入时间';
  return [
    `岗位指标按「${axisName}」落在「${range.label}」范围内统计。`,
    `趋势${granText}归桶：「新增」按加入日期、「已投递」按投递成功时间，两者归桶依据不同。`,
    '「今日目标」按投递成功时间统计今日已投递数，与每日投递上限同口径，不随时间范围变化。',
    '平均匹配分只统计已有 AI 分数的岗位，未分析岗位不计入分母。',
    '投递漏斗「已回复」按 AI 跟聊回复成功时间（replySentAt）计数，已回复条目仍属「已投递」；',
    '「面试」按求职进展（progressStage）为已约面 / 已面试 / 已获 Offer 的岗位数统计；进展缺失的旧数据归「未标记」。',
    `投递归因只统计「已投递」岗位，回复率 = 收到 HR 任何回复（含拒绝）/ 已投递；样本少于 ${ATTRIBUTION_MIN_SAMPLE} 条的分组仅供参考。`,
    '「关注暂存」= 范围内仍在特别关注暂存的岗位；「关注已投」= 经过特别关注后已投出的岗位（放行后保留标记；标记引入之前放行投出的历史岗位不计入）。',
    ...(axis === 'sent'
      ? [
          '按投递成功时间选岗时，范围内岗位全部为「已投递」；失败岗位没有投递时间记录，不在本视图统计。',
          ...(untimed > 0 ? [`${untimed} 条「已投递」记录缺少投递成功时间，无法归入任何时段，未计入本视图。`] : []),
        ]
      : []),
  ];
}

/* ============================ 展示辅助（页面/PDF 共用） ============================ */

/**
 * 投递成功率（百分比）：成功 / (成功 + 失败)。
 * - **累计**口径：分子分母都取自同一份累计计数（Stats.sent / Stats.failed），量纲一致，恒 ≤100%。
 * - 分母**不含** skipped：已关闭岗位、外部网申、人工忽略都不是「投递失败」，算进去会把成功率压低。
 * - 一次都没投过（分母 0）→ 0，不返回 NaN。
 * 首页指标卡用它；不要在页面里再写一遍 `sent / pending.length` 那种「一天的事件 ÷ 整条队列」——
 * 那样能算出 >100%，与用户理解的「成功率」也不是一回事。
 */
export function deliverySuccessRate(sent: number, failed: number): number {
  const s = Math.max(0, Number(sent) || 0);
  const f = Math.max(0, Number(failed) || 0);
  return pct(s, s + f);
}

export function pct(value: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((value / denominator) * 100);
}

export function formatRate(r: number | null): string {
  return r === null ? '—' : `${Math.round(r * 100)}%`;
}

export function formatScore(s: number | null): string {
  return s === null ? '—' : s.toFixed(1);
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function rangeText(snapshot: StatsSnapshot): string {
  // 按投递时间选岗时带上依据，避免「今天」被读成「今天加入的岗位」
  const head = snapshot.axis === 'sent' ? '按投递时间 ' : '';
  if (snapshot.range.key === 'all') {
    const hasAny = snapshot.total > 0 || snapshot.trend.some((b) => b.added > 0 || b.sent > 0);
    return hasAny ? `${head}全部（${fmtDate(snapshot.windowStart)} 起）` : `${head}全部`;
  }
  if (snapshot.range.key === 'today') return `${head}今天（${fmtDate(snapshot.windowStart)}）`;
  if (snapshot.range.key === 'custom') return `${head}${snapshot.range.label}`;
  return `${head}${fmtDate(snapshot.windowStart)} ~ ${fmtDate(snapshot.windowEnd)}`;
}

/* ============================ 下钻：从计数到岗位明细 ============================ */

/**
 * 页面上每一个「岗位计数」对应一个桶。桶在这里定义成数据，页面只传引用，
 * 明细列表（statsBucketItems）与汇总数字出自同一套判定 —— 回归据此断言「汇总数 = 明细条数」。
 * 新增桶时同步补 statsBucketTitle 与 statsBucketItems 的分支。
 */
export type StatsBucketRef =
  | { kind: 'all' }
  | { kind: 'status'; status: PendingStatus }
  | { kind: 'waiting' }
  | { kind: 'skippedIgnored' }
  | { kind: 'attention'; key: 'held' | 'delivered' }
  | { kind: 'funnel'; key: 'replied' | 'interview' }
  | { kind: 'decision'; key: Decision }
  | { kind: 'scoreBand'; key: 'high' | 'mid' | 'low' | 'none' }
  | { kind: 'fit'; key: FitLevel }
  | { kind: 'progress'; key: ProgressStage | 'unknown' }
  | { kind: 'platform'; key: JobPlatform }
  | { kind: 'direction'; key: string }
  | { kind: 'company'; key: string }
  | { kind: 'city'; key: string }
  | { kind: 'attrFit'; key: string }
  | { kind: 'attrPlatform'; key: string };

const SCORE_BAND_LABEL: Record<'high' | 'mid' | 'low' | 'none', string> = {
  high: '高（70 及以上）',
  mid: '中（40-69）',
  low: '低（40 以下）',
  none: '未分析',
};

/** 桶的展示名（抽屉标题用）：「已投递」「按平台：BOSS直聘」这类 */
export function statsBucketTitle(ref: StatsBucketRef): string {
  switch (ref.kind) {
    case 'all': return '范围内全部岗位';
    case 'status': return STATS_STATUS_META.find((m) => m.key === ref.status)?.label || ref.status;
    case 'waiting': return '待处理';
    case 'skippedIgnored': return '跳过 / 忽略';
    case 'attention': return ref.key === 'held' ? '关注暂存' : '关注已投';
    case 'funnel': return ref.key === 'replied' ? '已回复' : '约面 / 面试 / Offer';
    case 'decision': return STATS_DECISION_META[ref.key]?.label || ref.key;
    case 'scoreBand': return `匹配分 ${SCORE_BAND_LABEL[ref.key]}`;
    case 'fit': return STATS_FIT_LEVEL_META.find((m) => m.key === ref.key)?.label || ref.key;
    case 'progress': return ref.key === 'unknown' ? '未标记进展' : `进展：${progressStageLabel(ref.key)}`;
    case 'platform': return `平台：${platformLabel(ref.key)}`;
    case 'direction': return `方向：${ref.key}`;
    case 'company': return `公司：${ref.key}`;
    case 'city': return `城市：${ref.key}`;
    case 'attrFit': return `已投递 · ${STATS_FIT_LEVEL_META.find((m) => m.key === ref.key)?.label || ref.key}`;
    case 'attrPlatform': return `已投递 · ${platformLabel(ref.key as JobPlatform)}`;
  }
}

/** 与聚合循环逐条对应：这里的每个判定都必须能在 buildStatsSnapshot 的累加处找到同款 */
export function statsBucketItems(
  pending: PendingItem[],
  snapshot: StatsSnapshot,
  taskRuns: TaskRun[],
  ref: StatsBucketRef
): PendingItem[] {
  const inScope = pending.filter((p) => isItemInStatsScope(p, snapshot));
  // runId → 方向名（与聚合循环同口径：缺失归「未归属方向」）
  const runDirection = new Map<string, string>();
  taskRuns.forEach((r) => {
    if (r?.id) runDirection.set(String(r.id), String(r.directionName || '').trim() || '未归属方向');
  });
  const isInterview = (p: PendingItem): boolean => {
    const stage = normalizeProgressStage(p.progressStage);
    return stage === 'interview_scheduled' || stage === 'interviewed' || stage === 'offer';
  };
  switch (ref.kind) {
    case 'all': return inScope;
    case 'status': return inScope.filter((p) => statsStatusOf(p) === ref.status);
    case 'waiting': return inScope.filter((p) => WAITING_STATUSES.includes(statsStatusOf(p)));
    case 'skippedIgnored': return inScope.filter((p) => ['skipped', 'ignored'].includes(statsStatusOf(p)));
    case 'attention':
      return ref.key === 'held'
        ? inScope.filter((p) => statsStatusOf(p) === 'watchlisted')
        : inScope.filter((p) => statsStatusOf(p) === 'sent' && Boolean(p.watchlistedAt));
    case 'funnel':
      return ref.key === 'replied' ? inScope.filter((p) => Boolean(p.replySentAt)) : inScope.filter(isInterview);
    case 'decision': return inScope.filter((p) => p.analysis?.decision === ref.key);
    case 'scoreBand': return inScope.filter((p) => statsScoreBandOf(p) === ref.key);
    case 'fit': return inScope.filter((p) => statsFitOf(p) === ref.key);
    case 'progress':
      return ref.key === 'unknown'
        ? inScope.filter((p) => !normalizeProgressStage(p.progressStage))
        : inScope.filter((p) => normalizeProgressStage(p.progressStage) === ref.key);
    case 'platform': return inScope.filter((p) => (p.job?.platform || 'boss') === ref.key);
    case 'direction':
      return inScope.filter((p) => (p.runId ? runDirection.get(String(p.runId)) || '未归属方向' : '未归属方向') === ref.key);
    case 'company': return inScope.filter((p) => cleanCompanyName(p.job?.company) === ref.key);
    case 'city': return inScope.filter((p) => String(p.job?.location || '').trim() === ref.key);
    case 'attrFit': return inScope.filter((p) => statsStatusOf(p) === 'sent' && statsFitOf(p) === ref.key);
    case 'attrPlatform': return inScope.filter((p) => statsStatusOf(p) === 'sent' && (p.job?.platform || 'boss') === ref.key);
  }
}
