import type { PendingItem } from './types';

export type WatchlistResult = { ok: boolean; message: string };

const HOLDABLE = new Set<PendingItem['status']>(['pending', 'approved', 'approved_queue', 'opened', 'failed']);

/** 暂存不是撤回发送。发送过或结果不明的岗位必须先核对，不改写其历史。 */
export function watchlistBlockReason(item: PendingItem | undefined, claimed = false): string | null {
  if (!item) return '岗位不存在';
  if (claimed) return '该岗位正在处理中，请等当前操作结束后再暂存';
  if (item.needsReview) return '发送结果待人工核对，不能移入关注暂存';
  if (item.riskBlocked) return '该岗位触发过安全限制，请先人工核对';
  if (item.status === 'sent' || item.sentAt || item.replySentAt) return '已发送的岗位请使用原有星标，不移回关注暂存';
  if (item.status !== 'watchlisted' && !HOLDABLE.has(item.status)) return '该状态不支持直接暂存，请先恢复为待确认';
  return null;
}

/** 通用更新可补充元数据，但不能替代用户明确的暂存放行动作。 */
export function protectWatchlistedPatch(item: PendingItem, patch: Partial<PendingItem>): Partial<PendingItem> {
  if (item.status !== 'watchlisted') {
    return patch.status === 'watchlisted' ? { ...patch, status: item.status } : patch;
  }
  const { status: _status, approvedAt: _approved, sentAt: _sent, replySentAt: _reply, ...metadata } = patch;
  return { ...metadata, status: 'watchlisted' };
}

/** 旧页面提交整表快照时，保留当前暂存条目，避免批量操作把它覆盖或漏掉。 */
export function preserveWatchlisted(current: PendingItem[], next: PendingItem[]): PendingItem[] {
  const held = new Map(current.filter((p) => p.status === 'watchlisted').map((p) => [p.id, p]));
  const currentById = new Map(current.map((p) => [p.id, p]));
  const result = next.filter((p) => p.status !== 'watchlisted' || currentById.has(p.id)).map((p) => {
    if (held.has(p.id)) {
      const previous = held.get(p.id)!;
      return { ...previous, ...protectWatchlistedPatch(previous, p) };
    }
    const previous = currentById.get(p.id);
    if (previous && p.status === 'watchlisted') return previous;
    return p;
  });
  const present = new Set(result.map((p) => p.id));
  for (const [id, p] of held) if (!present.has(id)) result.push(p);
  return result;
}
