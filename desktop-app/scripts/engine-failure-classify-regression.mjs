// engine-failure-classify-regression.mjs —— Camoufox 引擎永久性失败分类回归（自动沟通止损）
//
// 为什么需要它（2026-12-07 的教训）：
//   本机 Camoufox 内核从未下载（/status 探测 kernel:"none"）→ 自动沟通把「内核未装」这类
//   **永久性**故障当瞬态故障处理：重启 3 轮 × 8s 白等后以「多次重启失败」收口，日志与岗位
//   错误都不告诉用户「去设置页装内核」。本回归守住三件事：①分类函数对永久/瞬态消息的
//   判定（正反例）；②chatWithEngineRecovery 确实接入分类并首轮止损；③岗位错误文案携带原因。
//
// 用法：node scripts/engine-failure-classify-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-engine-fail-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  const outfile = join(temporary, 'camoufox.cjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'bossclaw', 'camoufox.ts')],
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const { isPermanentCamoufoxFailure } = require(outfile);

  // A1 永久类消息（main.cjs startCamoufoxBridge 的真实文案）→ true
  const PERMANENT = [
    '隐身引擎未就绪：暂未下载 Camoufox 内核，请安装 Camoufox 隐身引擎内核：pip install "camoufox[geoip]" && camoufox fetch',
    '未检测到 Python 环境',
    '隐身引擎依赖安装中，请稍候再试',
    '隐身引擎未就绪：请安装 Camoufox 原生内核',
  ];
  for (const m of PERMANENT) {
    ok(`A1 永久类消息判 true（${m.slice(0, 14)}…）`, isPermanentCamoufoxFailure(m) === true);
  }
  // A2 瞬态/无消息 → false（仍交给自愈重启）
  const TRANSIENT = [
    '',
    undefined,
    null,
    'HTTP request failed: 500',
    'fetch failed',
    'socket hang up',
    '主进程未暴露 camoufoxRestart 接口',
  ];
  for (const m of TRANSIENT) {
    ok(`A2 瞬态消息判 false（${String(m).slice(0, 14) || '空'}）`, isPermanentCamoufoxFailure(m) === false);
  }

  // A3 源码守卫：chatWithEngineRecovery 接入分类（首轮止损）+ 岗位错误携带原因
  const store = readFileSync(join(root, 'src', 'store', 'useAutoChatStore.ts'), 'utf8');
  ok('A3 引擎自愈接入永久性分类（not-ready 即止损）', /isPermanentCamoufoxFailure\(restartMsg\)/.test(store));
  ok('A3 止损路径携带 deadReason（供岗位错误/日志使用）', /deadReason/.test(store));
  ok('A3 岗位失败文案区分永久性（未就绪：原因）与瞬态（多次重启失败）',
    /Camoufox 引擎未就绪：\$\{initial\.deadReason\}/.test(store) && /Camoufox 引擎多次重启失败/.test(store));
  const camoufoxSrc = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'camoufox.ts'), 'utf8');
  ok('A3 分类函数导出（纯函数、可单测）', /export function isPermanentCamoufoxFailure/.test(camoufoxSrc));

  // A4 本机已安装产物核对（存在时）：分类正则在压缩产物中以字面量保留（数据锚点）
  const installedAsar = process.env.BOSSCLAW_INSTALLED_ASAR
    || (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'BossClaw', 'resources', 'app.asar')
      : null);
  if (installedAsar && existsSync(installedAsar)) {
    try {
      const asar = require('@electron/asar');
      const entries = asar.listPackage(installedAsar).map(String);
      let hit = false;
      for (const e of entries.filter((x) => /\.js$/.test(x))) {
        try {
          const text = asar.extractFile(installedAsar, e.replace(/^[\\/]+/, '')).toString('utf8');
          if (/未检测到\\s\*Python\|隐身引擎未就绪\|暂未下载/.test(text) || (text.includes('暂未下载') && text.includes('isPermanentCamoufoxFailure'))) { hit = true; break; }
          // 压缩后函数名会改：退而求其次，正则字面量片段「暂未下载|未安装」必然保留
          if (/暂未下载\|未安装/.test(text)) { hit = true; break; }
        } catch { /* skip */ }
      }
      ok('A4 本机已安装产物含永久性失败分类', hit, `未命中时说明新包未安装 —— ${installedAsar}`);
    } catch (e) {
      ok('A4 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[引擎失败分类回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
