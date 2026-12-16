// 打招呼语（求职信）提示词来源优先级：① skill（greetings 技能，含用户自定义技能）→ ② 简历中心输入框内容 → ③ 本地规则。
// 统一用于工作台岗位分析 / 简历中心 JD 预览 / 定制简历求职信（见 prompts.ts 的 DEFAULT_ANALYZE_GREETING_INSTRUCTIONS 注释）。
// 安全不变量（对齐 AGENTS.md 2.1）：所有提示词与招呼语必须使用求职者第一人称口吻，
// 仅引用真实简历事实；禁止承诺薪资、到岗时间、面试时间或不存在的能力/经历。
import type { AppConfig, Profile, JobAnalysis } from './types';
import { callModel } from './llm';
import { resolveContextBudget } from './contextBudget';
import { prepareContextText } from './oversizedContext';
import { currentAiRoute } from './aiRoute';
import { agentModeEpoch, type AgentAnswerJobRef } from './agentAnswer';

/** 打招呼语目标字数（字符数，含标点）：生成目标约 150 字。 */
export const GREETING_TARGET_CHARS = 150;
/** 打招呼语硬上限（字符数，含标点）：不得超过 250 字（2026-10-04 用户拍板口径）。 */
export const GREETING_MAX_CHARS = 250;
/** 打招呼语合格下限（字符数）：低于此值信息量不足，触发再生成。 */
export const GREETING_MIN_CHARS = 120;
/** 打招呼语「长度不符合 → 再生成」的最大重试次数（到达后仅做最终安全兜底）。 */
export const GREETING_MAX_RETRY = 3;
/** 归一化截断上限（比常规硬上限更紧）：用于多来源文本合并等需要更保守的场景（normalizeGreetingText）。 */
export const GREETING_NORMALIZE_MAX_CHARS = 160;
/**
 * 提示词统一引用口径：供各提示词插值，避免「提示词写的字数与校验字数互相拆台」。
 * 统一口径 = 全文 120-250 字（建议约 150 字）；上限 250 为硬上限（用户拍板，此前被误收敛为 200）。
 * 需要同步的位置：prompts.ts / skills.ts / jobAssistant.ts / 5 个 SKILL.md。
 */
export const GREETING_LENGTH_RULE = `全文 ${GREETING_MIN_CHARS}-${GREETING_MAX_CHARS} 字（含标点，建议约 ${GREETING_TARGET_CHARS} 字），单行不换行`;

/** 长度判定：打招呼语是否落在合格区间（≥下限 且 ≤上限，含目标 150 字）。不在这里硬截断。 */
export function isGreetingLengthOk(len: number): boolean {
  return len >= GREETING_MIN_CHARS && len <= GREETING_MAX_CHARS;
}

/**
 * 单行化 + 智能截断（打招呼语 / 求职信 / AI 跟聊回复共用）。
 * 先压成单行（BOSS 聊天框按 Enter 发送，多行会导致只发前半句）；
 * 超长时按「句末标点 → 逗号/顿号 → 硬切」三级回退截断，
 * 避免出现「我对贵公司 A」这类截在半个词 / 半句话中间的残句
 * （此前是裸 slice(0,220)，用户实测即被切在句子中间）。
 */
export function clampGreetingText(text: string, maxChars: number = GREETING_MAX_CHARS): string {
  const oneLine = String(text || '').trim().replace(/\s+/g, ' ');
  if (oneLine.length <= maxChars) return oneLine;
  const head = oneLine.slice(0, maxChars);
  const brk = (chars: string[]) => Math.max(...chars.map((c) => head.lastIndexOf(c)));
  // 句末标点（。！？；）与句内分隔（，）
  const sentenceIdx = brk(['。', '！', '？', '；', '!', '?', ';']);
  const clauseIdx = brk(['，', ',']);
  const cutAt = (idx: number) => `${head.slice(0, idx).trimEnd()}。`;
  // ① 句末标点落在预算后段（≥60%）：直接保留到该句末尾，信息量足够
  if (sentenceIdx >= 8 && sentenceIdx >= maxChars * 0.6) return head.slice(0, sentenceIdx + 1);
  // ② 句末标点太靠前（如「开头锚点句。」+ 一个超长第二句会把其余内容全丢掉）：
  //    退到最后一个逗号处补齐句号，尽量保住「身份 + 最相关亮点」这两个必要元素
  if (clauseIdx >= 8 && clauseIdx > sentenceIdx) return cutAt(clauseIdx);
  // ③ 只剩句末标点可用
  if (sentenceIdx >= 8) return head.slice(0, sentenceIdx + 1);
  // ④ 一个标点都没有（极端情况）：只能硬切
  return head;
}

