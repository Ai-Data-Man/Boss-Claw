// ghost-task-runs-regression.mjs —— 重启鬼卡片收口回归
//
// 为什么需要它（2026-12-07 用户亲证）：应用退出（崩溃/误关）后采集循环随渲染层消亡，
// 「running/queued」卡片永久挂在「采集中」（「隐身采集中 3/24」卡死，updatedAt 停在重启前）。
// 收口判据：updatedAt 早于本会话起点 = 遗留卡；活跃卡时间戳恒新，不得误杀。
//
// 用法：node scripts/ghost-task-runs-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-ghost-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  const outfile = join(temporary, 'ghost.cjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'bossclaw', 'ghostTaskRuns.ts')],
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const { collectGhostRunPatches } = require(outfile);

  const NOW = 1_000_000;
  const START = 900_000;
  const mk = (id, status, updatedAt, extra = {}) => ({ id, status, stage: 'queued', progress: 0, stageLabel: 'x', updatedAt, ...extra });

  // A1 遗留 running 卡（updatedAt 早于会话起点）→ 收口为 skipped + 中断标签
  const p1 = collectGhostRunPatches([mk('g1', 'running', START - 60_000)], START, NOW);
  ok('A1 遗留 running 卡收口为 skipped', p1.length === 1 && p1[0].id === 'g1' && p1[0].status === 'skipped');
  ok('A1 收口标签含中断与继续指引', /应用重启中断/.test(p1[0].stageLabel) && /继续/.test(p1[0].stageLabel));
  // A2 遗留 queued 卡同样收口（「开始/继续」置 queued 后重启，消费请求已随页面消亡）
  const p2 = collectGhostRunPatches([mk('g2', 'queued', START - 1)], START, NOW);
  ok('A2 遗留 queued 卡收口', p2.length === 1 && p2[0].status === 'skipped');
  // A3 活跃卡（updatedAt 晚于会话起点）不误杀——当年无条件收口写法的坑
  const p3 = collectGhostRunPatches([mk('live1', 'running', START + 5_000), mk('live2', 'queued', NOW)], START, NOW);
  ok('A3 本会话活跃卡不误杀（running/queued 均不动）', p3.length === 0, JSON.stringify(p3));
  // A4 终态卡不受影响
  const p4 = collectGhostRunPatches([mk('s1', 'success', START - 60_000), mk('s2', 'skipped', 0)], START, NOW);
  ok('A4 终态卡不受影响（含 updatedAt=0 的旧 skipped）', p4.length === 0);
  // A5 边界：updatedAt 恰等于会话起点（同一毫秒，视为本会话）不动
  const p5 = collectGhostRunPatches([mk('edge', 'running', START)], START, NOW);
  ok('A5 边界：updatedAt == 会话起点 不收口', p5.length === 0);
  // A6 空输入安全
  ok('A6 空输入安全', collectGhostRunPatches(null, START, NOW).length === 0 && collectGhostRunPatches([], START, NOW).length === 0);

  // A7 接线守卫：App 启动时调用（一次性）
  const app = readFileSync(join(root, 'src', 'App.tsx'), 'utf8');
  ok('A7 App 挂载时调用收口（一次性 effect）', /settleGhostTaskRuns\(\);/.test(app) && /SESSION_START/.test(app));
  ok('A7 收口结果写入 store（updateTaskRun）', /updateTaskRun\(p\.id,\s*p\)/.test(app));
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[重启鬼卡片回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
