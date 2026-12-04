// src/lib/bossclaw/conversationRepo.ts —— 跟聊会话记录渲染层封装（外部 Agent 接管，2026-12）
// ---------------------------------------------------------------------------
// 职责：把两条跟聊路径的写入调用转成 IPC（不阻塞调用方、失败只记 warn 日志）；
// 提供 storage 键表登记用的常量与导出快照入口；清空挂起仿 queueRepo（F46）。
// 会话键归一化与主进程 conversationKeyOf 同一规则（回归脚本断言两侧一致）。

import { electronApi } from '@/lib/electronApi';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { markPersistDirty } from '@/lib/persistSafe';

/** 存储键表登记用（storage.ts 虚拟键：导出/导入/清空三项都开） */
export const CONVERSATION_STORE_KEY = 'bossclaw-conversations';

/** 会话键：平台 + 会话名 + 公司 归一（去空白、转小写）——与主进程 conversationKeyOf 同一规则 */
export function conversationKeyOf(platform: string, conversation: string, company: string): string {
  const norm = (v: string) => String(v ?? '').replace(/\s+/g, '').toLowerCase();
  return `${norm(platform)}|${norm(conversation)}|${norm(company)}`;
}

/** 会话记录引用：键 + 岗位关联（写入历史与事件统一由它定位会话文件） */
export interface ConversationRef {
  key: string;
  platform: string;
  conversation: string;
  company: string;
  jobTitle?: string;
  pendingId?: string;
  platformJobId?: string;
}

export function conversationRefOf(input: {
  platform: string;
  conversation: string;
  company: string;
  jobTitle?: string;
  pendingId?: string;
  platformJobId?: string;
}): ConversationRef {
  const key = conversationKeyOf(input.platform, input.conversation, input.company);
  return { key, platform: input.platform, conversation: input.conversation, company: input.company, jobTitle: input.jobTitle, pendingId: input.pendingId, platformJobId: input.platformJobId };
}

/** 会话事件（写入侧；来源在生成开始时由路由算得并随结果返回——不可用/作废同样带来源） */
export interface ConversationEventInput {
  type: 'replied' | 'send_failed' | 'unreplied' | 'hr_rejected' | 'no_reply' | 'invalidated';
  source: 'key' | 'external' | 'local';
  text?: string;
  hrText?: string;
  reason?: string;
  confirm?: string;
  attemptId?: string;
}

export interface ConversationMessageInput {
  from: 'hr' | 'me';
  text: string;
  sys?: boolean;
}

// ===== 不阻塞调用方的写入（内部排队；失败记 warn 日志，不影响回复流程，I9）=====
// 写链尾 Promise（快照 / 导入 / 清空都要先排空**渲染层**写链再动 IPC——主进程排空自己的链
// 不能替代渲染层排空：已排队未发出的 append 会在快照/导入之后才落到主进程，code review #7）。

let writeChainTail: Promise<unknown> = Promise.resolve();

function enqueueWrite(job: () => Promise<unknown>): Promise<void> {
  const next = writeChainTail.catch(() => undefined);
  // job 执行时重查挂起（code review #7）：清空只清队列数组不会取消已注册的 .then(job)——
  // 闭包执行时必须再看一次标志，否则清空后旧写入仍会发出
  const task = next.then(() => (suspendWrites ? undefined : job()));
  writeChainTail = task.catch(() => undefined);
  return task.then(() => undefined);
}

/** 排空渲染层写链（等待已排队的 append 全部发出或跳过） */
function drainWrites(): Promise<void> {
  return writeChainTail.then(() => undefined, () => undefined);
}

function warn(msg: string, error: unknown) {
  try {
    useRuntimeLogsStore.getState().addLog('warn', `${msg}：${String((error as { message?: string })?.message || error)}`);
  } catch { /* 日志失败不影响主流程 */ }
}

/** IPC append 的统一收口（code review #14）：主进程磁盘错误按契约返回 {ok:false,error} 而不是
 *  rejection——只 catch rejection 会让永久挂起、磁盘失败对用户不可见。成功才打备份脏标记（#8）。 */
