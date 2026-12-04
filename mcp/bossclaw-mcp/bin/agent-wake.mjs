#!/usr/bin/env node
// bin/agent-wake.mjs —— 外部 Agent 唤醒脚本（外部 Agent 接管求职流程，提交 4）
// ---------------------------------------------------------------------------
// 在场形态（R13）：「领到任务即被唤起」。ZCode 的后台命令运行本脚本——
// 长轮询领任务（单次调用即心跳，窗口 90s）：领到任务 → 输出单行 JSON 到 stdout 并退出（exit 0），
// 由外层命令链唤起 ZCode 会话生成、回填（bossclaw_agent_submit），ZCode 再重新拉起本脚本，循环。
// 到总时限仍无任务 → 输出 idle 标记退出（exit 0）。桥不可用 / 记录失效 → 输出 error 到 stderr（exit 2）。
//
// 安全硬约束：**不打印信息文件内容、不在任何输出中带令牌**（token 只进请求头）。
// 用法：
//   node bin/agent-wake.mjs [--max-wait <ms>] [--limit <n>] [--auto-reply]
//     --max-wait  总时限（默认 1800000 = 30 分钟）
//     --limit     一次最多领取条数（默认 5，上限 5——批次协议，见 MCP README）
//     --auto-reply 假 Agent 模式：对每个未过期任务回填固定内容（联调用，不生成真回复）
import { readControlBridgeInfo, bridgeRequest } from '../src/context.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] != null ? args[i + 1] : null;
};
const MAX_WAIT_MS = Math.max(0, Number(flag('max-wait', 1_800_000)) || 1_800_000);
const LIMIT = Math.min(Math.max(1, Number(flag('limit', 5)) || 5), 5);
const AUTO_REPLY = args.includes('--auto-reply');

const now = () => Date.now();

async function fetchBatch(waitMs) {
  const res = await bridgeRequest(
    { ...(await readControlBridgeInfo()) },
    'POST',
    '/action',
    { action: 'agentTasks', params: { waitMs, includeMessages: true, limit: LIMIT } },
    waitMs + 20_000,
  );
  return res;
}

/** 控制桥响应（bridgeRequest 的 {ok, data} 形态）→ { tasks, stats, expired } */
function parseBatch(res) {
  if (!res || !res.ok) return null;
  const payload = res.data || {};
  const next = payload.next || {};
  const tasks = Array.isArray(next.tasks) ? next.tasks : [];
  return {
    tasks,
    stats: next.stats || {},
    expired: 0, // 由 tasks 的 deadlineAt 现算（桥不单独上报）
  };
}

function out(line) {
  process.stdout.write(line + '\n');
}

async function autoReply(task) {
  const isReplyTask = task.jsonMode === true && /跟聊/.test(String(task.purpose || ''));
  const content = isReplyTask
    ? JSON.stringify({ outcome: 'continue', reply: '收到您的消息，我想进一步了解岗位的具体工作内容，方便详细交流，谢谢。', send_resume: false, interview: false })
    : '{}';
  return bridgeRequest(
    { ...(await readControlBridgeInfo()) },
    'POST',
    '/action',
    { action: 'agentSubmit', params: { id: task.id, content } },
    30_000,
  );
}

(async () => {
  const started = now();
  try {
    for (;;) {
      // 总时限按剩余时间收紧本轮长轮询（QA 🟡）：否则小 --max-wait 也要等满 55s 粒度才判定
      const remaining = MAX_WAIT_MS - (now() - started);
      if (remaining <= 0) {
        out(JSON.stringify({ type: 'idle', waitedMs: now() - started }));
        process.exit(0);
      }
      const res = await fetchBatch(Math.min(55_000, remaining));
      if (!res || !res.ok) {
        // 桥不可用 / 记录失效：报因并退出（提示不含令牌；错误串本身可能含路径，不含 secret）
        const err = String((res && res.error) || '控制桥请求失败');
        process.stderr.write(JSON.stringify({ type: 'error', error: err }) + '\n');
        process.exit(2);
      }
      const batch = parseBatch(res);
      const tasks = (batch?.tasks || []).filter((t) => (t.deadlineAt ?? 0) > now());
      const expired = (batch?.tasks || []).length - tasks.length;
      if (tasks.length) {
        const ordered = [...tasks].sort((a, b) => (a.deadlineAt ?? 0) - (b.deadlineAt ?? 0));
        if (AUTO_REPLY) {
          const submitted = [];
          for (const t of ordered) {
            const r = await autoReply(t);
            submitted.push({ id: t.id, applied: Boolean(r && r.ok) });
          }
          out(JSON.stringify({ type: 'tasks', tasks: ordered, expired, stats: batch?.stats || {}, autoReply: submitted }));
          // 假 Agent 模式继续轮询直到总时限（联调用）
          if (now() - started < MAX_WAIT_MS) continue;
          out(JSON.stringify({ type: 'idle', waitedMs: now() - started }));
          process.exit(0);
        }
        // 真实模式：领到即退出（唤起 ZCode 会话由外层命令链负责）
        out(JSON.stringify({
          type: 'tasks',
          tasks: ordered.map((t) => ({ ...t, remainingMs: Math.max(0, (t.deadlineAt ?? 0) - now()) })),
          expired,
          stats: batch?.stats || {},
        }));
        process.exit(0);
      }
      if (now() - started >= MAX_WAIT_MS) {
        out(JSON.stringify({ type: 'idle', waitedMs: now() - started }));
        process.exit(0);
      }
    }
  } catch (e) {
    process.stderr.write(JSON.stringify({ type: 'error', error: String((e && e.message) || e) }) + '\n');
    process.exit(2);
  }
})();
