// city-code-regression.mjs —— BOSS 城市码解析回归（城市码失效修复）
//
// 为什么需要它（2026-12-06 的教训）：
//   目标城市「襄阳」静默解析失败 → 搜索 URL 丢 city 参数 → BOSS 按账号定位城市（武汉）采集，
//   用户数日后才发现「怎么只有武汉」。失效是双重的：静态表没有该城市；运行时补全链
//   citysites.json 返回的 code 是数字、walkCityTree 只收字符串 → 整张表被丢弃。
//   本回归打包**真实** searchUrl.ts（不写平行实现），守住三件事：
//   ①已实测城市（襄阳）可解析且码值正确；②数字码兼容（热门表能进缓存）；
//   ③未识别城市有可见警告（Workbench message.warning）。
//
// 用法：node scripts/city-code-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-city-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  // 真实模块打包（node 可 require；@ 别名对齐 vite）
  const outfile = join(temporary, 'searchUrl.cjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'bossclaw', 'searchUrl.ts')],
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });

  // 被测脚本：注入假 window.electron.fetchUrl / localStorage 后 require 真实模块跑断言。
  // fetchUrl 返回**真实接口形态**（code 为数字的 26 热门城市）——这正是旧实现整表丢弃的输入。
  const runner = join(temporary, 'run.cjs');
  writeFileSync(runner, `
const assert = require('node:assert');
// 与接口实测一致的样本（2026-12-06 curl / 登录态 webview 双验证）：26 热门城市，code 为数字
const HOT = {
  code: 0, message: 'Success', zpData: [
    { name: '全国', code: 100010000, url: '/?city=100010000' },
    { name: '北京', code: 101010100, url: '/beijing/' },
    { name: '上海', code: 101020100, url: '/shanghai/' },
    { name: '广州', code: 101280100, url: '/guangzhou/' },
    { name: '深圳', code: 101280600, url: '/shenzhen/' },
    { name: '杭州', code: 101210100, url: '/hangzhou/' },
    { name: '佛山', code: 101280800, url: '/foshan/' },
    { name: '东莞', code: 101281600, url: '/dongguan/' },
    { name: '宁波', code: 101210400, url: '/ningbo/' },
    { name: '青岛', code: 101120200, url: '/qingdao/' },
  ],
};
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
let fetchedUrl = '';
globalThis.window = { electron: { fetchUrl: async (u) => { fetchedUrl = u; return { ok: true, text: JSON.stringify(HOT) }; } } };

const { resolveCityCode, buildJobSearchUrl, loadBossCityCodes } = require(${JSON.stringify(outfile)});

// A1：已实测城市（襄阳）码值正确 —— 101200400 是孝感（反例），不可推算
assert.strictEqual(resolveCityCode('襄阳'), '101200200', '襄阳码值');
assert.strictEqual(resolveCityCode('武汉'), '101200100', '武汉码值');

// A2：搜索 URL 携带城市码
const url = buildJobSearchUrl({ keyword: 'java', city: '襄阳' });
assert.ok(url.includes('city=101200200'), 'URL 应含 city=101200200，实际 ' + url);
assert.ok(url.includes('query=java'), 'URL 应含关键词');

// A3：数字码兼容 —— loadBossCityCodes 后静态表外热门城市可解析、缓存已写入
assert.strictEqual(resolveCityCode('佛山'), '', '前置：静态表应无佛山（否则 A3 无区分力）');
void loadBossCityCodes();
setTimeout(() => {
  assert.strictEqual(fetchedUrl, 'https://www.zhipin.com/wapi/zpgeek/common/data/citysites.json', '应拉取官方接口');
  assert.strictEqual(resolveCityCode('佛山'), '101280800', '数字码兼容：佛山应可解析');
  assert.strictEqual(resolveCityCode('东莞'), '101281600', '数字码兼容：东莞应可解析');
  const cached = JSON.parse(store.get('bossclaw-city-codes') || '{}');
  assert.ok(cached['佛山'] === '101280800', '缓存应写入（且为字符串码）');
  // 未识别城市仍返回空（兜底行为不变，靠可见警告提示）
  assert.strictEqual(resolveCityCode('不存在城市'), '', '未识别城市应返回空');
  console.log(JSON.stringify({ ok: true }));
  process.exit(0); // 不等 5s 看门狗——它会误伤成功路径
}, 50);
setTimeout(() => {
  console.error('超时：loadBossCityCodes 未在 5s 内完成');
  process.exit(1);
}, 5000);
`);

  const r = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 30000 });
  const runOk = r.status === 0 && /"ok":\s*true/.test(r.stdout || '');
  ok('A1–A3 真实模块断言（襄阳码值 / URL 含 city / 数字码兼容 + 缓存）', runOk,
    String(r.stderr || r.stdout || r.error || '').slice(-800));

  // A5：源码守卫
  const searchSrc = readFileSync(join(root, 'src', 'lib', 'bossclaw', 'searchUrl.ts'), 'utf8');
  ok('A5 静态表含实测襄阳码', /襄阳:\s*'101200200'/.test(searchSrc));
  ok('A5 walkCityTree 数字码兼容（String 化）', /String\(rawCode\)/.test(searchSrc));
  ok('A5 注释不再声称「补全全量城市编码」', !searchSrc.includes('补全全量城市编码'));
  const wb = readFileSync(join(root, 'src', 'pages', 'Workbench.tsx'), 'utf8');
  const badBlock = wb.slice(wb.indexOf('badCities') >= 0 ? wb.indexOf('BOSS 城市码校验') : 0, wb.indexOf('BOSS 城市码校验') + 900);
  ok('A5 未识别城市告警含 message.warning（可见）', /message\.warning\(\s*(tip|`|')/.test(badBlock));

  // A4 补充：本机已安装产物核对（存在时）。码表是**数据**，压缩不改名——用数据锚点
  // `襄阳:"101200200"` 核对（2026-12-06 教训：装没装上修复要看产物本体，不看构建目录）。
  const installedAsar = process.env.BOSSCLAW_INSTALLED_ASAR
    || (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'BossClaw', 'resources', 'app.asar')
      : null);
  if (installedAsar && existsSync(installedAsar)) {
    try {
      const require_ = createRequire(import.meta.url);
      const asar = require_('@electron/asar');
      const entries = asar.listPackage(installedAsar).map(String);
      let installedHit = false;
      for (const e of entries.filter((x) => /\.js$/.test(x))) {
        try {
          const text = asar.extractFile(installedAsar, e.replace(/^[\\/]+/, '')).toString('utf8');
          if (text.includes('101200200') && text.includes('襄阳')) { installedHit = true; break; }
        } catch { /* skip */ }
      }
      ok('A4 本机已安装产物含实测襄阳码', installedHit, `已安装产物仍是旧版时本项失败 —— ${installedAsar}`);
    } catch (e) {
      ok('A4 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[城市码解析回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
