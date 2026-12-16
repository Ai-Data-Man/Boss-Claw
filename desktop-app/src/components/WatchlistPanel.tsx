import { useState } from 'react';
import { Button, Card, Empty, Modal, Tag, Typography, message } from 'antd';
import { DeleteOutlined, DownOutlined, EyeOutlined, StarFilled } from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { cleanTitle, formatMetaLine } from '@/lib/bossclaw/jobDisplay';
import type { JobMeta, PendingItem } from '@/lib/bossclaw/types';
import GreetingEditor from './GreetingEditor';
import PlatformChip from './PlatformChip';

interface Props {
  items?: PendingItem[];
  onOpen: (job: JobMeta) => void;
}

export default function WatchlistPanel({ items, onOpen }: Props) {
  const pending = useDataStore((s) => s.pending);
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const held = (items || pending).filter((p) => p.status === 'watchlisted');
  const visible = showAll ? held : held.slice(0, 5);
  const release = (id: string, target: 'pending' | 'approved_queue') => {
    const run = () => {
      const result = useDataStore.getState().releaseWatchlisted(id, target);
      if (result.ok) message.success(result.message);
      else message.warning(result.message);
    };
    if (target === 'pending') { run(); return; }
    Modal.confirm({
      title: '将这个关注岗位加入投递队列？',
      content: '加入后，正在运行或下一次定时启动的投递任务就可能发送招呼语。仍会遵守每日上限和安全限制。',
      okText: '确认加入队列', cancelText: '取消', onOk: run,
    });
  };
  const remove = (p: PendingItem) => Modal.confirm({
    title: `移除关注暂存「${cleanTitle(p.job?.title)}」？`,
    content: '仅删除这条本地记录，之后再次采集到相同岗位时可以重新收集。不会删除其他岗位。',
    okText: '确认移除', cancelText: '取消', okButtonProps: { danger: true },
    onOk: () => {
      const result = useDataStore.getState().removeWatchlisted(p.id);
      if (result.ok) message.success(result.message);
      else message.warning(result.message);
    },
  });

  return (
    <section className="watchlist-section" aria-label="关注暂存">
      <Card size="small" className="watchlist-panel" title={
        <button type="button" className="watchlist-heading" aria-expanded={!collapsed} onClick={() => setCollapsed((v) => !v)}>
          <StarFilled className="watchlist-star" />
          <span>关注暂存</span><Tag>{held.length}</Tag>
          <DownOutlined style={{ marginLeft: 'auto', transform: collapsed ? 'rotate(-90deg)' : undefined }} />
        </button>
      }>
        {!collapsed && <>
          <Typography.Paragraph type="secondary" className="watchlist-description">
            这里只保存，不参与批量确认和自动投递。决定投递时，再明确加入队列。
          </Typography.Paragraph>
          {!held.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有暂存岗位，可在采集结果卡片上点“特别关注”" /> : visible.map((p) => (
            <article key={p.id} className="watchlist-job" data-watchlist-id={p.id}>
              <div className="watchlist-job-title"><PlatformChip platform={p.job?.platform} compact /><strong>{cleanTitle(p.job?.title, p.job?.salary)}</strong></div>
              <div className="watchlist-job-meta">{formatMetaLine(p.job?.company, p.job?.location, p.job?.salary)}</div>
              <Tag color="gold">暂不投递</Tag>
              <details className="watchlist-job-detail">
                <summary>岗位详情与招呼语</summary>
                <p>{String(p.job?.description || p.job?.cardText || '尚未采集到岗位正文')}</p>
                <GreetingEditor value={p.deliveryGreeting || p.analysis?.greeting || ''} onCommit={(value) => useDataStore.getState().updatePending(p.id, { deliveryGreeting: value })} />
              </details>
              <div className="watchlist-actions">
                <Button size="small" icon={<EyeOutlined />} onClick={() => onOpen(p.job)}>查看详情</Button>
                <div className="watchlist-protected-actions" data-agent-protected>
                  <Button size="small" type="primary" onClick={() => release(p.id, 'approved_queue')}>加入投递队列</Button>
                  <Button size="small" onClick={() => release(p.id, 'pending')}>移回待确认</Button>
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={() => remove(p)}>移除记录</Button>
                </div>
              </div>
            </article>
          ))}
          {held.length > 5 && <Button type="link" size="small" onClick={() => setShowAll((v) => !v)}>{showAll ? '收起其余岗位' : `展开其余 ${held.length - 5} 个关注岗位`}</Button>}
        </>}
      </Card>
    </section>
  );
}
