// 任务进度页「岗位记录列表」的过滤纯逻辑层。
//
// 为什么单独成模块：这里的两个历史缺陷都是「静默失效」型——
//   ① 状态 Tab 下 `return p.status === filter` 提前返回，城市/重点关注过滤整段被短路
//      （现场症状：已投递 Tab 选「远程」，列表仍是 50 个武汉岗）；
//   ② 远程归档只喂标题+地点，而远程岗的 location 是公司注册地、信号在卡片文本 / JD 正文
//      （remoteJobs.ts 的既定口径），导致远程岗混进注册地城市、「远程」档过滤不出来。
// 纯函数抽出后 `remote-jobs-regression.mjs` 可直接断言，不再依赖手点验证。
import type { JobMeta, PendingItem, PendingStatus } from './types';
import { isRemoteWork } from './remoteJobs';

export function isHiddenStatus(status: string): boolean {
  return status === 'ignored' || status === 'skipped';
}

/** 城市归档：远程办公岗（标题/卡片/JD/地点任一命中 remoteJobs 口径）归「远程」档；
 *  其余取 location 首段（·/空格 之前的城市名），同城市不同区不分裂；空地点归「未标注」。 */
export function cityOfJob(job?: Partial<JobMeta> | null): string {
  const j = job || {};
  if (isRemoteWork(j.title || '', j.cardText || '', j.description || '', j.location || '')) return '远程';
  const loc = String(j.location || '').trim();
  if (!loc) return '未标注';
  return loc.split(/[·\s]/)[0].trim() || '未标注';
}

export interface TasksListFilterOpts {
  /** 状态 Tab；'all' = 全部 */
  filter: 'all' | PendingStatus;
  /** 「显示已忽略 / 已跳过」 */
  showIgnored: boolean;
  /** 城市档位（cityOfJob 的产出，如 远程 / 武汉 / 未标注）；空 = 不限 */
  cityFilter?: string;
  /** 只看重点关注（starred） */
  onlyStarred?: boolean;
}

/**
 * 单条岗位在任务进度列表是否可见。
 * 状态 Tab 与「全部」各自先做状态维度的筛选，**城市 / 重点关注在这之后叠加**——
 * 任何 Tab 下两者都必须生效（缺陷 ① 的口径）。
 */
export function passesTasksFilter(p: PendingItem, opts: TasksListFilterOpts): boolean {
  if (p.status === 'watchlisted') return false; // 关注暂存只在独立区展示，不进普通列表
  if (opts.filter !== 'all') {
    if (p.status !== opts.filter) return false;
  } else {
    // 「全部」只展示尚未投递的岗位（sent 是终态，走「已投递」Tab 单独查看）
    if (p.status === 'sent') return false;
    if (!opts.showIgnored && isHiddenStatus(p.status)) return false;
  }
  if (opts.cityFilter && cityOfJob(p.job) !== opts.cityFilter) return false;
  if (opts.onlyStarred && !p.starred) return false;
  return true;
}
