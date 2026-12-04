// test/agent-wake.mjs —— 唤醒脚本自检（外部 Agent 接管，提交 4）
// 起一个临时 HTTP 服务模拟控制桥的 /action，写临时信息文件（令牌为固定串），
// 以 BOSSCLAW_CONTROL_BRIDGE_FILE 指向它后运行 bin/agent-wake.mjs 断言行为。
// 用法：node test/agent-wake.mjs   （EXIT 0 = 全通过）
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'); // mcp/bossclaw-mcp
const wake = join(root, 'bin', 'agent-wake.mjs');
const TOKEN = 'fixed-test-token-not-a-secret';
const dir = mkdtempSync(join(tmpdir(), 'bossclaw-agent-wake-'));

// ===== 桩：模拟控制桥 /action =====
const state = { calls: [], submits: [] };
/** 可注入的下一批任务（agentTasks 响应） */
let nextTasks = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const auth = req.headers['x-bossclaw-token'];
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 空体 */ }
    state.calls.push({ url: req.url, auth, action: body.action, params: body.params });
    if (req.url === '/action' && body.action === 'agentTasks') {
      const now = Date.now();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        applied: true,
        next: {
          online: true,
          tasks: nextTasks,
          stats: { pending: nextTasks.length, claimed: 0, answered: 0, timeouts: 0, cancelled: 0, unavailable: 0 },
        },
      }));
      return;
    }
    if (req.url === '/action' && body.action === 'agentSubmit') {
      state.submits.push(body.params);
      nextTasks = nextTasks.filter((t) => t.id !== body.params?.id); // 回填后移除（真实桥行为）
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ applied: true, message: '已回填' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// 信息文件：pid 用当前进程（isPidAlive 判活）
const infoFile = join(dir, 'control-bridge.json');
writeFileSync(infoFile, JSON.stringify({ port, token: TOKEN, pid: process.pid, startedAt: Date.now() }));

const env = { ...process.env, BOSSCLAW_CONTROL_BRIDGE_FILE: infoFile };
/** 异步运行唤醒脚本（不能用 spawnSync：它会冻结父进程事件循环，桩 server 无法响应） */
const run = (args = [], extraEnv = env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [wake, ...args], { env: extraEnv, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const timer = setTimeout(() => child.kill('SIGTERM'), 20_000);
  child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
});

// ===== ① 领到任务：输出单行 JSON 且不含令牌；按截止时间升序；过期任务不计入 =====
nextTasks = [
  { id: 't2', purpose: '跟聊回复', jsonMode: true, deadlineAt: Date.now() + 120_000, messages: [] },
  { id: 't1', purpose: '定制简历-草稿', jsonMode: true, deadlineAt: Date.now() + 240_000, messages: [] },
  { id: 't-expired', purpose: '旧任务', jsonMode: true, deadlineAt: Date.now() - 1000, messages: [] },
];
state.calls.length = 0;
const r1 = await run(['--max-wait', '5000']);
assert.equal(r1.status, 0, '领到任务退出码 0');
const lines = String(r1.stdout || '').trim().split('\n').filter(Boolean);
assert.equal(lines.length, 1, '输出单行 JSON');
const payload1 = JSON.parse(lines[0]);
assert.equal(payload1.type, 'tasks');
assert.equal(payload1.expired, 1, '过期任务不计入任务列表但计入 expired 计数');
assert.deepEqual(payload1.tasks.map((t) => t.id), ['t2', 't1'], '按截止时间升序');
assert.ok(payload1.tasks.every((t) => typeof t.remainingMs === 'number' && t.remainingMs > 0), '每条任务带 remainingMs');
assert.ok(!String(r1.stdout).includes(TOKEN), 'stdout 不含令牌');
assert.ok(!String(r1.stderr).includes(TOKEN), 'stderr 不含令牌');
assert.ok(state.calls.every((c) => c.auth === TOKEN), '令牌只出现在请求头');
const firstCall = state.calls.find((c) => c.action === 'agentTasks');
assert.ok(firstCall, '经 /action 调 agentTasks');
assert.equal(firstCall.params.limit, 5, '默认 limit=5');
console.log('PASS ① 领到任务：单行 JSON、不含令牌、升序、过期不计入、心跳头');

// ===== ② --limit 超过 5 时按 5 发送 =====
state.calls.length = 0;
nextTasks = [];
await run(['--max-wait', '1', '--limit', '50']);
const limitCall = state.calls.find((c) => c.action === 'agentTasks');
assert.equal(limitCall.params.limit, 5, '--limit 上限 5');
console.log('PASS ② --limit 超过 5 时按 5 发送');

// ===== ③ 无任务到总时限：输出空闲标记 =====
nextTasks = [];
const r3 = await run(['--max-wait', '1500']);
assert.equal(r3.status, 0, '空闲退出码 0');
const payload3 = JSON.parse(String(r3.stdout || '').trim());
assert.equal(payload3.type, 'idle', '输出空闲标记');
assert.ok(typeof payload3.waitedMs === 'number', '带等待时长');
console.log('PASS ③ 总时限到输出 idle 标记');

// ===== ④ 假 Agent 模式：回填请求到达桥（跟聊任务回填合法决策 JSON）=====
state.submits.length = 0;
nextTasks = [
  { id: 'reply-1', purpose: '跟聊回复', jsonMode: true, deadlineAt: Date.now() + 60_000, messages: [] },
  { id: 'other-1', purpose: '定制简历-草稿', jsonMode: true, deadlineAt: Date.now() + 60_000, messages: [] },
];
const r4 = await run(['--auto-reply', '--max-wait', '800']);
assert.equal(r4.status, 0);
assert.equal(state.submits.length, 2, '两个任务都回填');
const replySubmit = state.submits.find((s) => s.id === 'reply-1');
const otherSubmit = state.submits.find((s) => s.id === 'other-1');
const replyJson = JSON.parse(replySubmit.content);
assert.equal(replyJson.outcome, 'continue', '跟聊任务回填合法决策 JSON');
assert.equal(typeof replyJson.reply, 'string');
assert.equal(otherSubmit.content, '{}', '其余任务回填 {}');
const out4 = JSON.parse(String(r4.stdout || '').trim().split('\n').filter(Boolean).find((l) => l.includes('"type":"tasks"'))); // tasks 行（末行可能是 idle）
assert.ok(out4.autoReply && out4.autoReply.every((x) => x.applied), '输出回填结果摘要');
console.log('PASS ④ 假 Agent 模式：回填到达桥、跟聊回填决策 JSON、其余 {}');

// ===== ⑤ 桥不可用（信息文件缺失）：stderr 输出 error、退出码 2 =====
// BOSSCLAW_USERDATA 隔离（QA 🟡 非闭包缺陷）：宿主有活桥时，显式文件缺失会按候选链
// 回退到真实 userData 命中活桥，用例就不「不可用」了——把整条链骗到空目录。
const envBad = { ...process.env, BOSSCLAW_CONTROL_BRIDGE_FILE: join(dir, 'no-such-file.json'), BOSSCLAW_USERDATA: join(dir, 'empty-userdata') };
const r5 = await run([], envBad);
assert.equal(r5.status, 2, '桥不可用退出码 2');
const err5 = JSON.parse(String(r5.stderr || '').trim().split('\n').filter(Boolean).at(-1));
assert.equal(err5.type, 'error', 'stderr 输出 error 标记');
assert.ok(!String(r5.stderr).includes(TOKEN), '错误输出不含令牌');
console.log('PASS ⑤ 桥不可用：stderr error、exit 2、不含令牌');

server.close();
rmSync(dir, { recursive: true, force: true });
console.log('唤醒脚本自检：全部通过');
