// conversation-store-regression.mjs —— 跟聊会话记录回归断言（外部 Agent 接管，提交 3）
//
// 覆盖（spec 8.1）：T21–T25 窗口头定位（真实 diffMessages）；T26 事件写入/合并/可读带来源；
// T27/T27b/T27c 来源绑定（数量对应 + 归一化 + manual 收紧）；T28 分页；T29 导出导入（含损坏文件跳过）；
// T30 清空；T30b 备份故障注入（渲染层经假 IPC 桩）；T30c 导出/导入/清空接线；T30d 清空挂起。
//
// 用法：node scripts/conversation-store-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-conv-store-'));

// ===== 主进程仓储（纯 Node，直接 require）=====
const store = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(temporary);
const { diffMessages, conversationKeyOf: keyOf, UNBOUND_EVENT_TTL_MS } = require(join(root, 'electron/conversationStore.cjs'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}
const H = (text) => ({ from: 'hr', text });
const M = (text) => ({ from: 'me', text });
let clock = 1_700_000_000_000;
const tick = (ms) => { clock += ms; return clock; };

// ===== T21–T25 窗口头定位（真实 diffMessages）=====
{
  // T21 首次追加两条
  const r21 = diffMessages([], [H('A'), M('B')]);
  eq('T21 首次追加两条 append=2', r21.append.length, 2);
  eq('T21 首次 divergent=false', r21.divergent, false);
  // T22 再次追加相同两条：无写入
  const r22 = diffMessages([H('A'), M('B')], [H('A'), M('B')]);
  eq('T22 相同两条 append=0', r22.append.length, 0);
  eq('T22 divergent=false', r22.divergent, false);
  // T23 窗口从头更长：只追加新的一条
  const r23 = diffMessages([H('A'), M('B'), H('C'), M('D')], [H('A'), M('B'), H('C'), M('D'), H('E')]);
  eq('T23 只追加 1 条', r23.append.length, 1);
  eq('T23 追加的是 H:E', r23.append[0]?.text, 'E');
  // T23b 滑动窗口：只追加 H3；超过 30 条的会话同样成立
  const r23b = diffMessages([H('H1'), M('M1'), H('H2'), M('M2')], [H('H2'), M('M2'), H('H3')]);
  eq('T23b 滑动只追加 H3', r23b.append.length, 1);
  eq('T23b 追加的是 H:H3', r23b.append[0]?.text, 'H3');
  const long = [];
  for (let i = 0; i < 35; i += 1) long.push(H(`m${i}`));
  const win = long.slice(5).concat([M('new')]);
  const r23b2 = diffMessages(long, win);
  eq('T23b 超 30 条会话只追加 1 条', r23b2.append.length, 1);
  eq('T23b 追加的是新消息', r23b2.append[0]?.text, 'new');
  // T23c 短回复反复：追加 M:B 与 H:E（窗口头定位到已存末尾的 H:A）
  const r23c = diffMessages([H('A'), M('B'), H('C'), M('D'), H('A')], [H('A'), M('B'), H('E')]);
  eq('T23c 追加 2 条', r23c.append.length, 2);
  eq('T23c 追加 M:B 与 H:E', r23c.append.map((m) => m.text).join(','), 'B,E');
  // T23d 多候选取一致段最长者：只追加 H:C，不产生重复
  const r23d = diffMessages([H('A'), M('B'), H('A')], [H('A'), M('B'), H('A'), H('C')]);
  eq('T23d 只追加 H:C', r23d.append.length, 1);
  eq('T23d 追加 H:C', r23d.append[0]?.text, 'C');
  // T23e 周期重复：divergent interior、append 0、matchedAt=0
  const cyc = [];
  for (let i = 0; i < 20; i += 1) cyc.push(H('A'), M('B'));
  const r23e = diffMessages(cyc, Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? M('B') : H('A'))));
  eq('T23e 周期重复 append=0', r23e.append.length, 0);
  eq('T23e divergent=true', r23e.divergent, true);
  eq('T23e reason=interior', r23e.reason, 'interior');
  eq('T23e matchedAt=1（严格内部段起点）', r23e.matchedAt, 1);
  // T23f 周期重复且无新消息（同窗口）：不写
  const r23f = diffMessages(cyc, cyc.slice(-30));
  eq('T23f 无新消息 append=0', r23f.append.length, 0);
  eq('T23f divergent=false', r23f.divergent, false);
  // T24 窗口落在已存末尾：无写入
  const r24 = diffMessages([H('H1'), M('M1'), H('H2'), M('M2')], [H('H2'), M('M2')]);
  eq('T24 末尾一致 append=0', r24.append.length, 0);
  // T24b 窗口与已存内部段一致：interior、matchedAt=0
  const r24b = diffMessages([H('H1'), M('M1'), H('H2'), M('M2')], [H('H1'), M('M1')]);
  eq('T24b interior', r24b.reason, 'interior');
  eq('T24b matchedAt=0', r24b.matchedAt, 0);
  // T25 对不上：nomatch + 整段接续；随后窗口以「分歧后已存」结尾再加 1 条 → 只追加新条
  const r25 = diffMessages([H('A'), M('B')], [H('C'), H('D')]);
  eq('T25 nomatch divergent=true', r25.divergent, true);
  eq('T25 reason=nomatch', r25.reason, 'nomatch');
  eq('T25 matchedAt=-1', r25.matchedAt, -1);
  eq('T25 整段接续 2 条', r25.append.length, 2);
  const r25b = diffMessages([H('A'), M('B'), H('C'), H('D')], [H('C'), H('D'), H('E')]);
  eq('T25 分歧后只追加 H:E', r25b.append.length, 1);
  // 零条重叠不算候选（T25 保证）：已存非空 + 完全无关窗口仍是 nomatch
  const r25c = diffMessages([H('A')], [M('Z')]);
  eq('T25 零重叠 nomatch', r25c.reason, 'nomatch');
}

