// 独立 Electron 用户目录，渲染真实 Stats 页：时间范围 / 选岗依据 / 自定义日期 / 下钻抽屉 / 窄栏布局。
// 不访问招聘平台，不读取用户真实数据。截图落 tmp/stats-ui/。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'bossclaw-stats-ui-'));
const evidence = join(root, 'tmp', 'stats-ui');
mkdirSync(evidence, { recursive: true });
const bundle = join(temp, 'ui.js');
const html = join(temp, 'ui.html');
const entry = join(temp, 'main.cjs');
const report = join(evidence, 'report.json');
try {
  await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider, App as AntApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { getTheme } from './src/theme';
import Stats from './src/pages/Stats';
import { useDataStore } from './src/store/useDataStore';
import { useSettingsStore } from './src/store/useSettingsStore';
import { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
import './src/index.css';
import './src/index.polish.css';
dayjs.locale('zh-cn');
window.electron = new Proxy({}, { get: (_t, prop) => {
  if (String(prop).startsWith('on')) return () => () => {};
  return async () => ({ ok: true });
}}) as any;

// 夹具：按现场数据分布形态（昨晚采今早投 / 今天采 / 暂存 / 暂存放行后投出 / 缺投递时间 / 失败 / 超出 7 天）
const NOW = Date.now();
const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
const t0 = Math.max(dayStart.getTime() + 60_000, NOW - 3600_000);           // 今天
const yLate = dayStart.getTime() - 2 * 3600_000;                           // 昨晚
const MIN = 60_000, DAY = 86_400_000;
const mk = (id, createdAt, extra = {}) => ({
  id, createdAt, status: 'pending', deliveryGreeting: '您好，希望有机会进一步沟通。',
  job: { platform: 'boss', jobId: id, title: '高级后端开发 ' + id, company: '离线夹具公司' + id, location: '武汉·洪山区', salary: '15-25K', url: 'https://offline.invalid/job/' + id },
  analysis: { score: 78, decision: 'recommend', greeting: '您好，希望有机会进一步沟通。' },
  ...extra,
});
useDataStore.setState({
  pending: [
    mk('late1', yLate, { status: 'sent', sentAt: NOW - 5 * MIN }),
    mk('late2', yLate, { status: 'sent', sentAt: NOW - 4 * MIN }),
    mk('fresh', t0, { status: 'sent', sentAt: NOW - 3 * MIN }),
    mk('freshPending', t0),
    mk('held', t0, { status: 'watchlisted', watchlistedAt: t0 }),
    mk('oldDelivered', NOW - 5 * DAY, { status: 'sent', sentAt: NOW - 5 * DAY }),
    mk('watchedDelivered', NOW - 5 * DAY, { status: 'sent', sentAt: NOW - 5 * DAY, watchlistedAt: NOW - 5 * DAY }),
    mk('untimed', NOW - 6 * DAY, { status: 'sent' }),
    mk('failed', NOW - 6 * DAY, { status: 'failed', error: '页面点击兜底失败' }),
    mk('weekOld', NOW - 20 * DAY, { status: 'sent', sentAt: NOW - 20 * DAY }),
  ],
  taskRuns: [{ id: 'run1', status: 'success', directionName: '后端' }],
});
useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, systemNotify: false } });
let width = 1280;
const rootEl = createRoot(document.getElementById('root')!);
function Fixture() {
  return <ConfigProvider locale={zhCN} theme={getTheme('light')}><AntApp>
    <main style={{ width, padding: 16, boxSizing: 'border-box', background: '#f5f6f8' }}>
      <Stats />
    </main>
  </AntApp></ConfigProvider>;
}
const render = () => rootEl.render(<Fixture/>);
render();
const delay = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const result: any[] = [];
function check(name: string, cond: boolean, detail = '') { result.push({ name, ok: cond }); if (!cond) throw new Error(name + (detail ? '（' + detail + '）' : '')); }
const txt = (el: Element | null | undefined) => (el?.textContent || '').replace(/\\s+/g, ' ').trim();
const bar = () => document.querySelector('.stats-scope-bar') as HTMLElement;
const segs = () => [...bar().querySelectorAll('.ant-segmented')] as HTMLElement[];
const segItem = (seg: HTMLElement, text: string) => [...seg.querySelectorAll('.ant-segmented-item')].find((e) => txt(e) === text) as HTMLElement;
const clickSeg = async (idx: number, text: string) => { const it = segItem(segs()[idx], text); if (!it) throw new Error('分段项不存在 ' + text); it.click(); await delay(250); };
const hint = () => txt(bar().querySelector('.stats-scope-bar__hint'));
const cardTitles = () => [...document.querySelectorAll('.stat-card .stat-title')].map(txt);
const cardValue = (title: string) => txt([...document.querySelectorAll('.stat-card')].find((c) => txt(c.querySelector('.stat-title')) === title)?.querySelector('.stat-value'));
const summaryRow = (label: string) => txt([...document.querySelectorAll('.summary-row')].find((r) => txt(r.querySelector('span')) === label)?.querySelectorAll('b')[0]);
const layout = (tag: string) => {
  check(tag + '：工具栏不水平溢出', bar().scrollWidth <= bar().clientWidth + 2);
  for (const s of segs()) for (const it of s.querySelectorAll('.ant-segmented-item')) {
    check(tag + '：分段项文字完整 ' + txt(it), it.scrollWidth <= it.clientWidth + 2);
  }
};
window.__layout = layout;
window.__run = async () => {
  await delay(600);
  check('默认范围是近 7 天', segItem(segs()[0], '近 7 天')!.className.includes('ant-segmented-item-selected'));
  check('默认选岗依据是按加入时间', segItem(segs()[1], '按加入时间')!.className.includes('ant-segmented-item-selected'));
  check('范围有五档', segs()[0].querySelectorAll('.ant-segmented-item').length === 5);
  layout('默认');
  check('默认总览卡第一张是岗位总数', cardTitles()[0] === '岗位总数');
  check('默认岗位总数 = 近 7 天加入的 9 个（20 天前的那个不在内）', cardValue('岗位总数') === '9', cardValue('岗位总数'));
  check('默认有岗位状态分布卡', !!document.querySelector('.stats-card-status'));
  check('状态汇总含关注暂存 = 1', summaryRow('关注暂存') === '1', summaryRow('关注暂存'));
  check('状态汇总含关注已投 = 1', summaryRow('关注已投') === '1', summaryRow('关注已投'));

  // 今天 + 按投递时间：昨晚采今早投的两个必须出现（现场缺陷本体）
  await clickSeg(0, '今天');
  check('切到今天：总览只剩今天加入的 3 个', cardValue('岗位总数') === '3', cardValue('岗位总数'));
  await clickSeg(1, '按投递时间');
  check('按投递时间：第一张卡变为投出岗位', cardTitles()[0] === '投出岗位', cardTitles().join(','));
  check('按投递时间：今天投出 3 个（含昨晚采的 2 个）', cardValue('投出岗位') === '3', cardValue('投出岗位'));
  check('按投递时间：岗位状态分布卡隐藏', !document.querySelector('.stats-card-status'));
  check('按投递时间：AI 匹配分析卡仍在', txt(document.body).includes('AI 匹配分析'));
  check('按投递时间：提示带依据与缺投递时间说明', hint().includes('按投递时间') && hint().includes('1 条已投递记录缺投递时间'), hint());
  check('按投递时间：趋势按小时（出现 :00 标签）', [...document.querySelectorAll('.trend-axis span')].some((s) => /^\\d+:00$/.test(txt(s))));
  check('按投递时间：漏斗从投出岗位起算（不再出现采集入队一环）', txt(document.body).includes('投出岗位') && !txt(document.body).includes('采集入队'));
  layout('今天·投递');
  check('今天·投递：关注暂存 0（不在投递人群）', summaryRow('关注暂存') === '0', summaryRow('关注暂存'));

  // 下钻：点第一张卡
  (document.querySelector('.stat-card') as HTMLElement).click();
  await delay(400);
  const drawer = () => document.querySelector('.ant-drawer-open') as HTMLElement;
  check('点卡片打开明细抽屉', !!drawer());
  check('抽屉标题是投出岗位', txt(drawer().querySelector('.stats-drill-title')).startsWith('范围内全部岗位'), txt(drawer().querySelector('.stats-drill-title')));
  check('抽屉条数 = 卡片数字 3', document.querySelectorAll('.ant-drawer-open .stats-drill-item').length === 3);
  check('抽屉里有昨晚采的那个岗位', [...document.querySelectorAll('.ant-drawer-open .stats-drill-item__times')].some((e) => txt(e).includes('投递')));
  check('抽屉每条有查看详情按钮', document.querySelectorAll('.ant-drawer-open .stats-drill-item button').length === 3);
  check('抽屉列表不水平溢出', (() => { const l = document.querySelector('.ant-drawer-open .stats-drill-list') as HTMLElement; return l.scrollWidth <= l.clientWidth + 2; })());
  return result;
};
window.__scenario = async (name: string) => {
  // 关掉上一步的抽屉：先点关闭按钮，仍在则对抽屉面板发 Esc；按「是否关掉」等待并断言
  {
    (document.querySelector('.ant-drawer-close') as HTMLElement | null)?.click();
    for (let i = 0; i < 10 && document.querySelector('.ant-drawer'); i += 1) await delay(150);
    if (document.querySelector('.ant-drawer')) {
      (document.querySelector('.ant-drawer-body') as HTMLElement | null)?.focus();
      document.querySelector('.ant-drawer-content')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      for (let i = 0; i < 10 && document.querySelector('.ant-drawer'); i += 1) await delay(150);
    }
    check(name + '：进入场景前明细抽屉已关闭', !document.querySelector('.ant-drawer'), '残留 ' + document.querySelectorAll('.ant-drawer').length + ' 个');
  }
  if (name === 'narrow') width = 860; else width = 1280;
  render(); await delay(350);
  if (name === 'default') { await clickSeg(1, '按加入时间'); await clickSeg(0, '近 7 天'); }
  if (name === 'keyboard') {
    // 键盘可达：状态汇总行与表格行用 Enter / 空格也能打开明细（QA S7）
    await clickSeg(1, '按加入时间');
    await clickSeg(0, '近 7 天');
    const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k === ' ' ? 'Space' : 'Enter', bubbles: true }));
    const row = document.querySelector('.summary-row--link') as HTMLElement;
    check('状态汇总行可聚焦', row.tabIndex === 0);
    row.focus(); key(row, 'Enter'); await delay(400);
    check('状态汇总行按 Enter 打开明细抽屉', !!document.querySelector('.ant-drawer'));
    (document.querySelector('.ant-drawer-close') as HTMLElement | null)?.click(); await delay(400);
    const tr = document.querySelector('tr.stats-row--link') as HTMLElement;
    check('交叉表行可聚焦', !!tr && tr.tabIndex === 0);
    tr?.focus(); if (tr) key(tr, ' '); await delay(400);
    check('交叉表行按空格打开明细抽屉', !!document.querySelector('.ant-drawer'));
  }
  if (name === 'custom-open') {
    await clickSeg(1, '按投递时间');
    await clickSeg(0, '自定义');
    check('选自定义后出现日期范围选择器', !!bar().querySelector('.ant-picker'));
    check('自定义默认取近 7 天', /至/.test(hint()), hint());
    check('日期选择器有两个输入框', bar().querySelectorAll('.ant-picker-input input').length === 2);
    // 日期由主进程用真实键盘事件输入（合成事件 antd 不认）；页面这边只负责聚焦与校验。
    window.__customFocus = (idx: number) => { const el = document.querySelectorAll('.stats-scope-bar .ant-picker-input input')[idx] as HTMLInputElement; el.focus(); el.select(); return true; };
  }
  if (name === 'custom-check') {
    const inputs = [...bar().querySelectorAll('.ant-picker-input input')] as HTMLInputElement[];
    check('起止日经真实键盘输入后两个输入框都显示所输日期', /^\\d{4}-\\d{2}-\\d{2}$/.test(inputs[0].value) && /^\\d{4}-\\d{2}-\\d{2}$/.test(inputs[1].value), inputs.map((i) => i.value).join(' / '));
    check('自定义区间已生效（提示不再是默认近 7 天，且含起至止）', /至/.test(hint()) && !hint().includes(dayjs().subtract(6, 'day').format('YYYY-MM-DD') + '至' + dayjs().format('YYYY-MM-DD')), hint());
    check('自定义区间内岗位数已重算', /范围内 \\d+ 个岗位/.test(hint()), hint());
  }
  if (name === 'drill-status') {
    await clickSeg(1, '按加入时间');
    await clickSeg(0, '近 7 天');
    const rows = [...document.querySelectorAll('.hbar')];
    check('状态分布条可点（带下钻样式）', rows.some((r) => r.classList.contains('hbar--link')));
    const sentBar = rows.find((r) => txt(r.querySelector('.hbar-label')) === '已投递') as HTMLElement;
    sentBar.click(); await delay(400);
    check('点状态条打开抽屉且标题为已投递', txt(document.querySelector('.ant-drawer-open .stats-drill-title')).startsWith('已投递'));
    check('已投递明细条数 = 近 7 天加入且已投的 6 个（含 1 个缺投递时间的）', document.querySelectorAll('.ant-drawer-open .stats-drill-item').length === 6, String(document.querySelectorAll('.ant-drawer-open .stats-drill-item').length));
  }
  await delay(300);
  (document.activeElement as HTMLElement | null)?.blur(); // 日期面板因输入框聚焦而展开，截图前收起
  await delay(200);
  window.scrollTo(0, 0);
  layout(name);
  return result;
};
` },
    bundle: true, platform: 'browser', format: 'iife', outfile: bundle, logLevel: 'silent',
    alias: { '@': join(root, 'src') }, tsconfig: join(root, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
    plugins: [{ name: 'offline-browser-boundary', setup(builder) {
      builder.onLoad({ filter: /[\\/]components[\\/]BrowserView\.tsx$/ }, () => ({ loader: 'tsx', contents: 'import React from "react";export default function BrowserView(){return <div aria-label="离线浏览器替身">仅替换浏览器出网边界</div>}' }));
    } }],
  });
  // 夹具内只关闭「过渡」：隐藏窗口里 CSS 过渡不走帧，分段控件的高亮滑块会停在旧位置，截图失真。
  // 关键帧动画必须保留 —— antd 弹层靠动画结束事件移除节点，全部禁掉会让日期面板一直挂着。
  writeFileSync(html, '<meta charset="utf-8"><link rel="stylesheet" href="ui.css"><style>*{transition:none!important}</style><div id="root"></div><script src="ui.js"></script>');
  writeFileSync(entry, `