async function appendViaIpc(input: Record<string, unknown>, failMsg: string): Promise<void> {
  try {
    const r = await electronApi.conversation.append(input);
    if (!r || r.ok === false) {
      warn(failMsg, new Error(String(r?.error || '未知错误')));
      return;
    }
    // 备份快路径按写代数跳过：会话键不是 persist 键，写入成功后必须显式打点，
    // 否则只有会话变化时前三轮心跳都会跳过（#8）
    markPersistDirty(CONVERSATION_STORE_KEY);
  } catch (e) {
    warn(failMsg, e);
  }
}

/** 追加一批会话消息（窗口头定位与来源绑定在主进程执行）。挂起态直接返回。 */
export function recordConversationHistory(ref: ConversationRef, history: ConversationMessageInput[]): Promise<void> {
  if (suspendWrites) return Promise.resolve();
  return enqueueWrite(() => appendViaIpc({
    platform: ref.platform,
    conversation: ref.conversation,
    company: ref.company,
    jobTitle: ref.jobTitle,
    pendingId: ref.pendingId,
    platformJobId: ref.platformJobId,
    messages: history,
  }, '会话记录追加失败'));
}

/** 写一条会话事件（replied 在发送确认成功时写；unreplied/invalidated 等见 7.3.4）。挂起态直接返回。 */
export function recordConversationEvent(ref: ConversationRef, event: ConversationEventInput): Promise<void> {
  if (suspendWrites) return Promise.resolve();
  return enqueueWrite(() => appendViaIpc({
    platform: ref.platform,
    conversation: ref.conversation,
    company: ref.company,
    jobTitle: ref.jobTitle,
    pendingId: ref.pendingId,
    platformJobId: ref.platformJobId,
    event,
  }, '会话事件写入失败'));
}

// ===== 读 / 导出 / 导入 / 清空 =====

export interface ConversationListResult {
  ok: boolean;
  total: number;
  conversations: Array<{
    key: string; platform: string; conversation: string; company: string;
    jobTitle?: string; pendingId?: string; messageCount: number;
    lastFrom?: string; lastText?: string; updatedAt?: number;
  }>;
  error?: string;
}

/** 会话读取结果（正文分页；ok=false 时 error 说明原因） */
export interface ConversationReadResult {
  ok: boolean;
  error?: string;
  conversation?: {
    key: string;
    conversation?: string;
    company?: string;
    messages?: Array<{ from: 'hr' | 'me'; text: string; sys?: boolean; at?: number; source?: string }>;
    totalMessages?: number;
    hasMore?: boolean;
  };
}

export function listConversations(opts: { limit?: number; offset?: number } = {}): Promise<ConversationListResult> {
  return electronApi.conversation.list(opts);
}

export function readConversation(opts: { key: string; cursor?: number; limit?: number }): Promise<ConversationReadResult> {
  return electronApi.conversation.read(opts);
}

/**
 * 会话快照（导出与备份共用）：先排空**渲染层**写链（等已排队的 append 发出，code review #7），
 * 再经 IPC 让主进程排空自己的写链后导出。失败或跳过损坏文件时如实返回（跳过 > 0 由调用方决定不写备份）。
 */
export async function getConversationSnapshotText(): Promise<{ text: string; skipped: number }> {
  await drainWrites();
  const r = await electronApi.conversation.export();
  if (!r || !r.ok) throw new Error(String(r?.error || '会话快照导出失败'));
  return { text: String(r.text || ''), skipped: Number(r.skipped) || 0 };
}

/** 导入（整体替换）：先排空渲染层写链再进入主进程链（#7——否则导入后旧追加仍会落盘）。 */
export async function importConversationData(text: string): Promise<{ ok: boolean; count?: number; error?: string }> {
  await drainWrites();
  return electronApi.conversation.import(text);
}

// ===== 清空挂起（仿 queueRepo.ts:390-409，F46）=====
// 「清空全部数据」执行中常驻监听可能仍在运行：挂起后到界面重载之前不再有任何写入进 IPC，
// 否则旧数据会被写回。重载后模块重建，挂起态自然复位。

let suspendWrites = false;

export async function clearConversationStore(): Promise<{ ok: boolean }> {
  // 在任何 await 之前置挂起标志（enqueueWrite 的 job 执行时还会重查——已注册的 .then(job)
  // 不会被清数组取消，code review #7）
  suspendWrites = true;
  // 先排空渲染层写链（已排队未发出的写入：job 执行时见挂起标志即跳过），再让主进程清空
  await drainWrites();
  const r = await electronApi.conversation.clear();
  return { ok: Boolean(r?.ok) };
}