export function normalizeGreetingText(text: string): string {
  // 具名归一化上限（比常规截断更紧，语义见 GREETING_NORMALIZE_MAX_CHARS）
  return clampGreetingText(text, GREETING_NORMALIZE_MAX_CHARS);
}

// =====「AI 跟聊」回复 =====
// 对齐 AI-BossJob Core.aiReply / generatePersonalizedReply，并移植觅星小臣 / ghost-job 的做法：
//   ① 带最近 N 条「完整聊天记录」生成回复，避免答非所问、重复寒暄；
//   ② 输出结构化决策 JSON（continue / hr_rejected / declined + send_resume + interview），
//      比关键词匹配更准，也让上层能识别 HR 拒绝 / 索要简历 / 面试邀约。
// 安全不变量（AGENTS.md 2.1）：求职者口吻；只引用简历真实事实；不得承诺薪资/到岗时间/面试时间/不存在的能力。
const REPLY_MIN_LEN = 8;
/** 带给模型的历史消息条数（对齐觅星小臣 AI_CHAT.HISTORY_LIMIT = 20）。 */
export const REPLY_HISTORY_LIMIT = 20;

// 基础指令（不主动承诺薪资/面试/到岗时间等；有沟通信息时由下方分支放开）
const REPLY_SYSTEM_PROMPT_BASE = `你是求职者本人（第一人称），正在与招聘方 HR 线上沟通，回复 HR 发来的最新消息。
安全规则：只能引用简历中的真实事实；不得编造简历中不存在的经历与能力；不得暴露自己是 AI。语气自然口语化、真诚，像真人聊天。`;
// 无「沟通信息」时：不主动承诺薪资、面试/到岗时间或任何未填写的安排（原行为，稳健）
const REPLY_SYSTEM_PROMPT = `${REPLY_SYSTEM_PROMPT_BASE}\n不主动承诺薪资、面试/到岗时间或任何未填写的安排。`;
// 用户提供「沟通信息」时：可引用其中填写的内容（薪资期望、面试/到岗时间等，仅限明确提到的），不编造不在其中的内容
const REPLY_SYSTEM_PROMPT_WITH_TIME = `${REPLY_SYSTEM_PROMPT_BASE}\n可引用用户在「沟通信息」中填写的具体内容（如薪资期望、面试/到岗时间等），仅限该信息中明确提到的内容，不得编造不在其中的内容。`;

/** 结构化决策输出契约（对齐觅星小臣 buildChatDecisionPrompt：填充版样例 + 字段说明 + 回复策略）。 */
const REPLY_DECISION_SPEC = `【任务】阅读聊天记录（从早到晚，最后一条是 HR 刚发的消息），针对它作出判断并回复。只输出一个 JSON 对象，禁止输出任何其他文字、解释或代码块标记，格式：
{"outcome":"continue","reply":"回复正文","send_resume":false,"interview":false}

字段说明：
1. outcome 取值："hr_rejected"=HR 明确拒绝（说不合适 / 已招满 / 暂不考虑等），此时 reply 留空字符串；"declined"=岗位与我的方向明显不符、由我礼貌婉拒（reply 写婉拒的话）；"continue"=其他一切情况。
2. send_resume：HR 索要简历或发来简历请求时为 true（回复发出后系统会自动附带简历）。
3. interview：HR 主动邀请面试，或正在与我确认面试时间 / 地点 / 方式时为 true；仅我方提到面试不算。

reply 正文的固定策略：
- 像真人手机聊天：口语化、15-40 字、一次一句话、不换行；不用「您好」「很高兴」等套话，绝不承认或暗示自己是 AI。
- 严格衔接聊天记录的上下文：HR 已经说过的事不要重复问，我方已经回答过的问题不要重复回答，不要每次都重新自我介绍。
- HR 最新一条是系统提示、表情或无实质内容时，reply 留空字符串。

情商规则（与「不虚构」同级，违反会被人为拦下重写）：
- 先接情绪再说事实：HR 表达顾虑/抱歉/催促时，第一句先回应他的情绪或处境，再给信息，不要直接甩履历。
- 回答必须落在**简历或聊天里真实存在的名称或数字**上（项目名、公司名、技术栈、年限、量级），不写「丰富的经验」「相关能力」这类空话。
- 被拒绝或被质疑时不争辩：可以表达遗憾、问一句是否可以保持联系，但绝不反驳对方的判断、不纠缠、不追问理由超过一句。
- 不重复自我介绍：聊天记录里我方已经说过「我是/我叫/本人」之后，后续回复不再重复身份，直接回答当前问题。
- 不打听与求职无关的私人信息，不使用感叹号堆叠，不发送超过两句话。`;

