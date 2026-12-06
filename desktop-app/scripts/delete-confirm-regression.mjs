// delete-confirm-regression.mjs —— 删除确认交互回归（任务进度页 + 投递方向页）
//
// 为什么需要它（2026-12-06 的教训）：
//   「删除任务」与「删除投递方向」原用 Popconfirm。系统开启「减少动画」时 rc-trigger 的
//   ready 标志卡在 false，确认框被渲染到屏幕外（left:-1000vw）——用户点删除毫无反馈。
//   第一版修复（给弹层做事后定位修补）只断言了「x>0」，漏掉了「右侧溢出视口」「确认按钮
//   点不到」「弹过一次后不再出现」三个缺陷，直接漏到用户。本脚本把这三条做成硬断言，
//   防止同类修复再次带病合入。投递方向页是同一根因的第二处（2026-12-06 用户命中），
//   同一夹具一并覆盖（B 组用例），不再为每页单开脚本。
//
// 做法：真实 Electron + 真实 antd + 真实 Tasks / Directions 组件 + 固定测试数据（不依赖用户数据），
//       在「减少动画」开 / 关两种环境下各跑一遍（缺陷由该系统偏好触发，必须两种都覆盖）。
//
// 用法：node scripts/delete-confirm-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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
import Directions from './src/pages/Directions';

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
// Directions 夹具数据：一个画像 + 一个已确认方向计划（只走删除交互，不触发生成/AI）
const fixtureProfile: any = {
  facts: { skills: [] }, primaryDirections: [], secondaryDirections: [], searchKeywords: [],
  hardConstraints: { locations: [] }, excludeDirections: [], summary: '',
};
const fixtureItem: any = {
  id: 'direction_fixture_1', source: 'profile', custom: false, sourceName: '夹具方向',
  name: '夹具方向', enabled: true, priority: 1, score: 80, reason: '夹具方向说明。',
  matchedSkills: [], gaps: [], keywords: ['夹具方向'], updatedAt: now,
};
useDataStore.setState({
  taskRuns: [
    mkRun('cr_boss_已停止任务_武汉_不限', 'skipped', '已停止（未完成）'),
    mkRun('cr_boss_执行中任务_武汉_不限', 'running', '采集中'),
  ],
  profile: fixtureProfile,
  directionPlan: { version: 1, items: [fixtureItem], confirmed: true, updatedAt: now, appliedAt: 0, profileSignature: '' },
});

// C 组夹具：三个岗位记录（待确认 / 失败 / 投递中）——验证删除口径（仅确认入队不可删）
const mkJob = (id: string, status: string, title: string): any => ({
  id,
  job: { title, company: '夹具公司', platform: 'boss', url: 'https://example.com/job', jobId: 'fixjob' + id, salary: '', location: '武汉' },
  deliveryGreeting: '夹具招呼语',
  status,
  createdAt: now,
  retryCount: 0,
});
useDataStore.setState({
  pending: [
    mkJob('job_fixture_pending', 'pending', '夹具待确认岗位'),
    mkJob('job_fixture_failed', 'failed', '夹具失败岗位'),
    mkJob('job_fixture_queue', 'approved_queue', '夹具投递中岗位'),
  ],
});