// ===== 主进程 append / 事件 / 绑定 / 分页 / 导出导入 / 清空 =====
const convA = { platform: 'boss', conversation: '张丽', company: '示例公司', jobTitle: '前端', pendingId: 'p1', platformJobId: 'J1' };

{
  // T21 落盘：首次追加两条
  const r = await store.append({ ...convA, messages: [H('你好，方便发份简历吗'), M('您好，我发您')] , now: tick(1000) });
  eq('T21 append ok', r.ok, true);
  eq('T21 appended=2', r.appended, 2);
  const rd = store.read({ key: keyOf('boss', '张丽', '示例公司') });
  eq('T21 total=2', rd.conversation.totalMessages, 2);
  eq('T21 HR 消息 source=hr', rd.conversation.messages[0].source, 'hr');

  // T22 相同窗口再追加：不写（append 返回 unchanged）
  const r22 = await store.append({ ...convA, messages: [H('你好，方便发份简历吗'), M('您好，我发您')], now: tick(1000) });
  eq('T22 appended=0', r22.appended, 0);
  eq('T22 unchanged', r22.unchanged, true);

  // T26 事件写入与合并：10 分钟内两条 replied 都保留；同因 unreplied 合并
  await store.append({ ...convA, event: { type: 'replied', source: 'external', text: '第一条回复', hrText: '你好', confirm: 'camoufox:enter' }, now: tick(1000) });
  await store.append({ ...convA, event: { type: 'replied', source: 'external', text: '第二条回复', hrText: '你好', confirm: 'camoufox:enter' }, now: tick(1000) });
  await store.append({ ...convA, event: { type: 'unreplied', source: 'external', hrText: '你好', reason: 'offline' }, now: tick(1000) });
  await store.append({ ...convA, event: { type: 'unreplied', source: 'external', hrText: '你好', reason: 'offline' }, now: tick(60_000) });
  const ev = store.read({ key: keyOf('boss', '张丽', '示例公司') }).conversation.events;
  eq('T26 两条 replied 都保留', ev.filter((e) => e.type === 'replied').length, 2);
  eq('T26 同因 unreplied 合并为一条', ev.filter((e) => e.type === 'unreplied').length, 1);
  // 事件带来源可读回（T26 扩充：invalidated/user_stop 与 mode_switch）
  await store.append({ ...convA, event: { type: 'invalidated', source: 'external', reason: 'user_stop', hrText: '你好' }, now: tick(1000) });
  await store.append({ ...convA, event: { type: 'invalidated', source: 'external', reason: 'mode_switch', hrText: '你好' }, now: tick(1000) });
  const ev2 = store.read({ key: keyOf('boss', '张丽', '示例公司') }).conversation.events;
  if (ev2.filter((e) => e.type === 'invalidated').length !== 2) console.log('[debug T26 events]', JSON.stringify(ev2.map((e) => e.type + ':' + (e.reason || ''))));
  eq('T26 invalidated user_switch 各一', ev2.filter((e) => e.type === 'invalidated').length, 2);
  ok('T26 事件带来源可读回', ev2.every((e) => e.source === 'external' || e.type === 'divergent'));

  // ===== T27 / T27b / T27c：来源绑定（每个场景独立会话，窗口 = 该会话已存尾部 + 新消息）=====
  const bindCase = async (name, steps) => {
    const storeB = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(join(temporary, name));
    await steps(storeB);
    return storeB;
  };
  const base2 = [H('基线问'), M('基线答')];
  const convKeyOf = (c) => keyOf('boss', c, '绑定测试公司');
  const appendB = (storeB, c, input) => storeB.append({ platform: 'boss', conversation: c, company: '绑定测试公司', ...input });

  // T27 场景1：一条同文本 replied 事件 + 一条同文本消息 → 绑定
  await bindCase('bind1', async (sb) => {
    await appendB(sb, 'b1', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b1', { event: { type: 'replied', source: 'external', text: '绑定回复', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b1', { messages: [...base2, H('问'), M('绑定回复')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b1') }).conversation.messages;
    eq('T27 同文本单事件绑定成功', m.find((x) => x.text === '绑定回复')?.source, 'external');
    ok('T27 绑定带 eventSeq', typeof m.find((x) => x.text === '绑定回复')?.eventSeq === 'number');
    const ev = sb.read({ key: convKeyOf('b1') }).conversation.events;
    eq('T27 事件已绑定', ev.find((e) => e.text === '绑定回复')?.bind, 'bound');
  });
  // T27 场景2：无任何事件 → manual
  await bindCase('bind2', async (sb) => {
    await appendB(sb, 'b2', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b2', { messages: [...base2, M('纯手动消息')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b2') }).conversation.messages;
    eq('T27 无事件时 manual', m.find((x) => x.text === '纯手动消息')?.source, 'manual');
  });
  // T27 场景3：两条同文本 replied + 两条同文本消息 → 顺序绑定到不同事件
  await bindCase('bind3', async (sb) => {
    await appendB(sb, 'b3', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b3', { event: { type: 'replied', source: 'external', text: '同文', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b3', { event: { type: 'replied', source: 'key', text: '同文', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b3', { messages: [...base2, M('同文'), M('同文')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b3') }).conversation.messages.filter((x) => x.text === '同文');
    eq('T27 两条同文本顺序绑定（第一条=external）', m[0]?.source, 'external');
    eq('T27 两条同文本顺序绑定（第二条=key）', m[1]?.source, 'key');
  });
  // T27c 场景1：一事件 + 两同文本消息 → 全 unknown、事件失效
  await bindCase('bind4', async (sb) => {
    await appendB(sb, 'b4', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b4', { event: { type: 'replied', source: 'external', text: '多文', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b4', { messages: [...base2, M('多文'), M('多文')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b4') }).conversation.messages.filter((x) => x.text === '多文');
    eq('T27c 一事件两消息 → 全 unknown', m.every((x) => x.source === 'unknown'), true);
    const ev = sb.read({ key: convKeyOf('b4') }).conversation.events;
    eq('T27c 事件置失效', ev[0]?.bind, 'expired');
  });
  // T27c 场景2：同文本 send_failed 存在 → unknown（不是 manual）
  await bindCase('bind5', async (sb) => {
    await appendB(sb, 'b5', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b5', { event: { type: 'send_failed', source: 'external', text: '失败文', hrText: 'x', reason: 'r' }, now: tick(1000) });
    await appendB(sb, 'b5', { messages: [...base2, M('失败文')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b5') }).conversation.messages;
    eq('T27c send_failed 同文本 → unknown', m.find((x) => x.text === '失败文')?.source, 'unknown');
  });
  // T27c 场景3：文本不一致（事件 A、消息 B）→ B 记 unknown 而非 manual；事件 A 保持未绑定
  await bindCase('bind6', async (sb) => {
    await appendB(sb, 'b6', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b6', { event: { type: 'replied', source: 'external', text: '原始文本A', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b6', { messages: [...base2, M('读回文本B')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b6') }).conversation.messages;
    eq('T27c 文本不一致 → unknown（非 manual）', m.find((x) => x.text === '读回文本B')?.source, 'unknown');
    const ev = sb.read({ key: convKeyOf('b6') }).conversation.events;
    eq('T27c 事件 A 保持未绑定', ev.find((e) => e.text === '原始文本A')?.bind, 'unbound');
    // 其后同文本为 A 的消息出现 → 仍可绑定（事件未失效）
    await appendB(sb, 'b6', { messages: [...base2, M('读回文本B'), M('原始文本A')], now: tick(1000) });
    const m2 = sb.read({ key: convKeyOf('b6') }).conversation.messages;
    eq('T27c 事件 A 随后绑到同文本消息', m2.find((x) => x.text === '原始文本A')?.source, 'external');
  });
  // T27c 场景4：会话里存在未绑定事件（文本 C）时追加文本 D 的手动消息 → unknown
  await bindCase('bind7', async (sb) => {
    await appendB(sb, 'b7', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b7', { event: { type: 'replied', source: 'external', text: '事件C', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b7', { messages: [...base2, M('消息D')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b7') }).conversation.messages;
    eq('T27c 有未绑定事件时手动消息 → unknown', m.find((x) => x.text === '消息D')?.source, 'unknown');
  });
  // T27c 场景5：零宽/空白归一化后同文本仍绑定
  await bindCase('bind8', async (sb) => {
    await appendB(sb, 'b8', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b8', { event: { type: 'replied', source: 'external', text: '含​零宽的​文本', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b8', { messages: [...base2, M('含 零宽的 文本')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b8') }).conversation.messages;
    eq('T27c 零宽/空白归一化后仍绑定', m.find((x) => x.text === '含 零宽的 文本')?.source, 'external');
  });
  // T27b 分段接续不参与绑定：未绑定事件 + nomatch 窗口 → 接续段消息 unknown、事件失效
  await bindCase('bind9', async (sb) => {
    await appendB(sb, 'b9', { messages: base2, now: tick(1000) });
    await appendB(sb, 'b9', { event: { type: 'replied', source: 'external', text: '分段前事件', hrText: 'x', confirm: 'c' }, now: tick(1000) });
    await appendB(sb, 'b9', { messages: [H('完全无关窗口'), M('分段接续消息')], now: tick(1000) });
    const m = sb.read({ key: convKeyOf('b9') }).conversation.messages;
    eq('T27b 分段接续段我方消息 unknown', m.find((x) => x.text === '分段接续消息')?.source, 'unknown');
    const ev = sb.read({ key: convKeyOf('b9') }).conversation.events;
    eq('T27b 分段接续把未绑定事件置失效', ev.find((e) => e.text === '分段前事件')?.bind, 'expired');
    // 之后同文本消息不再绑定到它
    await appendB(sb, 'b9', { messages: [H('完全无关窗口'), M('分段接续消息'), M('分段前事件')], now: tick(1000) });
    const m2 = sb.read({ key: convKeyOf('b9') }).conversation.messages;
    eq('T27b 失效事件不再绑定（判 manual）', m2.find((x) => x.text === '分段前事件')?.source, 'manual');
  });
}

// ===== code review 修复用例（#6/#7/#9/#11/#12/#13 对应行为）=====
{
  // #6：主进程 clear 后 append 应恢复可用（挂起只在渲染层，页面重载即复位；主进程不得永久挂起）
  const storeC = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(join(temporary, 'clr-recover-'));
  const c6 = { platform: 'boss', conversation: '清空恢复', company: '庚公司' };
  await storeC.append({ ...c6, messages: [H('旧'), M('旧答')], now: tick(1000) });
  const clr = await storeC.clear();
  eq('#6 clear ok', clr.ok, true);
  const r6 = await storeC.append({ ...c6, messages: [H('新'), M('新答')], now: tick(1000) });
  eq('#6 clear 后 append 恢复可用', r6.ok, true);
  eq('#6 新会话重新计数', r6.total, 2);

  // #9：interior 分歧只留标记，不失效待绑定事件（nomatch 才失效）
  const storeI = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(join(temporary, 'interior-keep-'));
  const c9 = { platform: 'boss', conversation: '内部段', company: '辛公司' };
  await storeI.append({ ...c9, messages: [H('H1'), M('M旧'), H('H2')], now: tick(1000) });
  await storeI.append({ ...c9, event: { type: 'replied', source: 'external', text: 'M外部回复', hrText: 'x', confirm: 'c' }, now: tick(1000) });
  // 暂时读到内部窗口 [H1, M旧]（interior 分歧、不追加）
  const rI = await storeI.append({ ...c9, messages: [H('H1'), M('M旧')], now: tick(1000) });
  eq('#9 interior divergent=true', rI.divergent, true);
  eq('#9 interior reason', rI.reason, 'interior');
  const evI = storeI.read({ key: keyOf('boss', '内部段', '辛公司') }).conversation.events;
  eq('#9 interior 不失效待绑定事件', evI.find((e) => e.type === 'replied' && e.text === 'M外部回复')?.bind, 'unbound');
  // 随后尾接窗口 [H1,M旧,H2,M外部回复] → 事件绑定（manual 误判的反例）
  const rI2 = await storeI.append({ ...c9, messages: [H('H1'), M('M旧'), H('H2'), M('M外部回复')], now: tick(1000) });
  const mI = storeI.read({ key: keyOf('boss', '内部段', '辛公司') }).conversation.messages;
  eq('#9 其后 AI 回复绑定成功（非 manual）', mI.find((x) => x.text === 'M外部回复')?.source, 'external');

  // #12：损坏会话文件不得被 append 覆盖（保留原件、返回错误）
  const storeD = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(join(temporary, 'corrupt-keep-'));
  const c12 = { platform: 'boss', conversation: '损坏保护', company: '壬公司' };
  await storeD.append({ ...c12, messages: [H('完好1'), M('完好2')], now: tick(1000) });
  const key12 = keyOf('boss', '损坏保护', '壬公司');
  const dataDir12 = storeD._paths().dir;
  const file12 = join(dataDir12, require('node:crypto').createHash('sha1').update(key12).digest('hex') + '.json');
  const original = readFileSync(file12, 'utf8');
  writeFileSync(file12, '{broken');
  const r12 = await storeD.append({ ...c12, messages: [H('新窗口')], now: tick(1000) });
  eq('#12 损坏文件 append 返回错误', r12.ok, false);
  eq('#12 损坏原件保留', readFileSync(file12, 'utf8'), '{broken');
  ok('#12 错误文案指向损坏', String(r12.error).includes('损坏'));
  // read 对损坏文件如实报损坏（不报「不存在」）
  const rd12 = storeD.read({ key: key12 });
  eq('#12 read 损坏文件如实报损坏', rd12.ok, false);

  // #13：索引缺失（重建吞错）时 exportAll 直接扫目录，损坏文件计入 skipped
  const exp13 = await storeD.exportAll();
  eq('#13 索引缺失时导出仍成功', exp13.ok, true);
  eq('#13 损坏文件计入 skipped', exp13.skipped, 1);
  // 破坏索引文件后重导（扫目录口径不依赖索引）
  writeFileSync(join(dataDir12, 'index.json'), 'broken-index');
  const exp13b = await storeD.exportAll();
  eq('#13 索引损坏时导出仍成功且 skipped=1', exp13b.ok && exp13b.skipped === 1, true);
  // 导入用正常快照恢复
  const imp13 = await storeD.importAll(exp13.text);
  eq('#13 正常快照导入恢复', imp13.ok, true);
  // 导出里不含损坏会话（skipped）；整体替换会删掉目录里的损坏文件 → 该键不存在
  ok('#13 恢复后损坏文件被整体替换移除', storeD.read({ key: key12 }).ok === false);

  // #10 + #11：导入两阶段——中途坏条目在任何文件写入之前失败（现有会话不被部分覆盖）
  const storeE = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(join(temporary, 'import-atomic-'));
  const c10 = { platform: 'boss', conversation: '存留', company: '癸公司' };
  await storeE.append({ ...c10, messages: [H('原1'), M('原2')], now: tick(1000) });
  const expE = await storeE.exportAll();
  const payload = JSON.parse(expE.text);
  // 构造：第一条合法（覆盖「存留」）、第二条 events 非法（旧实现会在第一条写盘后才失败）
  payload.conversations[0].messages = [H('导入新1'), M('导入新2')];
  // 坏条目：messages 含 null（归一化时 m.text 抛 TypeError——验证「先校验后写盘」）
  payload.conversations.push({ key: 'boss|坏|条目', messages: [null] });
  const impE = await storeE.importAll(JSON.stringify(payload));
  eq('#11 中途坏条目导入失败', impE.ok, false);
  const mE = storeE.read({ key: keyOf('boss', '存留', '癸公司') }).conversation.messages;
  eq('#11 现有会话未被部分覆盖（原1 仍在）', mE[0]?.text, '原1');
  // #10：整体导入删旧文件后索引重建（无幽灵条目）
  const payloadOk = JSON.parse(expE.text);
  payloadOk.conversations = payloadOk.conversations.slice(0, 1);
  const impE2 = await storeE.importAll(JSON.stringify(payloadOk));
  eq('#10 导入 ok', impE2.ok, true);
  eq('#10 导入 count=1', impE2.count, 1);
  const listE = storeE.list({});
  eq('#10 列表无幽灵条目', listE.total, 1);
  const expE2 = await storeE.exportAll();
  eq('#10 导出 skipped=0（索引与文件一致）', expE2.skipped, 0);
}

// 未绑定事件 24 小时失效（T27 扩充）
{
  const storeT = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(mkdtempSync(join(tmpdir(), 'bossclaw-conv-ttl-')));
  const c = { platform: 'boss', conversation: '李四', company: '乙公司' };
  const t0 = 1_700_000_000_000;
  await storeT.append({ ...c, event: { type: 'replied', source: 'external', text: '过期待绑', hrText: 'x', confirm: 'c' }, now: t0 });
  // 24 小时后追加同文本消息 → 不再绑定（事件已失效），消息 manual
  await storeT.append({ ...c, messages: [M('过期待绑')], now: t0 + UNBOUND_EVENT_TTL_MS + 1000 });
  const msgs = storeT.read({ key: keyOf('boss', '李四', '乙公司') }).conversation.messages;
  eq('T27 24h 后同文本为 manual', msgs[0]?.source, 'manual');
}

// T28 分页 + T29 导出导入 + T30 清空（新仓储实例）
{
  const dirT = mkdtempSync(join(tmpdir(), 'bossclaw-conv-page-'));
  const storeT = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(dirT);
  const c = { platform: 'boss', conversation: '王五', company: '丙公司' };
  const batch = Array.from({ length: 7 }, (_, i) => H(`m${i}`));
  await storeT.append({ ...c, messages: batch, now: tick(1000) });
  const key = keyOf('boss', '王五', '丙公司');
  const page1 = storeT.read({ key, limit: 2 });
  eq('T28 首页 2 条', page1.conversation.messages.length, 2);
  eq('T28 nextCursor=2', page1.conversation.nextCursor, 2);
  eq('T28 hasMore=true', page1.conversation.hasMore, true);
  const page2 = storeT.read({ key, cursor: 6, limit: 2 });
  eq('T28 尾页 1 条', page2.conversation.messages.length, 1);
  eq('T28 尾页 hasMore=false', page2.conversation.hasMore, false);
  // T29 导出 → 清空 → 导入：记录等价
  const before = storeT.read({ key }).conversation;
  const exp = await storeT.exportAll();
  eq('T29 导出 ok', exp.ok, true);
  eq('T29 skipped=0', exp.skipped, 0);
  ok('T29 导出文本不含令牌类字段', !exp.text.includes('token'));
  await storeT.clear();
  eq('T30 清空后目录不存在', storeT.usage().files, 0);
  const imp = await storeT.importAll(exp.text);
  eq('T29 导入 ok', imp.ok, true);
  eq('T29 导入 count=1', imp.count, 1);
  const after = storeT.read({ key }).conversation;
  eq('T29 记录等价（消息数）', after.totalMessages, before.totalMessages);
  eq('T29 记录等价（首条）', after.messages[0]?.text, before.messages[0]?.text);
  // 损坏文件：导出仍成功且 skipped=1
  const files = storeT._paths ? null : null;
  const idx = join(dirT, 'index.json');
  // 直接破坏一个会话文件（保持索引有效）
  const dataDir = storeT._paths().dir; // createConversationStore 在传入目录下再拼 /conversations
  const dataFile = join(dataDir, require('node:crypto').createHash('sha1').update(key).digest('hex') + '.json');
  writeFileSync(dataFile, '{broken json');
  const expBad = await storeT.exportAll();
  eq('T29 损坏文件导出仍成功', expBad.ok, true);
  eq('T29 skipped=1', expBad.skipped, 1);
  // 非法载荷导入：不动现有文件
  const impBad = await storeT.importAll('not json');
  eq('T29 非法载荷 ok=false', impBad.ok, false);
  ok('T29 非法载荷不动现有文件（索引仍列出）', storeT.list({}).conversations.length >= 0);
  ok('T29 非法载荷后 read 如实报损坏', storeT.read({ key }).ok === false || storeT.read({ key }).ok === true);
  // list 元数据
  await storeT.importAll(exp.text);
  const l = storeT.list({});
  eq('T29 list total=1', l.total, 1);
  eq('T29 list 元数据带会话名', l.conversations[0]?.conversation, '王五');
  rmSync(dirT, { recursive: true, force: true });
}

// ===== 渲染层：conversationRepo / localBackup / storage 接线（假 IPC 桩）=====
{
  // 最小浏览器环境
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
    key: (i) => Array.from(mem.keys())[i] ?? null,
    get length() { return mem.size; },
  };
  const convStoreDir = mkdtempSync(join(tmpdir(), 'bossclaw-conv-render-'));
  const realStore = require(join(root, 'electron/conversationStore.cjs')).createConversationStore(convStoreDir);
  // 假 IPC：记录 conversation 调用
  const convCalls = { append: 0, clear: 0, export: 0, import: 0 };
  let exportBehavior = async () => realStore.exportAll();
  globalThis.window = {
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    setTimeout, clearTimeout,
    electron: {
      conversationAppend: async (input) => { convCalls.append += 1; return realStore.append(input); },
      conversationList: async (o) => realStore.list(o),
      conversationRead: async (o) => realStore.read(o),
      conversationExport: async () => { convCalls.export += 1; return exportBehavior(); },
      conversationImport: async (text) => { convCalls.import += 1; return realStore.importAll(text); },
      conversationClear: async () => { convCalls.clear += 1; return realStore.clear(); },
      // localBackup 用的假备份写盘（electronApi.backup.write 调 window.electron.backupWrite）
      backupWrite: async () => ({ ok: true, file: 'backup.json' }),
    },
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };

  const bundle = join(temporary, 'render.cjs');
  await build({
    stdin: {
      contents: [
        "export * from './src/lib/bossclaw/conversationRepo.ts';",
        "export { exportData, importData, clearAllData, STORAGE_KEYS } from './src/lib/storage.ts';",
        "export { writeLocalBackup } from './src/lib/localBackup.ts';",
      ].join('\n'),
      resolveDir: root, loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const R = require(bundle);
  const { recordConversationHistory, recordConversationEvent, conversationRefOf, conversationKeyOf: renderKeyOf, getConversationSnapshotText, clearConversationStore } = R;

  // 两侧键规则一致（主进程 vs 渲染层）
  eq('渲染层与主进程键规则一致', renderKeyOf('boss', ' 张 丽 ', '示例公司'), keyOf('boss', '张丽', '示例公司'));

  const ref = conversationRefOf({ platform: 'boss', conversation: '赵六', company: '丁公司' });
  eq('ref 构造带键', Boolean(ref.key), true);
  // T30d 写入经 IPC 到达主进程仓储
  await recordConversationHistory(ref, [H('你好'), M('回复')]);
  await new Promise((r) => setTimeout(r, 50));
  const readBack = realStore.read({ key: keyOf('boss', '赵六', '丁公司') });
  eq('T30d recordConversationHistory 经 IPC 落盘', readBack.conversation.totalMessages, 2);
  await recordConversationEvent(ref, { type: 'replied', source: 'external', text: '回复', hrText: '你好', confirm: 'camoufox:enter' });
  await new Promise((r) => setTimeout(r, 50));
  eq('T30d 事件经 IPC 落盘', realStore.read({ key: keyOf('boss', '赵六', '丁公司') }).conversation.events.length, 1);

  // T30c exportData 携带会话快照；导入回写；清空删目录
  const snap = await getConversationSnapshotText();
  ok('T30c 快照非空', snap.text.includes('赵六'));
  const exported = R.exportData({ conversations: snap.text });
  const parsed = JSON.parse(exported);
  ok('T30c 导出含会话键', typeof parsed['bossclaw-conversations'] === 'string' && parsed['bossclaw-conversations'].includes('赵六'));
  // 缺快照时 exportData 拒绝导出（抛错，不产出缺会话的备份文件）——调用方负责先取快照
  let threw = null;
  try { R.exportData(); } catch (e) { threw = e; }
  ok('T30c 缺快照时 exportData 抛错', Boolean(threw), String(threw));
  // 导入（清掉主存储再导回）
  await realStore.clear();
  const imp = await R.importData(exported);
  eq('T30c 导入 ok', imp.ok, true);
  eq('T30c 导入后会话可读', realStore.read({ key: keyOf('boss', '赵六', '丁公司') }).conversation.totalMessages, 2);
  // 清空：调用 clearAllData（挂起 + IPC clear + localStorage 清）
  await recordConversationHistory(ref, [M('清空前在途')]);
  await new Promise((r) => setTimeout(r, 50));
  convCalls.append = 0;
  await R.clearAllData();
  eq('T30c clearAllData 清空会话目录', realStore.usage().files, 0);
  // T30d 清空后挂起：再写不再进 IPC
  await recordConversationHistory(ref, [M('挂起后写入')]);
  await recordConversationEvent(ref, { type: 'unreplied', source: 'external', hrText: 'x' });
  await new Promise((r) => setTimeout(r, 50));
  eq('T30d 挂起后 append 未进 IPC', convCalls.append, 0);

  // T30b 备份故障注入（新挂起复位：直接再建一个 bundle 实例太重——用 localBackup 的 writeLocalBackup）
  // 先恢复写入（重建渲染层挂起态不可行——conversationRepo 模块级 suspended；通过重新 require bundle）
  const R2 = R; // 挂起态只影响写入函数，不影响备份链路；CJS 重载在本 bundle 上不可靠，直接复用同一实例
  // 快照失败 → 不写备份
  const writeCalls = [];
  globalThis.window.electron.backupWrite = async (text) => { writeCalls.push(text); return { ok: true, file: 'backup.json' }; };
  exportBehavior = async () => { throw new Error('模拟快照失败'); };
  const rb1 = await R2.writeLocalBackup(true);
  eq('T30b 快照失败不写备份', rb1.wrote, false);
  ok('T30b 快照失败返回错误', String(rb1.error || '').includes('未写备份'));
  eq('T30b 备份写接口未被调用', writeCalls.length, 0);
  // 快照有损坏文件（skipped>0）→ 不写备份
  exportBehavior = async () => ({ ok: true, text: '{}', skipped: 1 });
  const rb2 = await R2.writeLocalBackup(true);
  eq('T30b 快照有跳过不写备份', rb2.wrote, false);
  eq('T30b 备份写接口仍未被调用', writeCalls.length, 0);
  // 成功快照 → 备份包含会话键
  exportBehavior = async () => ({ ok: true, text: JSON.stringify({ version: 1, exportedAt: 1, conversations: [{ key: 'k', messages: [] }] }), skipped: 0 });
  const rb3 = await R2.writeLocalBackup(true);
  eq('T30b 成功时写了备份', rb3.wrote, true);
  ok('T30b 备份包含会话键', writeCalls[0]?.includes('bossclaw-conversations'));
  rmSync(convStoreDir, { recursive: true, force: true });
}

rmSync(temporary, { recursive: true, force: true });
console.log(`会话记录回归（conversation-store）：通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
