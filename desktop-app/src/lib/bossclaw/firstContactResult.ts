import { camoufoxClosedVerdict, type CamoufoxSendResult } from './camoufox';
import type { LivenessVerdict } from './liveness';
import { parseReviewReason, type ReviewReason } from './reviewReason';

export type FirstContactResult =
  | { kind: 'sent'; attachmentWarnings: string[] }
  | { kind: 'already_contacted'; message: string }
  | { kind: 'manual_reply'; message: string }
  | { kind: 'external'; message: string }
  | { kind: 'closed'; verdict: LivenessVerdict }
  | { kind: 'failed'; message: string; retryable: boolean; riskBlocked: boolean; code?: number }
  | { kind: 'needs_review'; message: string; reason: ReviewReason; code?: number; riskBlocked?: boolean };

/** 只解释发送协议，不从「继续沟通」等页面文案推断发送结果。 */
export function resolveFirstContactResult(result: CamoufoxSendResult, platform: string): FirstContactResult {
  const message = result.message || result.error || '首次投递未完成';
  const code = result.code;
  if (result.outcome === 'sent' && result.textConfirmed === true && result.sent === true) {
    const attachmentWarnings = Array.isArray(result.attachmentWarnings)
      ? result.attachmentWarnings.filter((warning): warning is string => typeof warning === 'string' && Boolean(warning.trim()))
      : [];
    if (!result.ok && !attachmentWarnings.length) attachmentWarnings.push(message);
    return { kind: 'sent', attachmentWarnings };
  }
  const riskBlocked = code === 32 || code === 35 || code === 36 || code === 602 || result.conflict === true;
  if (result.needsReview || result.outcome === 'needs_review' || code === 501) {
    return { kind: 'needs_review', message, reason: parseReviewReason(result.reviewReason), code, riskBlocked };
  }
  if (riskBlocked) return { kind: 'failed', message, code, riskBlocked: true, retryable: false };
  if (result.external === true || code === 600 || result.outcome === 'external') return { kind: 'external', message };
  if (result.outcome === 'manual_reply') return { kind: 'manual_reply', message };
  if (result.outcome === 'already_contacted') return { kind: 'already_contacted', message };
  if (platform !== 'boss' && /-already$/.test(result.method || '')) {
    return { kind: 'already_contacted', message: '此前已投递，不重复发送首次招呼' };
  }
  if (platform !== 'boss' && result.ok && result.sent === true) {
    return { kind: 'sent', attachmentWarnings: result.attachmentWarnings || [] };
  }
  if (result.sent || result.outcome === 'sent') {
    return { kind: 'needs_review', message: '发送结果缺少本次文字确认，请人工核对，禁止自动重发', reason: 'no_bubble' };
  }
  const closed = platform === 'boss' ? camoufoxClosedVerdict(result) : null;
  if (closed) return { kind: 'closed', verdict: closed };
  // 新客户端连到旧桥、请求中断或协议不完整时，不能假定对方没有收到消息。
  if (platform === 'boss' && result.outcome !== 'failed' && ![31, 37, 38, 400, 404].includes(code ?? -1)) {
    return { kind: 'needs_review', message: `${message}（发送桥未返回明确的首次投递结果，请人工核对）`, reason: 'no_bubble' };
  }
  return { kind: 'failed', message, code, riskBlocked: false, retryable: result.retryable !== false };
}
