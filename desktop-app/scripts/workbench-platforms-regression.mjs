// workbench-platforms-regression.mjs —— 工作台平台多选持久化回归
//
// 为什么需要它（2026-12-18 实测）：平台多选此前是 Workbench 组件 useState，
// 应用每次重启都回落成仅首个启用平台（BOSS），用户勾选的猎聘/智联静默丢失，
// 当批采集因此只跑 BOSS（38 张采集任务卡全是 cr_boss_*，无一 cr_liepin/cr_zhaopin）。
//
// 本回归守住两组不变量（全部加载真实源码，非副本）：
//   ① sanitizeSelectedPlatforms：非法/已禁用平台剔除、去重、按平台优先级稳定排序、
//      空值回填首个启用平台（与从未选择过的旧行为一致）
//   ② 选择经 useAppStore persist 真实落 localStorage（bossclaw-app 键），
//      模块重载（=应用重启）后读回一致；运行时探测字段仍不持久化（partialize 不变量）
//
// 用法：node scripts/workbench-platforms-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-wbpf-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + JSON.stringify(detail) : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eqArr = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

try {
  const buildBundle = async (entry, outfile) => build({
    stdin: { contents: entry, loader: 'ts', resolveDir: root },
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
  });

  // ===== ① sanitizeSelectedPlatforms（真实 platforms.ts）=====
  const pureOut = join(temporary, 'pure.cjs');
  await buildBundle("export * from './src/lib/bossclaw/platforms';", pureOut);
  const p = require(pureOut);

  const cfg = (over = {}) => ({
    platforms: {
      boss: { enabled: true, priority: 1 },
      liepin: { enabled: true, priority: 2 },
      zhaopin: { enabled: true, priority: 3 },
      job51: { enabled: false, priority: 4 },
      ...over,
    },
  });

  ok('null/undefined/非数组回填首个启用平台',
    eqArr(p.sanitizeSelectedPlatforms(null, cfg()), ['boss'])
    && eqArr(p.sanitizeSelectedPlatforms(undefined, cfg()), ['boss'])
    && eqArr(p.sanitizeSelectedPlatforms('boss', cfg()), ['boss'])
    && eqArr(p.sanitizeSelectedPlatforms({}, cfg()), ['boss']));
  ok('已勾选的启用平台原样保留（优先级序）', eqArr(p.sanitizeSelectedPlatforms(['boss', 'liepin'], cfg()), ['boss', 'liepin']));
  ok('乱序输入按平台优先级稳定排序', eqArr(p.sanitizeSelectedPlatforms(['zhaopin', 'liepin'], cfg()), ['liepin', 'zhaopin']));
  ok('已禁用平台被剔除', eqArr(p.sanitizeSelectedPlatforms(['boss', 'job51'], cfg()), ['boss']));
  ok('非法值与重复项被剔除', eqArr(p.sanitizeSelectedPlatforms(['liepin', 'liepin', 'xx', 42, null], cfg()), ['liepin']));
  ok('所选平台全被禁用时回退其余启用平台',
    eqArr(p.sanitizeSelectedPlatforms(['job51'], cfg({ boss: { enabled: false, priority: 1 } })), ['liepin']));
  ok('无任何启用平台时兜底 boss（沿用旧默认）',
    eqArr(p.sanitizeSelectedPlatforms(null, { platforms: { boss: { enabled: false } } }), ['boss']));

  // ===== ② 持久化往返（真实 useAppStore + persistSafe，localStorage 用桩）=====
  // 假 localStorage / window / document 须在 require（模块执行）之前注入
  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };
  globalThis.window = { addEventListener: () => {} };
  globalThis.document = { addEventListener: () => {}, visibilityState: 'visible' };

  const storeOut = join(temporary, 'store.cjs');
  await buildBundle("export * from './src/store/useAppStore';", storeOut);
  const storePath = require.resolve(storeOut);

  const s1 = require(storeOut);
  ok('初始未选择时为 null（读方回填默认）', s1.useAppStore.getState().workbenchPlatforms == null);
  s1.useAppStore.getState().setWorkbenchPlatforms(['boss', 'liepin']);
  await sleep(600); // persistSafe 写防抖（默认 250ms）
  const persisted = storageMap.has('bossclaw-app') ? JSON.parse(storageMap.get('bossclaw-app')) : null;
  ok('选择真实写入 bossclaw-app 键', eqArr(persisted?.state?.workbenchPlatforms, ['boss', 'liepin']),
    persisted?.state?.workbenchPlatforms);
  ok('运行时探测字段仍不持久化（partialize 不变量）',
    persisted && !('bridgeStatus' in persisted.state) && !('platformLogins' in persisted.state)
    && !('currentAction' in persisted.state) && !('bossLoggedIn' in persisted.state));

  delete require.cache[storePath]; // 模拟应用重启：全新模块实例从 localStorage 再水化
  const s2 = require(storeOut);
  ok('重启（模块重载）后勾选保持', eqArr(s2.useAppStore.getState().workbenchPlatforms, ['boss', 'liepin']),
    s2.useAppStore.getState().workbenchPlatforms);
  ok('重启后读取路径净化仍生效',
    eqArr(p.sanitizeSelectedPlatforms(s2.useAppStore.getState().workbenchPlatforms, cfg()), ['boss', 'liepin'])
    && eqArr(p.sanitizeSelectedPlatforms(s2.useAppStore.getState().workbenchPlatforms, cfg({ liepin: { enabled: false, priority: 2 } })), ['boss']));

  console.log(`\n${fails.length ? '❌' : '✅'} workbench-platforms-regression: ${pass} passed, ${fails.length} failed`);
  for (const f of fails) console.log('  - ' + f);
  process.exitCode = fails.length ? 1 : 0;
} catch (e) {
  console.error('❌ workbench-platforms-regression 执行异常：', e);
  process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