const host = document.createElement('div');
document.body.appendChild(host);
createRoot(host).render(
  <ConfigProvider locale={zhCN} theme={getTheme('light')}>
    <AntApp><Tasks /><Directions /></AntApp>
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
const dirResults: any[] = [];
const jobResults: any[] = [];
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

  // ===== B1–B5（投递方向页）：连续 3 次打开/取消，同 A1–A5 三条硬断言 =====
  // 与任务页共用 visibleModal / waitModalOpen 等工具；删除断言换 directionPlan 口径。
  const dirDeleteBtn = () => document.querySelector<HTMLElement>('button[aria-label="删除方向"]');
  const dirItemExists = () => (useDataStore.getState().directionPlan?.items || []).some((i: any) => i.id === 'direction_fixture_1');
  for (let round = 1; round <= 3; round += 1) {
    if (visibleModal()) throw new Error('方向第' + round + '次打开前：已有可见弹窗残留（上一轮未关闭）');
    const del = dirDeleteBtn();
    if (!del) throw new Error('找不到方向卡片的删除按钮');
    humanClick(del);
    let modal: Element | null = await waitModalOpen();
    if (!modal) throw new Error('方向第' + round + '次：点删除后未出现确认弹窗');
    await sleep(450);
    modal = visibleModal() || modal;
    const mRect = rectOf(modal);
    const okBtn = btnByText(modal, /删除/);
    const cancelBtn = btnByText(modal, /取消/);
    const rec: any = { round, modalFullyIn: fullyIn(mRect), okBtnClickable: centerClickable(okBtn), rect: mRect, title: (modal.querySelector('.ant-modal-confirm-title') || modal).textContent?.trim().slice(0, 40) };
    dirResults.push(rec);
    if (!rec.modalFullyIn) throw new Error('方向第' + round + '次：确认弹窗未完整落在视口内 ' + JSON.stringify(mRect));
    if (!rec.okBtnClickable) throw new Error('方向第' + round + '次：「删除」按钮不可点');
    if (!cancelBtn) throw new Error('方向第' + round + '次：找不到「取消」按钮');
    humanClick(cancelBtn);
    if (!(await waitModalClosed())) throw new Error('方向第' + round + '次：取消后弹窗未关闭');
    if (!dirDeleteBtn()) throw new Error('方向第' + round + '次：取消后方向卡片不应消失');
    await sleep(250);
  }

  // ===== B4：确认删除方向 → 卡片消失（directionPlan.items 减一）=====
  humanClick(dirDeleteBtn()!);
  let dirModal: Element | null = await waitModalOpen();
  if (!dirModal) throw new Error('方向确认前：弹窗未出现');
  await sleep(450);
  humanClick(btnByText(dirModal, /删除/)!);
  await waitModalClosed();
  if (dirItemExists()) throw new Error('确认删除后方向仍在');

  // ===== C 组（岗位记录删除口径）：只有确认入队不可删，其余可删 =====
  // C1：待确认卡有删除按钮（原缺陷：无按钮且守卫拦截 → 「刚采集的岗位删不了」）
  const jobCard = (title: string) => [...document.querySelectorAll('.job-card')].find((c) => c.textContent?.includes(title)) || null;
  const jobDelBtn = (title: string) => {
    const card = jobCard(title);
    return card ? [...card.querySelectorAll('button')].find((b) => /^删除$/.test((b.textContent || '').trim())) : null;
  };
  const jobExists = (id: string) => (useDataStore.getState().pending || []).some((p: any) => p.id === id);
  if (!jobDelBtn('夹具待确认岗位')) throw new Error('C1 待确认岗位卡缺少「删除」按钮（旧版缺陷：无按钮）');
  if (!jobDelBtn('夹具失败岗位')) throw new Error('C1 失败岗位卡缺少「删除」按钮');
  if (jobDelBtn('夹具投递中岗位')) throw new Error('C1 投递中（已确认入队）岗位卡不应有「删除」按钮');
  const jobRec: any = {};
  // C2：待确认岗位删除 → 居中 Modal 确认 → 记录消失（Modal 而非 Popconfirm——弹层屏外根因）
  humanClick(jobDelBtn('夹具待确认岗位')!);
  let jobModal: Element | null = await waitModalOpen();
  if (!jobModal) throw new Error('C2 点删除后未出现确认弹窗（Popconfirm 弹层屏外即无反馈，此断言即抓该缺陷）');
  await sleep(450);
  jobModal = visibleModal() || jobModal;
  const jRect = rectOf(jobModal);
  jobRec.modalFullyIn = fullyIn(jRect);
  jobRec.title = (jobModal.querySelector('.ant-modal-confirm-title') || jobModal).textContent?.trim().slice(0, 40);
  if (!jobRec.modalFullyIn) throw new Error('C2 确认弹窗未完整落在视口内 ' + JSON.stringify(jRect));
  humanClick(btnByText(jobModal, /确认删除/)!);
  await waitModalClosed();
  if (jobExists('job_fixture_pending')) throw new Error('C2 确认删除后待确认岗位仍在');
  jobResults.push(jobRec);

  return { results, dirResults, jobResults, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches };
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
    // B 组（投递方向页）
    ok(`[${tag}] B1–B5 方向删除 3 轮打开/取消：可见、完整在视口内、删除按钮可点`,
      Array.isArray(run.dirResults) && run.dirResults.length === 3 && run.dirResults.every((r) => r.modalFullyIn && r.okBtnClickable),
      JSON.stringify(run.dirResults));
    ok(`[${tag}] B 组方向确认弹窗标题正确`, Array.isArray(run.dirResults) && run.dirResults.every((r) => /删除投递方向/.test(r.title)));
    // C 组（岗位记录删除口径——run.ok 已覆盖 C1/C2 的 throw 路径，此处断言 Modal 几何与标题）
    ok(`[${tag}] C 组待确认岗位删除弹窗完整在视口内且为居中 Modal`,
      Array.isArray(run.jobResults) && run.jobResults.length === 1 && run.jobResults[0].modalFullyIn,
      JSON.stringify(run.jobResults));
    ok(`[${tag}] C 组岗位删除弹窗标题正确`, Array.isArray(run.jobResults) && run.jobResults.every((r) => /删除岗位记录/.test(r.title)));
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
  const directionsSrc = readFileSync(join(root, 'src', 'pages', 'Directions.tsx'), 'utf8');
  // 剥离 // 行注释与 /* */ 块注释再查：说明「为什么不用 Popconfirm」的注释（含 JSX 内块注释）
  // 本身会含该词，查的是代码不是文档
  const directionsCode = directionsSrc
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  ok('A9 方向删除确认不再使用 Popconfirm（连 import 一并移除）', !directionsCode.includes('Popconfirm'));
  ok('A9 方向删除确认使用 Modal.confirm', /const onDelete[\s\S]*?Modal\.confirm\(/.test(directionsCode));
  // C 组源码守卫：两页岗位删除全 Modal.confirm，且删除口径含「待确认」（用户口径：仅确认入队不删）
  const tasksCode = tasks
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  ok('A9 任务进度页岗位删除不再使用 Popconfirm（连 import 一并移除）', !tasksCode.includes('Popconfirm'));
  ok('A9 任务进度页岗位删除口径含待确认（DELETABLE_STATUSES）', /DELETABLE_STATUSES\s*=\s*\[[^\]]*'pending'/.test(tasksCode));
  ok('A9 任务进度页岗位删除使用 Modal.confirm', /const onDeleteItem[\s\S]*?Modal\.confirm\(/.test(tasksCode));
  const wbSrc = readFileSync(join(root, 'src', 'pages', 'Workbench.tsx'), 'utf8');
  const wbCode = wbSrc
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  ok('A9 工作台岗位删除不再使用 Popconfirm（连 import 一并移除）', !wbCode.includes('Popconfirm'));
  ok('A9 工作台岗位删除口径含待确认（DELETABLE_STATUSES）', /DELETABLE_STATUSES\s*=\s*\[[^\]]*'pending'/.test(wbCode));
  ok('A9 工作台岗位删除使用 Modal.confirm', /const onDeleteTerminal[\s\S]*?Modal\.confirm\(/.test(wbCode));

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
  // ===== A10（投递方向）：第二组产物结构判据 =====
  // 旧形态 Popconfirm 的 title 是普通字符串（"删除投递方向"，description 里才是「确定要删除…」），
  // 新形态 Modal.confirm 的 title 是模板串。区分点仍是调用结构：jsx(...,onConfirm:) vs
  // .confirm({...onOk:)。注意 popconfirm 判据必须同时要求 onConfirm —— 新代码里 JSX 组件
  // （如「新增自定义方向」的 Modal）同样编译成 jsx(x,{title:"…"})，只看 title 形态会误判。
  // popconfirm 的调用方形态要兼容两种产物：未压缩 esbuild 是 `jsx)(import_antd.Popconfirm, {`
  // （成员表达式），压缩后是 `jsx(O, {`（单字母）—— 变异检测发现只用 `jsx\(\w+` 会漏掉前者。
  const judgeDirectionsDelete = (rawCode) => {
    const code = decodeEscapes(rawCode);
    const at = code.indexOf('删除投递方向');
    if (at < 0) return { found: false, popconfirm: false, modal: false };
    const around = code.slice(Math.max(0, at - 200), at + 700);
    return {
      found: true,
      popconfirm: /jsx\)?\(\s*[\w$.]+,\s*\{\s*title:\s*["'`]/.test(around) && /onConfirm:/.test(around),
      modal: /\.confirm\(\s*\{\s*title:\s*`/.test(around) && /onOk:/.test(around),
    };
  };
  const dirJudged = judgeDirectionsDelete(bundleSrc);
  ok('A10 产物结构判据能找到方向删除确认代码', dirJudged.found === true);
  ok('A10 被测 bundle 的方向删除确认是 Modal.confirm 形态（onOk）', dirJudged.modal === true && dirJudged.popconfirm === false,
    JSON.stringify(dirJudged));

  // ===== A10（岗位记录删除）：第三组产物结构判据（C 组对应）=====
  // 新形态锚点「删除岗位记录「」只在新版出现（Modal.confirm 模板 title）；旧形态是
  // Popconfirm（Tasks 旧 title 为普通字符串「删除该已投递岗位？」、Workbench 旧 title 为
  // 模板「删除该${statusLabel}岗位？」）。旧版跑 judge 时 found=false —— found 断言即抓旧产物。
  const judgeDeleteItem = (rawCode) => {
    const code = decodeEscapes(rawCode);
    const at = code.indexOf('删除岗位记录「');
    if (at < 0) {
      // 旧形态探测（变异检测用）：Popconfirm title 含「删除该…岗位」且带 onConfirm
      const oldPop = /title:\s*["'`]删除该[^"'`]{0,12}岗位[？?]/.test(code) && /onConfirm:/.test(code);
      return { found: false, popconfirm: oldPop, modal: false };
    }
    const around = code.slice(Math.max(0, at - 200), at + 700);
    return {
      found: true,
      popconfirm: /onConfirm:/.test(around) || /title:\s*["'`]删除该[^"'`]{0,12}岗位[？?]/.test(around),
      modal: /\.confirm\(\s*\{\s*title:\s*`/.test(around) && /onOk:/.test(around),
    };
  };
  const itemJudgedTasks = judgeDeleteItem(bundleSrc);
  const itemJudgedWb = judgeDeleteItem(bundleSrc);
  ok('A10 产物结构判据能找到岗位删除确认代码（Tasks + Workbench 共用同一 bundle）', itemJudgedTasks.found === true);
  ok('A10 被测 bundle 的岗位删除确认是 Modal.confirm 形态（onOk）', itemJudgedTasks.modal === true && itemJudgedWb.popconfirm === false,
    JSON.stringify(itemJudgedTasks));
  const ITEM_POPCONFIRM = 'e.jsx(O,{title:"删除该已投递岗位？",description:"d",onConfirm:()=>xt(p.id)})';
  const ITEM_POPCONFIRM_TPL = 'e.jsx(O,{title:' + BT + '删除该${S}岗位？' + ',onConfirm:()=>y(p.id)})';
  const ITEM_MODAL = 'H.confirm({title:' + BT + '删除岗位记录「x」？' + ',content:"c",onOk:()=>{}})';
  const ITEM_ESCAPED = 'modal_default.confirm({title:' + BT + '\\u5220\\u9664\\u5C97\\u4F4D\\u8BB0\\u5F55\\u300Cx\\u300D' + ',onOk:()=>{}})';
  const ITEM_MULTILINE = 'modal_default.confirm({\n        title: ' + BT + '删除岗位记录「x」？' + ',\n        onOk: () => {}\n      })';
  const itemForms = [['压缩', ITEM_POPCONFIRM, ITEM_MODAL], ['模板串', ITEM_POPCONFIRM_TPL, ITEM_ESCAPED], ['多行', ITEM_POPCONFIRM_TPL, ITEM_MULTILINE]];
  for (const [label, oldS, newS] of itemForms) {
    ok('A10 岗位判据对旧版样本判为 Popconfirm（反例·' + label + '形态）', judgeDeleteItem(oldS).popconfirm === true);
    ok('A10 岗位判据对新版样本判为 Modal.confirm（正例·' + label + '形态）', judgeDeleteItem(newS).modal === true && judgeDeleteItem(newS).popconfirm === false);
  }
  ok('A10 岗位判据不把旧版误判为新版', itemForms.every(([, o]) => !judgeDeleteItem(o).modal));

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
      const directionsEntry = entries.find((e) => /^Directions-.*\.js$/.test(e.split(/[\\/]+/).pop() || ''));
      const installedDirCode = directionsEntry ? asar.extractFile(installedAsar, directionsEntry.replace(/^[\\/]+/, '')).toString('utf8') : '';
      const installedDirJudged = judgeDirectionsDelete(installedDirCode);
      ok('A10 本机已安装产物的方向删除确认是 Modal.confirm 形态', installedDirJudged.found && installedDirJudged.modal && !installedDirJudged.popconfirm,
        `已安装产物仍是旧版时本项失败 —— 实际：${JSON.stringify(installedDirJudged)}  ${installedAsar}`);
      const wbEntry = entries.find((e) => /^Workbench-.*\.js$/.test(e.split(/[\\/]+/).pop() || ''));
      const installedItemJudged = judgeDeleteItem(installedCode);
      const installedWbCode = wbEntry ? asar.extractFile(installedAsar, wbEntry.replace(/^[\\/]+/, '')).toString('utf8') : '';
      const installedWbItemJudged = judgeDeleteItem(installedWbCode);
      ok('A10 本机已安装产物的岗位删除确认是 Modal.confirm 形态（Tasks 与 Workbench 双侧）',
        installedItemJudged.found && installedItemJudged.modal && !installedWbItemJudged.popconfirm && installedWbItemJudged.modal,
        `已安装产物仍是旧版时本项失败 —— Tasks：${JSON.stringify(installedItemJudged)} Workbench：${JSON.stringify(installedWbItemJudged)}  ${installedAsar}`);
    } catch (e) {
      ok('A10 读取本机已安装产物', false, String((e && e.message) || e));
    }
  }

  // 方向判据自检：同「正反例 + 反向」三件套（样本覆盖压缩/转义/多行三种产物形态）
  const DIR_ESCAPED_ANCHOR = '\\u5220\\u9664\\u6295\\u9012\\u65B9\\u5411'; // 删除投递方向
  const DIR_POPCONFIRM_SAMPLE = 'e.jsx(O,{title:"删除投递方向",description:`确定要删除「x」吗？`,onConfirm:()=>de(s),children:e.jsx(i,{})})';
  const DIR_MODAL_SAMPLE = 'H.confirm({title:`删除投递方向「x」？`,content:"删除后可在「根据画像更新」中重新生成画像方向。",onOk:()=>{}})';
  const DIR_POPCONFIRM_ESCAPED = 'e.jsx(O,{title:"' + DIR_ESCAPED_ANCHOR + '",onConfirm:()=>de(s)})';
  const DIR_MODAL_ESCAPED = 'modal_default.confirm({title:' + BT + DIR_ESCAPED_ANCHOR + BT + 'x' + BT + ',onOk:()=>{}})';
  const DIR_POPCONFIRM_MULTILINE = 'e.jsx(O, {\n        title: "删除投递方向",\n        onConfirm: () => de(s)\n      })';
  const DIR_MODAL_MULTILINE = 'modal_default.confirm({\n        title: ' + BT + '删除投递方向「x」？' + BT + ',\n        onOk: () => {}\n      })';
  const dirForms = [['压缩', DIR_POPCONFIRM_SAMPLE, DIR_MODAL_SAMPLE], ['转义', DIR_POPCONFIRM_ESCAPED, DIR_MODAL_ESCAPED], ['多行', DIR_POPCONFIRM_MULTILINE, DIR_MODAL_MULTILINE]];
  for (const [label, oldS, newS] of dirForms) {
    ok('A10 方向判据对旧版样本判为 Popconfirm（反例·' + label + '形态）', judgeDirectionsDelete(oldS).popconfirm === true);
    ok('A10 方向判据对新版样本判为 Modal.confirm（正例·' + label + '形态）', judgeDirectionsDelete(newS).modal === true && judgeDirectionsDelete(newS).popconfirm === false);
  }
  ok('A10 方向判据不把旧版误判为新版', dirForms.every(([, o]) => !judgeDirectionsDelete(o).modal));
  ok('A10 方向判据不把新版误判为旧版', dirForms.every(([, , n]) => !judgeDirectionsDelete(n).popconfirm));
} catch (e) {
  ok('回归执行', false, String((e && e.stack) || e));
} finally {
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[删除确认回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  FAIL ' + f);
  process.exit(1);
}