// 未提供「沟通信息」时拒绝的「承诺/安排」类表述（薪资、面试/到岗时间等）
// 下沉为共享导出，供定制简历（求职信 coverLetter）等链路复用同一张承诺词表。
export const FABRICATED_COMMIT = /薪资.{0,8}(要求|期望|多少|是|给)|期望薪资|实习工资|可到岗|现在(就)?入职|到岗时间|随时到岗|面试时间|可以面试|安排面试/;

/** 文本是否含「无依据的承诺/安排」表述（薪资 / 到岗时间 / 面试时间等） */
export function hasFabricatedCommit(text: string): boolean {
  return FABRICATED_COMMIT.test(String(text || ''));
}

function isAcceptableReply(text: string, allowInfo = false): boolean {
  const raw = String(text || '').trim();
  if (raw.length < REPLY_MIN_LEN) return false;
  // 招聘方口吻 / 承诺性表述一律拒绝（对齐 AGENTS.md 2.1 口吻与承诺红线）
  if (/看到你的简历|你的简历|很匹配我们|匹配我们|欢迎.*沟通|期待你|候选人|我们团队|我们公司|团队主要涉及|你很匹配/.test(raw)) return false;
  // 只有用户填写了「沟通信息」时，才允许回复引用薪资/面试/到岗等安排（否则视为 AI 自行承诺）
  if (!allowInfo && FABRICATED_COMMIT.test(raw)) return false;
  return true;
}

/**
 * 发送前情商自检（可判定的红线，不做风格打分）：
 *   ① 与 HR 争辩的口吻 —— 被质疑/被拒时最容易犯，且必然扣分；
 *   ② 重复自我介绍 —— 聊天里我方已经说过「我是/我叫/本人」，回复又从头介绍一遍。
 * 只拦这两类**确定性错误**；语气好坏交给提示词，不在这里做主观判定。
 */
export const REPLY_ARGUE_PATTERN = /您(可能)?误解|您错了|并不是这样|其实我(才|更)|我觉得您(说|理解)错了|您没看懂/;
export const REPLY_SELF_INTRO_PATTERN = /我是|我叫|本人|自我介绍一下/;

export function checkReplyEtiquette(
  text: string,
  opts: { history?: { fromHr: boolean; text: string }[] } = {},
): { ok: boolean; reason?: string } {
  const t = String(text || '');
  if (!t.trim()) return { ok: true };
  if (REPLY_ARGUE_PATTERN.test(t)) return { ok: false, reason: '与 HR 争辩的口吻（被质疑/被拒也不争论）' };
  const ours = (opts.history || [])
    .filter((m) => m && m.fromHr === false)
    .map((m) => String(m.text || ''))
    .join(' ');
  if (ours && REPLY_SELF_INTRO_PATTERN.test(ours) && REPLY_SELF_INTRO_PATTERN.test(t)) {
    return { ok: false, reason: '重复自我介绍（聊天里已经说过）' };
  }
  return { ok: true };
}

function buildLocalReply(jobTitle: string): string {
  const t = String(jobTitle || '').trim();
  return t
    ? `您好，谢谢您联系我。我想了解更多关于「${t}」岗位的具体工作内容，希望能多沟通，谢谢。`
    : '您好，谢谢您联系我。我想进一步了解岗位的具体工作内容，希望能多沟通，谢谢。';
}

export type ReplyOutcome = 'continue' | 'hr_rejected' | 'declined';

/** 外部接管下「本次生成由谁完成」：生成开始时由路由算得并随结果返回（不可用/作废结果同样带，F58）。 */
export type ReplySource = 'key' | 'external' | 'local';

