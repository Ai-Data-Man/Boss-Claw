// tasks-delete-confirm-regression.mjs —— 任务进度页「删除任务」确认交互回归（修复 spec v2）
//
// 为什么需要它（2026-12-06 的教训）：
//   「删除任务」原用 Popconfirm。系统开启「减少动画」时 rc-trigger 的 ready 标志卡在 false，
//   确认框被渲染到屏幕外（left:-1000vw）——用户点删除毫无反馈。第一版修复（给弹层做事后
//   定位修补）只断言了「x>0」，漏掉了「右侧溢出视口」「确认按钮点不到」「弹过一次后不再出现」
//   三个缺陷，直接漏到用户。本脚本把这三条做成硬断言，防止同类修复再次带病合入。
//
// 做法：真实 Electron + 真实 antd + 真实 Tasks 组件 + 固定测试数据（不依赖用户数据），
//       在「减少动画」开 / 关两种环境下各跑一遍（缺陷由该系统偏好触发，必须两种都覆盖）。
//
// 用法：node scripts/tasks-delete-confirm-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-tasks-del-'));
const bundle = join(temporary, 'ui.js');
const htmlPath = join(temporary, 'ui.html');
const entry = join(temporary, 'main.cjs');

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

try {
  await build({
    stdin: {
      contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider, App as AntApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { getTheme } from './src/theme';
import { useDataStore } from './src/store/useDataStore';
import { useSettingsStore } from './src/store/useSettingsStore';
import { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
import { installAntdPopupAlignGuard } from './src/lib/antdPopupAlignGuard';
import Tasks from './src/pages/Tasks';

// 与应用启动一致：全局安装弹层对齐守卫（守卫只管 Select；本用例验证它不干扰删除确认）
installAntdPopupAlignGuard();

useSettingsStore.setState({ config: { ...DEFAULT_CONFIG } as any });
const now = Date.now();
const mkRun = (id: string, status: string, label: string): any => ({
  id, directionId: 'd1', directionName: 'AI 应用开发工程师', directionPriority: 1, directionScore: 75,
  keyword: 'AI 应用开发工程师', location: '武汉', employmentType: '不限',
  attempts: 0, status, stage: 'queued', progress: 0, stageLabel: label, processed: 0, discovered: 0,
  analyzed: 0, failed: 0, error: '', createdAt: now, updatedAt: now,
});
useDataStore.setState({ taskRuns: [
  mkRun('cr_boss_已停止任务_武汉_不限', 'skipped', '已停止（未完成）'),
  mkRun('cr_boss_执行中任务_武汉_不限', 'running', '采集中'),
] });

const host = document.createElement('div');
document.body.appendChild(host);
createRoot(host).render(
  <ConfigProvider locale={zhCN} theme={getTheme('light')}>
    <AntApp><Tasks /></AntApp>
  </ConfigProvider>
);

const rectOf = (el: Element | null | undefined) => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
};
const fullyIn = (r: null | ReturnType<typeof rectOf>) =>
  !!r && r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
const centerClickable = (el: Element | null | undefined) => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!at && (at === el || el.contains(at));
};
const humanClick = (el: Element) => {
  const r = el.getBoundingClientRect();
  const o: any = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, view: window };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mousedown', o));
  el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mouseup', o));
  el.dispatchEvent(new MouseEvent('click', o));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const btnByText = (root: ParentNode, re: RegExp) => [...root.querySelectorAll('button')].find((b) => re.test((b.textContent || '').replace(/\\s+/g, '')));

// 取「已停止任务」那一行的删除按钮
const stoppedDeleteBtn = () => {
  const row = [...document.querySelectorAll('.task-row')].find((r) => /已停止（未完成）/.test(r.textContent || ''));
  return row ? [...row.querySelectorAll('button')].find((b) => /删除/.test(b.textContent || '')) : null;
};

// 「当前可见的确认弹窗」：Modal.confirm 关闭后 DOM 要等离场动画结束（afterClose）才卸载，
// 「减少动画」环境下动画时长≈0 但卸载仍可能滞后一拍 —— 判定必须看可见性而非节点存在。
const visibleModal = () => [...document.querySelectorAll('.ant-modal')].find((m) => {
  const r = m.getBoundingClientRect();
  const wrap = m.closest('.ant-modal-wrap');
  const wrapCs = wrap ? getComputedStyle(wrap) : null;
  return r.width > 0 && r.height > 0 && !/ant-zoom-(leave|appear|enter)\\b.*\\b(leave)\\b/.test(String(m.className)) && (!wrapCs || (wrapCs.display !== 'none' && wrapCs.visibility !== 'hidden'));
}) || null;
const waitModalOpen = async () => { let m = null; for (let i = 0; i < 60 && !m; i += 1) { await sleep(50); m = visibleModal(); } return m; };
const waitModalClosed = async () => { for (let i = 0; i < 80 && visibleModal(); i += 1) await sleep(50); return !visibleModal(); };

const results: any[] = [];
window.__run = async function () {
  // ===== A1–A5：连续 3 次打开/取消，每次都必须可见、完整在视口内、确认按钮可点 =====
  for (let round = 1; round <= 3; round += 1) {
    if (visibleModal()) throw new Error('第' + round + '次打开前：已有可见弹窗残留（上一轮未关闭）');
    const del = stoppedDeleteBtn();
    if (!del) throw new Error('找不到已停止任务的删除按钮');
    humanClick(del);
    let modal: Element | null = await waitModalOpen();
    if (!modal) throw new Error('第' + round + '次：点删除后未出现确认弹窗');
    await sleep(450); // 等进场动效结束再量位置
    modal = visibleModal() || modal;
    const mRect = rectOf(modal);
    const okBtn = btnByText(modal, /确认删除/);
    const cancelBtn = btnByText(modal, /取消/);
    const rec: any = { round, modalFullyIn: fullyIn(mRect), okBtnClickable: centerClickable(okBtn), rect: mRect, title: (modal.querySelector('.ant-modal-confirm-title') || modal).textContent?.trim().slice(0, 40) };
    results.push(rec);
    if (!rec.modalFullyIn) throw new Error('第' + round + '次：确认弹窗未完整落在视口内 ' + JSON.stringify(mRect) + ' vw=' + innerWidth + ' vh=' + innerHeight);
    if (!rec.okBtnClickable) throw new Error('第' + round + '次：「确认删除」按钮不可点');
    if (!cancelBtn) throw new Error('第' + round + '次：找不到「取消」按钮');
    // A5：取消 → 弹窗关闭 → 卡片仍在
    humanClick(cancelBtn);
    if (!(await waitModalClosed())) throw new Error('第' + round + '次：取消后弹窗未关闭');
    if (!stoppedDeleteBtn()) throw new Error('第' + round + '次：取消后任务卡片不应消失');
    await sleep(250);
  }

  // ===== A4：确认删除 → 卡片消失 =====
  humanClick(stoppedDeleteBtn()!);
  let modal: Element | null = await waitModalOpen();
  if (!modal) throw new Error('确认前：弹窗未出现');
  await sleep(450);
  humanClick(btnByText(modal, /确认删除/)!);
  await waitModalClosed();
  const runsAfter = useDataStore.getState().taskRuns.map((r: any) => r.id);
  if (runsAfter.some((id: string) => id.includes('已停止任务'))) throw new Error('确认删除后任务仍在：' + JSON.stringify(runsAfter));

  // ===== A6：执行中任务点删除 → 被拦截（不弹确认窗、卡片保留）=====
  const runningRow = [...document.querySelectorAll('.task-row')].find((r) => /采集中/.test(r.textContent || ''));
  const runningDel = runningRow ? [...runningRow.querySelectorAll('button')].find((b) => /删除/.test(b.textContent || '')) : null;
  if (!runningDel) throw new Error('找不到执行中任务的删除按钮');
  humanClick(runningDel);
  await sleep(700);
  if (visibleModal()) throw new Error('执行中任务不应弹出确认窗');
  if (!useDataStore.getState().taskRuns.some((r: any) => r.id.includes('执行中任务'))) throw new Error('执行中任务不应被删除');

  return { results, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches };
};
`,
      loader: 'tsx', resolveDir: root,
    },
    bundle: true, format: 'iife', platform: 'browser', outfile: bundle, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  writeFileSync(htmlPath, '<meta charset="utf-8"><div id="root"></div><script src="ui.js"></script>');
  // Electron 入口：**一个进程只跑一个环境**。
  // 环境用 Chromium 原生开关控制（不碰 CDP debugger）：argv 带 --force-prefers-reduced-motion 时
  // 强制「减少动画」开启；不带则跟随系统设置。原缺陷由「CSS 动画时长被压成 0」触发，必须用
  // 真实的浏览器级开关模拟，JS 侧 patch matchMedia 骗不过 Chromium 的动画引擎。
  // 夹具踩坑（本机实测，不再重蹈）：CDP webContents.debugger 在本机极不稳定——attach 后导航
  // ERR_FAILED / attach 永不 resolve / 带已 attach 的 debugger 销毁窗口进程崩溃（0xFFFFFEFD）。
  // 窗口 show:false 即可：本用例只量 DOM 几何与命中测试，不依赖真实可见窗口。
  writeFileSync(entry, `
const { app, BrowserWindow } = require('electron'); const fs = require('fs');
const reportPath = process.argv[2];
const report = { runs: [], fatal: null };
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1440, height: 900, webPreferences: { contextIsolation: false, nodeIntegration: false } });
  try {
    await win.loadFile(${JSON.stringify(htmlPath)});
    await new Promise((r) => setTimeout(r, 1500)); // 等首帧与守卫安装
    const res = await win.webContents.executeJavaScript('window.__run()');
    report.runs.push({ ok: true, ...res });
  } catch (e) {
    report.runs.push({ ok: false, error: String((e && e.message) || e) });
  } finally {
    fs.writeFileSync(reportPath, JSON.stringify(report));
    app.exit(0);
  }
});
`);

  // 两个独立 Electron 进程各跑一个环境（不碰 CDP debugger，见上方入口注释）
  const electronBin = process.env.BOSSCLAW_ELECTRON || require('electron');
  const spawnElectron = (args, reportFile) => spawnSync(electronBin, [entry, reportFile, ...args], {
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }, windowsHide: true, timeout: 120000, encoding: 'utf8',
  });
  const readRun = (file, label) => {
    try {
      const r = JSON.parse(readFileSync(file, 'utf8'));
      if (!r.runs || !r.runs.length) return { ok: false, error: label + '：入口未产出用例结果' };
      return r.runs[0];
    } catch (err) {
      return { ok: false, error: label + '：报告缺失（' + String((err && err.message) || err) + '）' };
    }
  };
  const judge = (tag, run, expectReduced) => {
    ok(`[${tag}] A1–A5 连续 3 次打开/取消：可见、完整在视口内、确认按钮可点`, run.ok === true, String(run.error || ''));
    if (run.ok !== true) return;
    if (expectReduced !== undefined) {
      ok(`[${tag}] 环境前提生效（reducedMotion=${expectReduced}）`, run.reducedMotion === expectReduced, '实际 ' + run.reducedMotion);
    }
    ok(`[${tag}] 3 轮弹窗均完整在视口内`, run.results.length === 3 && run.results.every((r) => r.modalFullyIn),
      JSON.stringify(run.results.map((r) => r.rect)));
    ok(`[${tag}] 3 轮「确认删除」均可点`, run.results.every((r) => r.okBtnClickable));
    ok(`[${tag}] 确认弹窗标题正确`, run.results.every((r) => /删除任务/.test(r.title)));
  };

  // ① 系统默认环境（跟随系统设置；因机而异，不强求 reducedMotion 取值）
  const sysReport = join(temporary, 'report-system.json');
  const p1 = spawnElectron([], sysReport);
  ok('[系统默认] Electron 进程正常退出', p1.status === 0, String(p1.stderr || '').slice(-600));
  judge('系统默认', readRun(sysReport, '系统默认'));

  // ② 强制「减少动画」开启 —— 触发原缺陷的环境。Chromium 原生开关，必须真的生效。
  const redReport = join(temporary, 'report-reduced.json');
  const p2 = spawnElectron(['--force-prefers-reduced-motion'], redReport);
  ok('[减少动画=开] Electron 进程正常退出', p2.status === 0, String(p2.stderr || '').slice(-600));
  judge('减少动画=开', readRun(redReport, '减少动画=开'), true);

  // ===== A9：源码守卫 =====
  const tasks = readFileSync(join(root, 'src', 'pages', 'Tasks.tsx'), 'utf8');
  ok('A9 任务删除确认不再使用 Popconfirm（不依赖 rc-trigger 弹层定位）', !/Popconfirm[\s\S]{0,200}onDeleteTask|onDeleteTask[\s\S]{0,300}<\/Popconfirm>/.test(tasks));
  ok('A9 任务删除确认使用 Modal.confirm', /const onDeleteTask[\s\S]*?Modal\.confirm\(/.test(tasks));
  ok('A9 删除前二次核对 running 状态', /onOk:[\s\S]*?cur\.status === 'running'/.test(tasks));
  const guard = readFileSync(join(root, 'src', 'lib', 'antdPopupAlignGuard.ts'), 'utf8');
  ok('A9 守卫选择器不含 Popover/Tooltip', !/ant-popover|ant-tooltip/.test(guard.match(/VISIBLE_POPUP_SELECTOR = [^;]*;/)?.[0] || ''));

  // ===== A10：产物结构判据（对「构建产物」按调用形态判断，不依赖源码标识符）=====
  // 为什么需要：2026-12-06 的教训——用「含某句文案」判版本（新旧两版都有该文案）、用「不含 Popconfirm
  // 字样」判新版（压缩后标识符变单字母，恒「找不到」），两个判据都把旧产物误判成新产物。
  // 正确判据是代码结构：Popconfirm 版是 `jsx(O,{title:\`删除任务「…`,…,onConfirm:…})`，
  // Modal.confirm 版是 `X.confirm({title:\`删除任务「…`,…,onOk:…})`。
  // 产物里中文可能被写成 \\uXXXX 转义（esbuild 未压缩 iife 即如此），先解码再匹配。
  const decodeEscapes = (code) => code.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  // 结构判据。容忍两类产物差异：中文被写成 \uXXXX（先解码）；压缩产物无空白、未压缩产物
  // 冒号后有换行缩进（`title: \`` vs `title:\``）——所以键值之间用 \s*。
  const judgeDeleteConfirm = (rawCode) => {
    const code = decodeEscapes(rawCode);
    const at = code.indexOf('删除任务「');
    if (at < 0) return { found: false, popconfirm: false, modal: false };
    const around = code.slice(Math.max(0, at - 200), at + 700);
    return {
      found: true,
      popconfirm: /jsx\(\w+,\s*\{\s*title:\s*`删除任务/.test(around) && /onConfirm:/.test(around),
      modal: /\.confirm\(\s*\{\s*title:\s*`删除任务/.test(around) && /onOk:/.test(around),
    };
  };
  const bundleSrc = readFileSync(bundle, 'utf8');
  const judged = judgeDeleteConfirm(bundleSrc);
  ok('A10 产物结构判据能找到删除确认代码', judged.found === true);
  ok('A10 被测 bundle 的删除确认是 Modal.confirm 形态（onOk）', judged.modal === true && judged.popconfirm === false,
    JSON.stringify(judged));
  // 判据自检（对正例与反例各跑一次）：确认它能区分两种形态，否则上面的断言没有区分能力。
  // 样本覆盖产物的三种差异：压缩（标识符单字母、键值间无空白）、转义（\uXXXX）、未压缩（键值间有换行缩进）。
  const BT = String.fromCharCode(96);
  const POPCONFIRM_SAMPLE = 'e.jsx(O,{title:' + BT + '删除任务「x」？' + ',description:"d",onConfirm:()=>de(s),children:e.jsx(i,{children:"删除"})})';
  const MODAL_SAMPLE = 'H.confirm({title:' + BT + '删除任务「x」？' + ',content:"c",onOk:()=>{}})';
  const POPCONFIRM_ESCAPED = 'e.jsx(O,{title:' + BT + '\\u5220\\u9664\\u4EFB\\u52A1\\u300Cx\\u300D' + ',onConfirm:()=>de(s)})';
  const MODAL_ESCAPED = 'modal_default.confirm({title:' + BT + '\\u5220\\u9664\\u4EFB\\u52A1\\u300Cx\\u300D' + ',onOk:()=>{}})';
  const POPCONFIRM_MULTILINE = 'e.jsx(O, {\n        title: ' + BT + '删除任务「x」？' + ',\n        onConfirm: () => de(s)\n      })';
  const MODAL_MULTILINE = 'modal_default.confirm({\n        title: ' + BT + '删除任务「x」？' + ',\n        cancelText: "取消",\n        onOk: () => {}\n      })';
  const forms = [['压缩', POPCONFIRM_SAMPLE, MODAL_SAMPLE], ['转义', POPCONFIRM_ESCAPED, MODAL_ESCAPED], ['多行', POPCONFIRM_MULTILINE, MODAL_MULTILINE]];
  for (const [label, oldS, newS] of forms) {
    ok('A10 判据对旧版样本判为 Popconfirm（反例·' + label + '形态）', judgeDeleteConfirm(oldS).popconfirm === true);
    ok('A10 判据对新版样本判为 Modal.confirm（正例·' + label + '形态）', judgeDeleteConfirm(newS).modal === true && judgeDeleteConfirm(newS).popconfirm === false);
  }
  // 反向：旧样本不得被判成新版，新样本不得被判成旧版（区分能力的另一半）
  ok('A10 判据不把旧版误判为新版', forms.every(([, o]) => !judgeDeleteConfirm(o).modal));
  ok('A10 判据不把新版误判为旧版', forms.every(([, , n]) => !judgeDeleteConfirm(n).popconfirm));
  // 可选：核对本机已安装产物（存在时）。只在本机安装了 BossClaw 时运行，不影响 CI。
  const installedAsar = process.env.BOSSCLAW_INSTALLED_ASAR
    || (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'BossClaw', 'resources', 'app.asar')
      : null);
  if (installedAsar && existsSync(installedAsar)) {
    try {
      const asar = require('@electron/asar');
      const entries = asar.listPackage(installedAsar).map(String);
      const tasksEntry = entries.find((e) => /^Tasks-.*\.js$/.test(e.split(/[\\/]+/).pop() || ''));
      const installedCode = tasksEntry ? asar.extractFile(installedAsar, tasksEntry.replace(/^[\\/]+/, '')).toString('utf8') : '';
      const installedJudged = judgeDeleteConfirm(installedCode);
      ok('A10 本机已安装产物的删除确认是 Modal.confirm 形态', installedJudged.found && installedJudged.modal && !installedJudged.popconfirm,
        `已安装产物仍是旧版时本项失败 —— 说明「修复已安装」的说法不成立。实际：${JSON.stringify(installedJudged)}  ${installedAsar}`);
    } catch (e) {
      ok('A10 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[任务删除确认回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
