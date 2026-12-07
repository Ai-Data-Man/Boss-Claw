// settings-platform-refresh-regression.mjs —— 招聘平台隐身状态陈旧修复守卫
//
// 为什么需要它（2026-12-07 的教训）：
//   用户切到 Camoufox 引擎并扫码登录后，设置→招聘平台仍显示「隐身引擎未就绪」、
//   非 BOSS 登录只能走 webview。根因：平台行隐身状态只在设置页挂载时探测一次，
//   桥热身期打开页面把「未就绪」钉死（首进常驻不重挂载）；「检测状态」按钮只刷引擎
//   总态不刷平台行；webview 登录态有 5s 轮询而隐身态没有——两套登录态 UI 新鲜度不对称。
//   本回归守住三处布线：①refreshCamoufox 连带刷新平台行；②5s 轮询含 Camoufox 模式
//   静默自愈分支；③webview 登录按钮有双通道区分提示。
//
// 用法：node scripts/settings-platform-refresh-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  const src = readFileSync(join(root, 'src', 'pages', 'Settings.tsx'), 'utf8');
  // ① refreshCamoufox 连带刷新平台行（手动「检测状态」与挂载路径统一获得全量刷新）
  const refreshBody = src.slice(src.indexOf('const refreshCamoufox'), src.indexOf('const refreshAllPlatformStatus'));
  ok('① refreshCamoufox 连带刷新平台隐身状态', /refreshAllPlatformStatus\(\)/.test(refreshBody),
    'refreshCamoufox 体内应调用 refreshAllPlatformStatus()');
  // ② 5s 轮询含 Camoufox 模式静默自愈（读 live 配置避免闭包陈旧 + 节流拍计数）
  const pollStart = src.indexOf('const wvTimer = setInterval');
  const pollBody = src.slice(pollStart, src.indexOf('return () => clearInterval(wvTimer)', pollStart));
  ok('② 轮询含隐身状态自愈分支（Camoufox 模式）', /engineMode === 'camoufox'/.test(pollBody) && /refreshCamoufox\(true\)/.test(pollBody),
    '轮询体内应有 engineMode 判定 + 静默刷新');
  ok('② 自愈分支读 live 配置（闭包不陈旧）', /useSettingsStore\.getState\(\)\.config\.engineMode/.test(pollBody));
  ok('② 自愈节流（非每拍刷新）', /cfxPollTick/.test(pollBody) && /% 6 === 0/.test(pollBody));
  // ③ webview 登录按钮有双通道区分提示
  const btnAt = src.indexOf("{wvLoggedIn ? '已登录' : '扫码登录'}");
  const btnCtx = btnAt > 0 ? src.slice(Math.max(0, btnAt - 600), btnAt) : '';
  ok('③ webview 登录按钮有双通道区分提示', /隐身扫码登录/.test(btnCtx) && /Tooltip/.test(btnCtx));

  // ④ preload 必须把 platform 参数透传给主进程（2026-12-07 真凶：参数被丢弃 →
  //    所有平台的状态都按 boss 查 → 扫过 BOSS 后四平台全显示「隐身已登录」，
  //    其它平台的「隐身扫码登录」被错误禁用，用户只能走 webview 登录）
  const preload = readFileSync(join(root, 'electron', 'preload', 'app.cjs'), 'utf8');
  ok('④ preload camoufoxStatus 透传 platform 参数',
    /camoufoxStatus:\s*\(platform\)\s*=>\s*ipcRenderer\.invoke\('jc:camoufox-status',\s*platform\)/.test(preload),
    '渲染层传了平台名，preload 不能把它丢掉');
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
}

console.log(`[招聘平台状态刷新回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