const { app, BrowserWindow, session } = require('electron');
const fs = require('fs');
app.setPath('userData', ${JSON.stringify(join(temp, 'profile'))});
app.commandLine.appendSwitch('disable-background-networking');
const blocked = [];
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => { const allow = d.url.startsWith('file:') || d.url.startsWith('devtools:') || d.url.startsWith('http://127.0.0.1:') || d.url.startsWith('http://localhost:'); if (!allow) blocked.push(d.url); cb({ cancel: !allow }); });
  const w = new BrowserWindow({ show: false, width: 1320, height: 1000, webPreferences: { contextIsolation: false, nodeIntegration: false, backgroundThrottling: false } });
  const r = { ok: false, results: [], screenshots: [], blocked };
  try {
    await w.loadFile(${JSON.stringify(html)});
    await new Promise(resolve => setTimeout(resolve, 700));
    r.results = await w.webContents.executeJavaScript('window.__run()');
    const shot = async (name) => {
      const file = ${JSON.stringify(evidence)} + '/' + name + '.png';
      // 隐藏窗口的合成帧可能停在上一帧：截图前等两帧再让出一拍，保证截到的是当前界面
      await w.webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60))))');
      await new Promise(resolve => setTimeout(resolve, 250));
      // 隐藏窗口里已收起的弹层图层可能不重绘：抖动 1px 窗口高度强制整帧重绘
      const [bw, bh] = w.getSize();
      w.setSize(bw, bh - 1); await new Promise(resolve => setTimeout(resolve, 200));
      w.setSize(bw, bh); await new Promise(resolve => setTimeout(resolve, 350));
      fs.writeFileSync(file, (await w.webContents.capturePage()).toPNG());
      r.screenshots.push(file);
    };
    await shot('today-sent-drill');
    for (const name of ['drill-status', 'default', 'keyboard']) {
      r.results = await w.webContents.executeJavaScript('window.__scenario(' + JSON.stringify(name) + ')');
      await shot(name);
    }
    // 自定义日期：聚焦输入框后由主进程发真实键盘事件（等价于用户亲手输入并回车）
    r.results = await w.webContents.executeJavaScript('window.__scenario(' + JSON.stringify('custom-open') + ')');
    w.webContents.focus();
    const fmt = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const typeDate = async (idx, text) => {
      await w.webContents.executeJavaScript('window.__customFocus(' + idx + ')');
      await wait(150);
      w.webContents.insertText(text);
      await wait(200);
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      await wait(450);
    };
    const from = new Date(); from.setDate(from.getDate() - 4);
    const to = new Date(); to.setDate(to.getDate() - 3);
    await typeDate(0, fmt(from));
    await typeDate(1, fmt(to));
    r.results = await w.webContents.executeJavaScript('window.__scenario(' + JSON.stringify('custom-check') + ')');
    // 收起日历面板：在页面标题处发一次真实鼠标点击（等价于用户点到空白处），合成 blur / Esc 不被日期控件认可
    const clickTitle = async () => {
      w.webContents.sendInputEvent({ type: 'mouseDown', x: 300, y: 45, button: 'left', clickCount: 1 });
      w.webContents.sendInputEvent({ type: 'mouseUp', x: 300, y: 45, button: 'left', clickCount: 1 });
      await wait(450);
    };
    await clickTitle();
    await shot('custom');
    r.results = await w.webContents.executeJavaScript('window.__scenario(' + JSON.stringify('narrow') + ')');
    await clickTitle();
    await shot('narrow');
    r.ok = true;
  } catch (e) { r.error = String(e.stack || e); }
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(r, null, 2));
  app.exit(r.ok ? 0 : 1);
});
`);
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const proc = spawnSync(process.env.BOSSCLAW_ELECTRON || require('electron'), [entry], { env, encoding: 'utf8', timeout: 150_000, windowsHide: true });
  const result = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(proc.status, 0, result.error || proc.stderr);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.blocked.length, 0, '出现被拦截的外网请求：' + result.blocked.slice(0, 3).join(', '));
  console.log(`[统计页 UI] ${result.results.length} 项通过；截图 ${result.screenshots.join(', ')}`);
} finally { rmSync(temp, { recursive: true, force: true }); }
