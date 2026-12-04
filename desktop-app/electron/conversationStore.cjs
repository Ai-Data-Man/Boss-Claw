// electron/conversationStore.cjs —— 跟聊会话记录主进程仓储（外部 Agent 接管，2026-12）
// ---------------------------------------------------------------------------
// 为什么需要它：跟聊日志（bossclaw-runtime-logs）500 条上限、超限丢整键、不导出不备份，
// 跨模式/跨会话续接不能靠它。本仓储把两条跟聊路径（常驻监听 / 批量沟通）的双方消息与事件
// 落到 <userData>/conversations/（索引 + 单会话文件），供外部 Agent 经只读动作按会话读取。
//
// 追加规则（窗口头定位，5.7）：平台每轮只回传最近 30 条有文字的消息（窗口），
// 在已存记录中定位窗口的头：
//   A 尾接：已存从位置 i 到末尾与窗口前缀逐条一致（至少一条）→ 追加窗口余下部分；
//     窗口与已存末尾完全一致（i = N−L）即没有新消息，不写。
//   B 内部段：整窗与已存内部某段一致 → 只写分歧标记（interior），不追加。
//   C 对不上（无候选）：已存为空 → 整窗追加；非空 → 写分歧标记（nomatch）后整段接续。
// 平台撤回/改动已存消息、消息序列周期重复时靠 C/B 如实留标记，不猜。
//
// 来源绑定（数量对应，5.7）：同一归一化文本的「本批我方消息数 m」与「未绑定未失效的
// replied 事件数 r」「send_failed 事件数 f」：m==r 且 f==0 才按序绑定；会话内没有任何
// 未绑定未失效的发送事件时才记 manual；其余记 unknown。未绑定事件 24 小时后失效。
//
// 安全：写失败只返回错误码（不抛到渲染层）；单文件超限前截断最旧消息而不是拒绝写入；
// 导出容忍单个损坏文件（计入 skipped）；清空等写链排空后删目录。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ===== 常量（与渲染层 conversationRepo.ts 同口径；回归脚本断言两侧一致）=====
const EVENT_TYPES = ['replied', 'send_failed', 'unreplied', 'hr_rejected', 'no_reply', 'invalidated', 'divergent'];
const EVENT_SOURCES = ['key', 'external', 'local'];
/** 未绑定事件的失效时长（数量绑定依赖「发送确认成功的回复会出现在之后的窗口里」这一假设；
 *  平台未展示（或被 30 条窗口挤出）时，事件等 24 小时后失效，不再参与绑定） */
const UNBOUND_EVENT_TTL_MS = 24 * 60 * 60 * 1000;
/** 提示类事件（unreplied/send_failed/divergent）的同因合并窗口 */
const EVENT_MERGE_WINDOW_MS = 10 * 60 * 1000;
/** 单文件上限：超限先截断最旧消息（置 truncated） */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** 单条消息字数上限 */
const MAX_MESSAGE_CHARS = 4000;
/** 单会话消息 / 事件上限（超出丢最旧，消息置 truncated） */
const MAX_MESSAGES = 2000;
const MAX_EVENTS = 200;
/** 消息窗口摘要长度（divergent 事件用） */
const DIVERGENT_SUMMARY_CHARS = 60;

// ===== 归一化 =====

/** 会话键：平台 + 会话名 + 公司 归一（去空白、转小写）——主进程与渲染层同一规则 */
function conversationKeyOf(platform, conversation, company) {
  const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, '').toLowerCase();
  return `${norm(platform)}|${norm(conversation)}|${norm(company)}`;
}

/** 文本归一化（绑定比较用，对齐采集端 clean 的字符集口径 F60）：去零宽与 BOM 类字符、
 *  去首尾空白、连续空白合并 */
