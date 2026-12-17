// 统计页「点开看明细」抽屉：把页面上某个计数背后的岗位列出来。
//
// 为什么单独成组件：页面上每个计数都对应 statsAggregate 里的一个桶（StatsBucketRef），
// 列表由 statsBucketItems 按与汇总完全相同的判定算出 —— 抽屉只负责展示，
// 不自己再数一遍，避免「卡片写 31、点开只有 17」这类汇总与明细对不上。
// 「查看详情」走与任务进度页相同的引擎路由：隐身引擎直连查看，失败只提示不换引擎。
import { Button, Drawer, Empty, Tag } from 'antd';
import { EyeOutlined } from '@ant-design/icons';
import type { JobPlatform, PendingItem } from '@/lib/bossclaw/types';
import { STATS_AXIS_META, STATS_STATUS_META, formatDateTime, formatScore } from '@/lib/bossclaw/statsAggregate';
import { cleanCompanyName, cleanSalary, cleanTitle } from '@/lib/bossclaw/jobDisplay';
import { platformLabel } from '@/lib/bossclaw/platforms';
import { camoufoxView } from '@/lib/bossclaw/camoufox';
import { viewChannelFor } from '@/lib/bossclaw/engineRouting';
import { message } from 'antd';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useAppStore } from '@/store/useAppStore';

/** 一次最多渲染的条数：桶可能有上千条，抽屉里全量渲染会卡；超出部分提示去导出完整清单 */
export const DRILL_RENDER_LIMIT = 300;

export default function StatsDrillDrawer({
  title,
  items,
  axis,
  onClose,
}: {
  title: string;
  /** 已按当前选岗依据从新到旧排好序的岗位 */
  items: PendingItem[];
  axis: 'created' | 'sent';
  onClose: () => void;
}) {
  const shown = items.slice(0, DRILL_RENDER_LIMIT);
  const openJob = (job?: PendingItem['job']) => {
    const url = String(job?.url || '').trim();
    if (!url) return;
    const cfg = useSettingsStore.getState().config;
    if (viewChannelFor(cfg) === 'stealth') {
      void camoufoxView(url, String(job?.platform || 'boss'), cfg.camoufox?.os)
        .then((r) => { if (!r.ok) message.warning(`隐身查看失败（${r.error || '未知原因'}）`); });
      return;
    }
    useAppStore.getState().requestJobView({ url, title: String(job?.title || ''), platform: (job?.platform || 'boss') as JobPlatform });
  };

  return (
    <Drawer
      open
      placement="right"
      width={580}
      onClose={onClose}
      className="stats-drill"
      title={
        <span className="stats-drill-title">
          {title}
          <span className="stats-drill-count">{items.length} 个岗位</span>
        </span>
      }
    >
      <p className="stats-drill-hint">
        按{STATS_AXIS_META[axis].label.replace('按', '')}从新到旧排列；列表与页面数字出自同一判定。
      </p>
      {items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前统计范围内没有岗位" />
      ) : (
        <div className="stats-drill-list">
          {shown.map((p) => {
            const meta = STATS_STATUS_META.find((m) => m.key === p.status);
            const score = typeof p.analysis?.score === 'number' && Number.isFinite(p.analysis.score) ? p.analysis.score : null;
            return (
              <article className="stats-drill-item" key={p.id} data-drill-id={p.id}>
                <div className="stats-drill-item__head">
                  <span className="stats-drill-item__title" title={String(p.job?.title || '')}>
                    {cleanTitle(p.job?.title, p.job?.salary) || '（无标题）'}
                  </span>
                  {meta ? <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag> : <Tag style={{ marginInlineEnd: 0 }}>{p.status}</Tag>}
                </div>
                <div className="stats-drill-item__meta">
                  {[
                    platformLabel((p.job?.platform || 'boss') as JobPlatform),
                    cleanCompanyName(p.job?.company) || '公司未知',
                    String(p.job?.location || '').trim() || '地点未知',
                    cleanSalary(p.job?.salary) || '薪资未知',
                  ].join(' · ')}
                </div>
                <div className="stats-drill-item__foot">
                  <span className="stats-drill-item__times">
                    加入 {p.createdAt ? formatDateTime(p.createdAt) : '—'}
                    {p.sentAt ? ` · 投递 ${formatDateTime(p.sentAt)}` : ''}
                    {score !== null ? ` · 匹配分 ${formatScore(score)}` : ''}
                  </span>
                  <Button size="small" icon={<EyeOutlined />} onClick={() => openJob(p.job)}>查看详情</Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {items.length > DRILL_RENDER_LIMIT && (
        <p className="stats-drill-hint">
          仅显示前 {DRILL_RENDER_LIMIT} 条（共 {items.length} 条）；完整清单请用「导出 → 岗位明细 CSV」。
        </p>
      )}
    </Drawer>
  );
}