/** 外部路由未完成有效生成的四类原因（不可用结果的细分）。 */
export type ReplyUnavailableReason = 'offline' | 'timeout' | 'cancelled' | 'invalid';

export interface ReplyResult {
  text: string;
  method: 'ai' | 'local' | 'none' | 'unavailable';
  /** 结构化决策：continue=正常回复；hr_rejected=HR 已明确拒绝（不再回复）；declined=我方礼貌婉拒 */
  outcome: ReplyOutcome;
  /** AI 判断 HR 索要简历 → 发送后附带简历 */
  sendResume: boolean;
  /** AI 判断 HR 邀约面试 */
  interview: boolean;
  warning?: string;
  /** 本次生成的来源（全部出口都有值：key / external / local） */
  source?: ReplySource;
  /** method === 'unavailable' 时的原因 */
  unavailableReason?: ReplyUnavailableReason;
}

interface ReplyDecision {
  outcome: ReplyOutcome;
  reply: string;
  sendResume: boolean;
  interview: boolean;
}

const EMPTY_DECISION: ReplyDecision = { outcome: 'continue', reply: '', sendResume: false, interview: false };

/** 解析 AI 返回的结构化决策；未按 JSON 输出时降级为普通回复（对齐觅星小臣 parseAiDecision）。
 *  入参两种形态（F6）：callModel 在 JSON 模式下返回的是**已解析对象**——此前调用处先 `String()`
 *  把对象变成 "[object Object]"，走「非 JSON：整体当普通回复」降级后，该串能通过口吻校验并被外发给 HR；
 *  对象现在直接取字段。字符串输入（围栏 JSON / 普通文本）的解析不变。 */