function normBindText(text) {
  return String(text == null ? '' : text)
    .replace(/[\u200b-\u200d\ufeff\u2060]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

// ===== 窗口头定位（纯函数，供回归直接断言）=====

function msgEq(a, b) {
  return a && b && a.from === b.from && normBindText(a.text) === normBindText(b.text) && Boolean(a.sys) === Boolean(b.sys);
}

/** 从已存位置 i 起与窗口前缀逐条一致的最大条数（不超过已存剩余与窗口长度） */
function matchPrefix(existing, i, incoming) {
  let k = 0;
  while (i + k < existing.length && k < incoming.length && msgEq(existing[i + k], incoming[k])) k += 1;
  return k;
}

/**
 * 窗口头定位（纯函数）：返回 { append, divergent, reason?, matchedAt }。
 * matchedAt 为窗口头在已存记录中的位置（未定位到为 -1）；reason 为 interior / nomatch。
 * 候选位置只取 0 到 N−1（至少比较一条消息——零条重叠的「任何窗口都能匹配」不算对得上）。
 * 优先级（与 T21–T25 全部用例一致）：
 *   ① 窗口与已存末尾整段一致（i=N−L）→ 无新消息，不写（规则 1）；
 *   ② 整窗与已存的**严格内部**段一致（i+L<N，段后面还有已存消息）→ 只留 interior 标记；
 *      周期重复序列里「窗口头恰与末尾一条重合」的尾接解会被 ② 先拦下，避免灌入重复消息；
 *   ③ 尾接：已存从 i 到末尾与窗口前缀一致（i+k=N，k≥1，k<L）→ 追加窗口余下（T23c 的
 *      短回复反复：窗口头定位到已存末尾的同名消息，余下逐条追加）；
 *   ④ 对不上：已存为空 → 整窗追加；非空 → nomatch 分歧 + 整段接续。
 */
function diffMessages(existing, incoming) {
  const N = existing.length;
  const L = incoming.length;
  if (L === 0) return { append: [], divergent: false, matchedAt: -1 };
  // ① 窗口 == 已存末尾整段（i = N−L，需 L ≤ N）
  if (L <= N && matchPrefix(existing, N - L, incoming) === L) {
    return { append: [], divergent: false, matchedAt: N - L };
  }
  // ② 严格内部段（i+L < N）：整窗与已存内部某段一致 → 只留标记
  for (let i = 0; i + L < N; i += 1) {
    if (matchPrefix(existing, i, incoming) === L) {
      return { append: [], divergent: true, reason: 'interior', matchedAt: i };
    }
  }
  // ③ 尾接：已存从 i 到末尾与窗口前缀一致（k ≥ 1）。取最小 i（一致段最长）。
  for (let i = 0; i < N; i += 1) {
    const k = matchPrefix(existing, i, incoming);
    if (k >= 1 && i + k === N) {
      return { append: incoming.slice(k), divergent: false, matchedAt: i };
    }
  }
  // ④ 对不上：已存为空 → 整窗追加；非空 → 分歧标记 + 整段接续
  if (N === 0) return { append: incoming.slice(), divergent: false, matchedAt: -1 };
  return { append: incoming.slice(), divergent: true, reason: 'nomatch', matchedAt: -1 };
}

// ===== 事件与绑定 =====

function nextSeq(list) {
  return list.reduce((m, e) => Math.max(m, e.seq || 0), 0) + 1;
}

/** 把「未绑定且已过期」的 replied / send_failed 事件置失效（追加消息前执行） */
function expireUnboundEvents(events, now) {
  let expired = 0;
  for (const e of events) {
    if ((e.type === 'replied' || e.type === 'send_failed') && e.bind === 'unbound' && now - (e.at || 0) > UNBOUND_EVENT_TTL_MS) {
      e.bind = 'expired';
      expired += 1;
    }
  }
  return expired;
}

/** 数量绑定（主进程执行）：对规则 2/3 追加的我方消息按归一化文本分组绑定来源（5.7） */
function bindSources(messages, appendedFrom, events, now) {
  // appendedFrom：本批新消息在 messages 里的起始下标；规则 4（分歧接续）时调用方不调用本函数
  const groupBy = new Map(); // normText -> [message refs]
  for (let i = appendedFrom; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.from !== 'me') continue;
    const key = normBindText(m.text);
    if (!key) continue;
    if (!groupBy.has(key)) groupBy.set(key, []);
    groupBy.get(key).push(m);
  }
  for (const [text, group] of groupBy) {
    const unbound = events.filter(
      (e) => (e.type === 'replied' || e.type === 'send_failed') && e.bind === 'unbound' && normBindText(e.text) === text
    );
    const r = unbound.filter((e) => e.type === 'replied').length;
    const f = unbound.filter((e) => e.type === 'send_failed').length;
    const m = group.length;
    if (r >= 1 && m === r && f === 0) {
      // 数量相等且无失败：按事件顺序一一绑定
      for (let i = 0; i < r; i += 1) {
        const ev = unbound[i];
        const msg = group[i];
        msg.source = ev.source;
        msg.eventSeq = ev.seq;
        ev.bind = 'bound';
      }
    } else if (r === 0 && f === 0) {
      // 同文本无任何事件；只有会话内不存在任何未绑定未失效的发送事件时才记 manual
      // （否则可能是一条平台未按原样展示的 AI 回复，F60 —— 保守记 unknown）
      const anyUnbound = events.some((e) => (e.type === 'replied' || e.type === 'send_failed') && e.bind === 'unbound');
      for (const msg of group) msg.source = anyUnbound ? 'unknown' : 'manual';
    } else {
      // 其余（数量不等 / 有失败）：unknown，相关事件置失效
      for (const msg of group) msg.source = 'unknown';
      for (const ev of unbound) ev.bind = 'expired';
    }
  }
  return { now };
}

/** 提示类事件合并：同会话最后一条事件同类型/同 hrText/同原因且在窗口期内 → 不追加 */
function shouldMergeEvent(events, ev) {
  const last = events[events.length - 1];
  if (!last || last.type !== ev.type) return false;
  if (ev.type === 'divergent') {
    return last.reason === ev.reason && last.windowSummary === ev.windowSummary && ev.at - (last.at || 0) < EVENT_MERGE_WINDOW_MS;
  }
  if (ev.type === 'unreplied' || ev.type === 'send_failed') {
    return last.hrText === ev.hrText && last.reason === ev.reason && ev.at - (last.at || 0) < EVENT_MERGE_WINDOW_MS;
  }
  return false;
}

// ===== 仓储 =====

function createConversationStore(userDataDir) {
  const dir = path.join(userDataDir, 'conversations');
  const indexPath = path.join(dir, 'index.json');
  let writeChain = Promise.resolve();
  let indexCache = null; // Map<key, {file, updatedAt, messageCount}>

  const keyHash = (key) => crypto.createHash('sha1').update(key).digest('hex');
  const fileOf = (key) => path.join(dir, `${keyHash(key)}.json`);

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  function loadIndex() {
    if (indexCache) return indexCache;
    const map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      for (const item of raw.conversations || []) {
        if (item && item.key) map.set(item.key, item);
      }
    } catch {
      // 索引缺失或损坏：扫目录重建（仿 mockInterviewRepo 的兜底）
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.json') || f === 'index.json') continue;
          try {
            const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            if (data && data.key) {
              map.set(data.key, { key: data.key, file: path.join(dir, f), updatedAt: data.updatedAt || 0, messageCount: (data.messages || []).length });
            }
          } catch { /* 单文件损坏：索引跳过（read/export 时按 skipped 处理） */ }
        }
      } catch { /* 目录不可读：空索引，append 时再建 */ }
    }
    indexCache = map;
    return map;
  }

  function saveIndex() {
    const list = [...loadIndex().values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    atomicWrite(indexPath, JSON.stringify({ version: 1, conversations: list }, null, 2));
  }

  /** 原子写（Windows 加固）：Defender/索引器偶发 EPERM/EBUSY 抢占 tmp→目标 rename，会让
   *  「写成功」的会话实际停在上一拍（回归套件曾以 ~1/10 概率随机挂单条断言）。短退避重试两次，
   *  仍失败才向调用方报错（append 按契约返回 ok:false，不静默丢写）。写链串行，退避阻塞无碍。 */
  function atomicWrite(file, text) {
    const tmp = `${file}.tmp`;
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) {
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt); } catch { /* 超时即继续 */ }
      }
      try {
        fs.writeFileSync(tmp, text, 'utf8');
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }

  /**
   * 读会话文件，区分三种状态（code review #12）：
   *   'ok'      —— 正常读到（返回 data）
   *   'missing' —— 文件不存在（ENOENT，调用方可新建）
   *   'corrupt' —— 文件存在但读取/解析失败（调用方**不得**当「不存在」新建——
   *                否则下一次记录会用当前窗口覆盖整个旧文件，还会解除
   *                「损坏文件导致备份停写」的保护，让不完整记录覆盖完整备份）
   */
  function readConversationFileAt(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return { status: 'missing', data: null };
      return { status: 'corrupt', data: null };
    }
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) return { status: 'corrupt', data: null };
      data.events = Array.isArray(data.events) ? data.events : [];
      return { status: 'ok', data };
    } catch {
      return { status: 'corrupt', data: null };
    }
  }

  function readConversationFile(key) {
    return readConversationFileAt(fileOf(key));
  }

  function writeConversationFile(data) {
    // 超限处理：截断最旧（消息置 truncated），拒绝前先丢最旧
    if (data.messages.length > MAX_MESSAGES) {
      data.messages = data.messages.slice(data.messages.length - MAX_MESSAGES);
      data.truncated = true;
    }
    if (data.events.length > MAX_EVENTS) data.events = data.events.slice(data.events.length - MAX_EVENTS);
    atomicWrite(fileOf(data.key), JSON.stringify(data, null, 2));
    // 文件超限（字节）：截断最旧消息后重写一次
    try {
      if (fs.statSync(fileOf(data.key)).size > MAX_FILE_BYTES && data.messages.length > 10) {
        data.messages = data.messages.slice(Math.floor(data.messages.length / 2));
        data.truncated = true;
        atomicWrite(fileOf(data.key), JSON.stringify(data, null, 2));
      }
    } catch { /* stat 失败不影响本次写入 */ }
    const map = loadIndex();
    map.set(data.key, { key: data.key, file: fileOf(data.key), updatedAt: data.updatedAt, messageCount: data.messages.length });
    saveIndex();
  }

  /** 串行链（仿 queueStore.cjs）：写操作排队执行，读操作直接读盘（容忍读到旧一拍） */
  function enqueue(job) {
    writeChain = writeChain.then(job, job);
    return writeChain;
  }

  // ===== append =====

  function appendSync(input, now) {
    const key = conversationKeyOf(input.platform, input.conversation, input.company);
    if (!String(input.conversation || '').trim() && !String(input.company || '').trim()) {
      return { ok: false, error: '会话名与公司皆空，无法定位会话' };
    }
    const read = readConversationFile(key);
    if (read.status === 'corrupt') {
      // 损坏文件不覆盖（code review #12）：保留原件待人工处理，本轮只报错
      return { ok: false, error: `会话文件损坏，本轮未入账（${fileOf(key)}）` };
    }
    const existing = read.data || {
      key,
      platform: String(input.platform || ''),
      conversation: String(input.conversation || ''),
      company: String(input.company || ''),
      jobTitle: input.jobTitle || undefined,
      pendingId: input.pendingId || undefined,
      platformJobId: input.platformJobId || undefined,
      messages: [],
      events: [],
      createdAt: now,
      truncated: false,
    };
    // 元数据跟进（后续打开可能带上了岗位信息）
    for (const k of ['jobTitle', 'pendingId', 'platformJobId']) {
      if (input[k]) existing[k] = input[k];
    }

    const incoming = (input.messages || [])
      .filter((m) => m && (m.from === 'hr' || m.from === 'me'))
      .map((m) => ({ from: m.from, text: String(m.text || '').slice(0, MAX_MESSAGE_CHARS), sys: Boolean(m.sys) }));
    const result = diffMessages(existing.messages, incoming);
    const appended = result.append.length;
    const appendedFrom = existing.messages.length;
    const prevSeq = nextSeq(existing.messages);

    expireUnboundEvents(existing.events, now);

    // 追加消息：HR 消息 source=hr；我方消息先给未知占位（绑定阶段覆写；分歧接续段恒 unknown）
    for (let i = 0; i < result.append.length; i += 1) {
      const m = result.append[i];
      existing.messages.push({
        seq: prevSeq + i,
        from: m.from,
        text: m.text,
        firstSeenAt: now,
        source: m.from === 'hr' ? 'hr' : 'unknown',
        sys: m.sys || undefined,
      });
    }

    // 分歧事件
    if (result.divergent) {
      const ev = {
        seq: nextSeq(existing.events),
        type: 'divergent',
        at: now,
        reason: result.reason,
        matchedAt: result.matchedAt,
        windowSummary: incoming.slice(0, 2).map((m) => `${m.from === 'hr' ? 'HR' : '我'}:${normBindText(m.text).slice(0, DIVERGENT_SUMMARY_CHARS / 2)}`).join(' / ') || '(空窗口)',
      };
      if (!shouldMergeEvent(existing.events, ev)) existing.events.push(ev);
    }

    // 事件（调用方传入）
    if (input.event) appendEventSync(existing, input.event, now);

    // 规则 4（**nomatch 整段接续**）：接续段里可能混有旧消息，我方消息来源记 unknown，
    // 且无法判定哪些事件对应本段 —— 把该会话全部未绑定的 replied / send_failed 事件置失效
    //（不留给之后误绑；spec 7.3.1 规则 4）。interior 只留分歧标记：内容已在记录里，
    // 待绑定事件保持待绑定（code review #9——interior 也失效会让后续 AI 消息被错记成 manual）。
    if (result.reason === 'nomatch') {
      for (const e of existing.events) {
        if ((e.type === 'replied' || e.type === 'send_failed') && e.bind === 'unbound') e.bind = 'expired';
      }
    }
    // 来源绑定：只有非分歧追加参与（分歧接续段保持 unknown）
    if (appended && !result.divergent) bindSources(existing.messages, appendedFrom, existing.events, now);

    if (appended === 0 && !result.divergent && !input.event) {
      return { ok: true, appended: 0, total: existing.messages.length, divergent: false, unchanged: true };
    }

    existing.updatedAt = now;
    writeConversationFile(existing);
    return { ok: true, appended, total: existing.messages.length, divergent: Boolean(result.divergent), reason: result.reason, matchedAt: result.matchedAt };
  }

  function appendEventSync(conv, event, now) {
    const type = String(event && event.type);
    if (!EVENT_TYPES.includes(type)) throw new Error(`未知事件类型：${type}`);
    const source = event.source;
    if (type !== 'divergent' && !EVENT_SOURCES.includes(String(source))) {
      throw new Error(`事件来源不合法（${type} 须为 key/external/local）：${source}`);
    }
    const ev = {
      seq: nextSeq(conv.events),
      type,
      source: type === 'divergent' ? undefined : source,
      at: now,
      text: event.text != null ? String(event.text).slice(0, MAX_MESSAGE_CHARS) : undefined,
      hrText: event.hrText != null ? String(event.hrText).slice(0, 200) : undefined,
      reason: event.reason != null ? String(event.reason) : undefined,
      confirm: event.confirm != null ? String(event.confirm) : undefined,
      attemptId: event.attemptId != null ? String(event.attemptId) : undefined,
      bind: (type === 'replied' || type === 'send_failed') ? 'unbound' : undefined,
    };
    if (!shouldMergeEvent(conv.events, ev)) conv.events.push(ev);
    else if (conv.events.length) conv.events[conv.events.length - 1].at = now; // 合并命中：刷新时刻
  }

  // ===== 对外接口（append/list/read 经串行链；返回错误码不抛）=====

  const api = {
    append(input) {
      const now = input && typeof input.now === 'number' ? input.now : Date.now();
      return enqueue(() => {
        try {
          ensureDir();
          return appendSync(input, now);
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      });
    },
    list({ limit = 50, offset = 0 } = {}) {
      // 以目录为唯一事实来源（与 exportAll 同口径，code review #13 同理）：索引缓存进程内永不失效，
      // 会让带外写入不可见、带外删除留幽灵条目（QA 实测 🟡）。损坏文件跳过（保留原件待人工处理，
      // exportAll 计入 skipped）；目录不可读（尚未创建）→ 空列表。
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
      } catch { files = []; }
      const all = [];
      for (const f of files) {
        const read = readConversationFileAt(path.join(dir, f));
        if (read.status !== 'ok' || !read.data.key) continue;
        const data = read.data;
        const msgs = data.messages || [];
        all.push({
          key: data.key,
          platform: data.platform,
          conversation: data.conversation,
          company: data.company,
          jobTitle: data.jobTitle,
          pendingId: data.pendingId,
          messageCount: msgs.length,
          lastFrom: msgs.length ? msgs[msgs.length - 1].from : undefined,
          lastText: msgs.length ? String(msgs[msgs.length - 1].text || '').slice(0, 60) : undefined,
          updatedAt: data.updatedAt,
        });
      }
      all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const page = all.slice(Number(offset) || 0, (Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 50, 200)));
      return { ok: true, total: all.length, conversations: page };
    },
    read({ key, cursor = 0, limit = 50 } = {}) {
      const read = readConversationFile(String(key || ''));
      if (read.status === 'missing') return { ok: false, error: '会话不存在' };
      if (read.status === 'corrupt') return { ok: false, error: '会话文件损坏（保留原件待人工处理）' };
      const data = read.data;
      const max = Math.max(1, Math.min(Number(limit) || 50, 200));
      const start = Math.max(0, Number(cursor) || 0);
      const messages = (data.messages || []).slice(start, start + max);
      return {
        ok: true,
        conversation: {
          key: data.key,
          platform: data.platform,
          conversation: data.conversation,
          company: data.company,
          jobTitle: data.jobTitle,
          pendingId: data.pendingId,
          platformJobId: data.platformJobId,
          truncated: Boolean(data.truncated),
          totalMessages: (data.messages || []).length,
          messages,
          events: data.events || [],
          nextCursor: start + messages.length,
          hasMore: start + messages.length < (data.messages || []).length,
        },
      };
    },
    /**
     * 导出全部（写链排空后**直接扫目录**而非只遍历索引，code review #13）：
     * 索引重建时会吞掉单文件错误、目录读取错误也被吞成空索引——只依赖索引会让损坏文件
     * 不计入 skipped，自动备份据此接受不完整的「成功」快照。目录不可读返回失败。
     */
    async exportAll({ flush = true } = {}) {
      if (flush) await writeChain;
      const conversations = [];
      let skipped = 0;
      let files;
      try {
        files = fs.readdirSync(dir);
      } catch (e) {
        return { ok: false, error: `会话目录不可读：${String((e && e.message) || e)}` };
      }
      for (const f of files) {
        if (!f.endsWith('.json') || f === 'index.json') continue;
        let data = null;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.messages)) {
            parsed.events = Array.isArray(parsed.events) ? parsed.events : [];
            data = parsed;
          }
        } catch { /* 损坏：计入 skipped */ }
        if (!data) { skipped += 1; continue; }
        conversations.push(data);
      }
      conversations.sort((a, b) => (a.key < b.key ? -1 : 1));
      return { ok: true, skipped, text: JSON.stringify({ version: 1, exportedAt: Date.now(), conversations }, null, 2) };
    },
    async importAll(text) {
      let payload;
      try {
        payload = JSON.parse(String(text));
      } catch {
        return { ok: false, error: '载荷不是合法 JSON' };
      }
      const list = payload && Array.isArray(payload.conversations) ? payload.conversations : null;
      if (!list) return { ok: false, error: '载荷缺少 conversations 数组' };
      if (list.length > 5000) return { ok: false, error: `会话数量超限（${list.length} > 5000）` };
      // 两阶段（code review #11）：先在内存里完成全部条目的结构校验、归一化与限额检查，
      // 任何一条失败都**在写任何文件之前**返回——「验证失败不改数据」。
      const normalized = [];
      for (const c of list) {
        if (!c || typeof c.key !== 'string' || !Array.isArray(c.messages)) {
          return { ok: false, error: '会话条目缺少 key/messages' };
        }
        try {
          const clean = {
            key: c.key,
            platform: String(c.platform || ''),
            conversation: String(c.conversation || ''),
            company: String(c.company || ''),
            jobTitle: c.jobTitle,
            pendingId: c.pendingId,
            platformJobId: c.platformJobId,
            messages: (c.messages || []).slice(-MAX_MESSAGES).map((m, i) => ({
              seq: m.seq != null ? Number(m.seq) : i + 1,
              from: m.from === 'hr' ? 'hr' : 'me',
              text: String(m.text || '').slice(0, MAX_MESSAGE_CHARS),
              firstSeenAt: Number(m.firstSeenAt) || Date.now(),
              source: m.source,
              eventSeq: m.eventSeq,
              sys: Boolean(m.sys) || undefined,
            })),
            events: (Array.isArray(c.events) ? c.events : []).slice(-MAX_EVENTS).map((e, i) => ({ ...e, seq: e.seq != null ? Number(e.seq) : i + 1 })),
            createdAt: Number(c.createdAt) || Date.now(),
            updatedAt: Number(c.updatedAt) || Date.now(),
            truncated: Boolean(c.truncated),
          };
          if (clean.messages.length > 10000) return { ok: false, error: '单会话消息数超限（> 10000）' };
          normalized.push(clean);
        } catch (e) {
          return { ok: false, error: `会话条目「${c.key}」结构非法：${String((e && e.message) || e)}` };
        }
      }
      const keep = new Set(normalized.map((c) => c.key));
      return enqueue(() => {
        try {
          ensureDir();
          for (const clean of normalized) writeConversationFile(clean);
          // 整体替换：删除不在导入集内的文件，并用导入集合**重建索引**（code review #10）——
          // 只删文件不删索引项会让幽灵条目被写回盘、列表虚报、备份持续判为不完整
          for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith('.json') || f === 'index.json') continue;
            const full = path.join(dir, f);
            try {
              const data = JSON.parse(fs.readFileSync(full, 'utf8'));
              if (data && data.key && !keep.has(data.key)) fs.rmSync(full, { force: true });
            } catch { fs.rmSync(full, { force: true }); }
          }
          indexCache = new Map();
          for (const clean of normalized) {
            indexCache.set(clean.key, { key: clean.key, file: fileOf(clean.key), updatedAt: clean.updatedAt, messageCount: clean.messages.length });
          }
          saveIndex();
          return { ok: true, count: keep.size };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      });
    },
    /**
     * 清空（code review #6）：本仓储由主进程单例持有，页面刷新不会重建本对象——
     * 「清空后到界面重载为止不再写入」由**渲染层** conversationRepo 的挂起标志保证（模块随重载重建）；
     * 主进程侧不能用永久挂起（无恢复路径，会让后续 append 恒失败直到应用重启）。
     * 这里只做「排空写链 → 删目录 → 重置索引」，清空本身在写链上排队，与在途写互斥。
     */
    async clear() {
      return enqueue(() => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch { /* 目录不存在视为已清空 */ }
        indexCache = null;
        return { ok: true };
      });
    },
    usage() {
      try {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
        let bytes = 0;
        for (const f of files) {
          try { bytes += fs.statSync(path.join(dir, f)).size; } catch { /* 单文件 stat 失败跳过 */ }
        }
        return { ok: true, files: files.length, bytes };
      } catch {
        return { ok: true, files: 0, bytes: 0 };
      }
    },
    _paths() { return { dir, indexPath }; },
    _diff: diffMessages,
    _keyOf: conversationKeyOf,
    _normBindText: normBindText,
  };
  return api;
}

module.exports = { createConversationStore, conversationKeyOf, diffMessages, normBindText, UNBOUND_EVENT_TTL_MS, EVENT_TYPES, EVENT_SOURCES };