export function parseReplyDecision(raw: unknown, opts: { strict?: boolean } = {}): ReplyDecision | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return decisionFromFields(raw as Record<string, unknown>, opts);
  }
  const text0 = String(raw ?? '').trim();
  if (!text0) return null;
  let text = text0;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  // 非 JSON：整体当普通回复（降级，不丢内容）。外部路由的严格模式不走降级（见 decisionFromFields 前注释）
  if (start === -1 || end === -1 || end <= start) {
    if (opts.strict) return null;
    const fallback = normalizeGreetingText(text.replace(/^["'「]|["'」]$/g, ''));
    return fallback ? { ...EMPTY_DECISION, reply: fallback } : null;
  }
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    return decisionFromFields(obj, opts);
  } catch {
    if (opts.strict) return null;
    const fallback = normalizeGreetingText(text.replace(/^["'「]|["'」]$/g, ''));
    return fallback ? { ...EMPTY_DECISION, reply: fallback } : null;
  }
}

/**
 * 从决策对象取字段（对象输入与字符串 JSON.parse 后共用）。
 * strict（外部路由）：outcome 必须是三个合法值之一；reply 必须是字符串（可为空串）；
 * send_resume / interview 若存在必须是布尔——违反返回 null（视为未完成有效生成，不回落通用回复）。
 * 非严格（Key 路由 / 关闭模式）：维持既有宽松口径（字段缺失给安全默认值）。
 * reply 非 null/undefined 且不是字符串 → 两种模式都返回 null（模型没按 schema 输出，按解析失败处理、
 * 由上层回退通用回复；不再 String() 兜底——字符串化的对象/数字当回复外发同样是脏数据）。
 */
function decisionFromFields(obj: Record<string, unknown>, opts: { strict?: boolean } = {}): ReplyDecision | null {
  const rawReply = obj.reply;
  if (rawReply != null && typeof rawReply !== 'string') return null;
  if (opts.strict) {
    if (obj.outcome !== 'continue' && obj.outcome !== 'hr_rejected' && obj.outcome !== 'declined') return null;
    if (typeof rawReply !== 'string') return null;
    if (obj.send_resume != null && typeof obj.send_resume !== 'boolean') return null;
    if (obj.interview != null && typeof obj.interview !== 'boolean') return null;
  }
  const outcome: ReplyOutcome =
    obj.outcome === 'hr_rejected' || obj.outcome === 'declined' ? obj.outcome : 'continue';
  const reply = normalizeGreetingText(rawReply ?? '');
  return { outcome, reply, sendResume: Boolean(obj.send_resume), interview: Boolean(obj.interview) };
}

/**
 * 生成对 HR 最新消息的 AI 跟聊回复。
 * 用 callModel 直连（不缓存：回复与被回复消息强相关、随时间变化）。
 * 带最近 N 条完整聊天记录做多轮上下文，并输出结构化决策（对齐觅星小臣 / ghost-job）。
 * AI 未配置 / 生成失败 / 未通过口吻校验时回退到安全的通用回复；HR 明确拒绝时不回复。
 * 外部接管（2026-12）：路由为 external 时全部生成走代答队列（有无 Key 均然）、严格结构校验、
 * 未完成有效生成返回「不可用」结果（不回落通用回复、不静默换源）；来源与作废按模式代数判定。
 */
export async function generateReply(opts: {
  hrMessage: string;
  /** 会话最近消息（按时序，早→晚）：有则做多轮上下文，无则回退单条 hrMessage */
  chatHistory?: { fromHr: boolean; text: string }[];
  jobTitle?: string;
  resumeText?: string;
  profile?: Profile | null;
  /** 用户填写的沟通信息（薪资期望/面试时间/到岗时间等，自行填写）：有则 AI 回复时引用；无则维持原回复行为 */
  communicationInfo?: string;
  model: AppConfig['model'];
  /** 岗位上下文（外部 Agent 需要知道在跟谁聊什么岗位；两条路径经 buildReplyJobContext 构造） */
  jobContext?: ReplyJobContext;
  /** 代答任务携带的岗位/会话引用（jobRefOfJob 派生；跟聊路径补会话名与队列条目 id） */
  jobRef?: AgentAnswerJobRef;
}): Promise<ReplyResult> {
  const epoch = agentModeEpoch();
  // 路由：模式取设置 store 现值；Key 判定用本次实际使用的模型（F58——两条路径调用时从 store 现取，
  // 批量闭包捕获旧模型的情形由调用方负责每岗现取）
  const route = currentAiRoute('chat-reply', opts.model);
  const source: ReplySource = route === 'key' ? 'key' : route === 'external' ? 'external' : 'local';
  const external = route === 'external';
  const hasKey = Boolean(String(opts.model?.apiKey || '').trim());
  const unavailable = (reason: ReplyUnavailableReason, warning: string): ReplyResult => ({
    text: '', method: 'unavailable', outcome: 'continue', sendResume: false, interview: false,
    source, unavailableReason: reason, warning,
  });
  const localFallback = buildLocalReply(opts.jobTitle || '');
  const localResult = (warning: string): ReplyResult => ({
    text: localFallback, method: 'local', outcome: 'continue', sendResume: false, interview: false, source: 'local', warning,
  });
  const hr = String(opts.hrMessage || '').trim();
  if (!hr) return { text: '', method: 'none', outcome: 'continue', sendResume: false, interview: false, source };
  if (route === 'local') {
    return localResult('AI 尚未配置，本次使用通用回复。');
  }
  const comm = String(opts.communicationInfo || '').trim();
  try {
    const profileBrief = opts.profile
      ? {
          summary: opts.profile.summary,
          skills: opts.profile.facts?.skills,
          experiences: opts.profile.facts?.experiences,
        }
      : null;
    const commBlock = comm ? `\n\n我的沟通信息（可在回复中引用其中的真实内容，如薪资期望/面试/到岗时间等，仅限填写的内容）：\n${comm}` : '';
    const sysPrompt = comm ? REPLY_SYSTEM_PROMPT_WITH_TIME : REPLY_SYSTEM_PROMPT;
    // 简历投入量按「模型窗口 × 用量档位」计算（旧实现固定截 3000 字；口径见 contextBudget.ts）。
    // 超预算时分片提炼为事实要点后合并（见 oversizedContext.ts）：自动沟通是高频链路，
    // 截断会让回复漏掉与 HR 问题最相关的经历，而分片只在真的超窗时才产生额外调用。
    // 外部接管且无 Key 时提炼同走代答队列（全链同源，F58 的 hasKey 取同一份 model）。
    const resumeCtx = (
      await prepareContextText(String(opts.resumeText || ''), opts.model, {
        tokenBudget: resolveContextBudget(opts.model, { outputTokens: 400 }).inputBudgetTokens,
        focus: '与 HR 沟通回复相关的简历真实事实：身份学历、相关实习/项目经历、技能（保留具体名称与数字）',
        cacheScope: 'greetings',
        purpose: '自动沟通-简历上下文',
        route: external && !hasKey ? 'external' : undefined,
        modeEpoch: epoch,
      })
    ).text;
    // 提炼之后比对代数：切换后旧流程的生成不再继续（提炼失败回落不抛错，比对不能省，F40）
    if (agentModeEpoch() !== epoch) {
      return unavailable('cancelled', 'AI 来源模式已切换，本次生成作废。');
    }
    // 多轮上下文：优先用真实聊天记录（最近 N 条），否则回退单条 HR 消息
    const history = (opts.chatHistory && opts.chatHistory.length
      ? opts.chatHistory
      : [{ fromHr: true, text: hr }]
    )
      .filter((m) => String(m?.text || '').trim())
      .slice(-REPLY_HISTORY_LIMIT);
    const historyLines = history.map((m) => `${m.fromHr ? 'HR' : '我'}：${String(m.text).trim()}`).join('\n');
    // 岗位信息段：外部 Agent 不知道公司在问什么岗位、当初发的是哪条招呼语（F28）；Key 模型同样收到
    const jobCtxBlock = formatReplyJobContext(opts.jobContext);
    const user = `应聘岗位：${String(opts.jobTitle || '未知岗位')}
${jobCtxBlock ? `\n${jobCtxBlock}\n` : ''}
【聊天记录（从早到晚，最后一条是 HR 刚发的消息）】
${historyLines}

【我的简历】
${resumeCtx}

【职业画像】
${JSON.stringify(profileBrief || {})}${commBlock}

${REPLY_DECISION_SPEC}`;
    const content = await callModel(
      [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: user },
      ],
      opts.model,
      {
        temperature: 0.6, maxTokens: 2000, jsonMode: true, timeoutMs: 45000,
        purpose: '跟聊回复',
        route: external ? 'external' : undefined,
        jobRef: opts.jobRef,
        modeEpoch: epoch,
      }
    );
    const decision = parseReplyDecision(content, { strict: external });
    if (!decision) {
      // 外部路由：结构无效（空输出/无法解析/字段类型错）= 未完成有效生成，不回落通用回复（5.6 场景二）
      return external
        ? unavailable('invalid', '外部回填无法解析或结构无效，本次未回复。')
        : localResult('AI 决策解析失败，已回退为通用回复。');
    }
    // HR 明确拒绝：不再回复（也不回退通用回复，避免打扰）
    if (decision.outcome === 'hr_rejected') {
      return { text: '', method: 'ai', outcome: 'hr_rejected', sendResume: false, interview: false, source };
    }
    // 无需回复（系统提示 / 表情 / 无实质内容）：按决策 outcome 返回空文本，由上层决定是否记录
    if (!decision.reply) {
      return { text: '', method: 'ai', outcome: decision.outcome, sendResume: decision.sendResume, interview: decision.interview, source };
    }
    // 提供了「沟通信息」时才允许回复引用其中的薪资/面试/到岗等安排（否则仅用简历事实）。
    // 口吻/承诺校验不通过仍走既有校验链回落本地通用回复（含外部路由：这是内容安全闸，不是来源闸）
    if (!isAcceptableReply(decision.reply, Boolean(comm))) {
      return localResult('AI 回复未通过求职者口吻/承诺校验，已回退为通用回复。');
    }
    // 情商自检（与口吻校验同层、同位置）：只拦确定性错误，失败则回退通用回复而不是硬发
    const etiquette = checkReplyEtiquette(decision.reply, { history });
    if (!etiquette.ok) {
      return localResult(`AI 回复未通过情商自检（${etiquette.reason}），已回退为通用回复。`);
    }
    // 返回前再比对一次代数（第二道保险）
    if (agentModeEpoch() !== epoch) {
      return unavailable('cancelled', 'AI 来源模式已切换，本次生成作废。');
    }
    return { text: decision.reply, method: 'ai', outcome: decision.outcome, sendResume: decision.sendResume, interview: decision.interview, source };
  } catch (error: any) {
    if (external) {
      // 外部路由的错误码映射（不静默换用 Key 模型或本地通用回复）
      const code = String(error?.code || '');
      if (code === 'AI_AGENT_UNAVAILABLE') return unavailable('offline', String(error?.message || '外部 Agent 不在线，本次未回复。'));
      if (code === 'AI_AGENT_TIMEOUT') return unavailable('timeout', String(error?.message || '外部 Agent 等待超时，本次未回复。'));
      if (code === 'AI_AGENT_CANCELLED' || code === 'AI_CANCELLED_BY_MODE_SWITCH') return unavailable('cancelled', String(error?.message || '本次生成已取消。'));
      return unavailable('invalid', String(error?.message || '外部生成失败，本次未回复。'));
    }
    return localResult(`AI 回复生成失败（${error?.message || '未知原因'}），已回退为通用回复。`);
  }
}

/** 跟聊任务携带的岗位上下文：公司、标题、描述、分析结论与已发招呼语（buildReplyJobContext 构造）。 */
export interface ReplyJobContext {
  company?: string;
  jobTitle?: string;
  jobDescription?: string;
  fitLevel?: string;
  score?: number;
  decision?: string;
  matchedEvidence?: string[];
  gaps?: string[];
  risks?: string[];
  greeting?: string;
}

/**
 * 从岗位条目构造跟聊的岗位上下文（两条路径共用）。
 * fallback 提供监听路径的会话侧信息（会话公司、岗位标题）——条目缺失时兜底。
 */
export function buildReplyJobContext(
  item: { job?: { company?: string; title?: string; description?: string } | null; analysis?: JobAnalysis | null; deliveryGreeting?: string } | null | undefined,
  fallback: { company?: string; jobTitle?: string } = {},
): ReplyJobContext {
  const job = item?.job || null;
  const analysis = item?.analysis || null;
  const ctx: ReplyJobContext = {
    company: String(job?.company || fallback.company || '').trim() || undefined,
    jobTitle: String(job?.title || fallback.jobTitle || '').trim() || undefined,
    jobDescription: String(job?.description || '').trim().slice(0, 800) || undefined,
    fitLevel: analysis?.fitLevel || analysis?.decision || undefined,
    score: analysis?.score,
    decision: analysis?.decision || undefined,
    matchedEvidence: (analysis?.matchedEvidence || []).slice(0, 8),
    gaps: (analysis?.gaps || []).slice(0, 8),
    risks: (analysis?.risks || []).slice(0, 8),
    // 已发招呼语：优先投递时实际发出的 deliveryGreeting，其次分析产出的招呼语
    greeting: String(item?.deliveryGreeting || analysis?.greeting || '').trim() || undefined,
  };
  return Object.fromEntries(Object.entries(ctx).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== ''))) as ReplyJobContext;
}

/** 把岗位上下文格式化为「【岗位信息】」段；全部字段缺失返回空串（调用方据此跳过插入）。 */
export function formatReplyJobContext(ctx: ReplyJobContext | null | undefined): string {
  if (!ctx) return '';
  const lines: string[] = [];
  const push = (label: string, v?: string | number) => {
    const s = String(v ?? '').trim();
    if (s) lines.push(`${label}：${s}`);
  };
  push('公司', ctx.company);
  push('岗位描述', ctx.jobDescription);
  push('匹配档位', ctx.fitLevel);
  if (typeof ctx.score === 'number' && Number.isFinite(ctx.score)) push('评分', Math.round(ctx.score));
  if (ctx.matchedEvidence?.length) push('匹配点', ctx.matchedEvidence.join('；'));
  if (ctx.gaps?.length) push('缺口', ctx.gaps.join('；'));
  if (ctx.risks?.length) push('风险', ctx.risks.join('；'));
  push('已发招呼语', ctx.greeting);
  return lines.length ? `【岗位信息】\n${lines.join('\n')}` : '';
}

/** 两条跟聊路径在「生成之后、发送之前」的收敛判定（共用一个纯函数，7.1.8）。 */
export type ReplyAction = 'invalidated' | 'unavailable' | 'rejected' | 'none' | 'send';

/** 判定顺序：代数不同优先（作废压过一切）；不可用先于拒绝；无正文先于发送。 */
export function resolveReplyAction(reply: ReplyResult, epochBefore?: number, epochNow?: number): ReplyAction {
  if (epochBefore != null && epochNow != null && epochBefore !== epochNow) return 'invalidated';
  if (reply.method === 'unavailable') return 'unavailable';
  if (reply.outcome === 'hr_rejected') return 'rejected';
  if (!reply.text) return 'none';
  return 'send';
}
