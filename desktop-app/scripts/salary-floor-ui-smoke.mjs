// 独立 Electron 用户目录，渲染真实 Settings 页「criteria」分区（硬性智能过滤），
// 验证最低薪资/绝对下限输入、日薪↔月薪切换换算与窄栏布局，不访问招聘平台。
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
const temp = mkdtempSync(join(tmpdir(), 'bossclaw-salary-ui-'));
const evidence = join(root, 'tmp', 'salary-floor-ui');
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
import { getTheme } from './src/theme';
import Settings from './src/pages/Settings';
import { useAppStore } from './src/store/useAppStore';
import { useSettingsStore } from './src/store/useSettingsStore';
import { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
import './src/index.css';
import './src/index.polish.css';
window.electron = new Proxy({}, { get: (_t, prop) => {
  if (String(prop).startsWith('on')) return () => () => {};
  return async () => ({ ok: true });
}}) as any;
useAppStore.setState({ settingsTab: 'criteria' });
useSettingsStore.setState({ config: { ...DEFAULT_CONFIG, minSalaryMode: 'month', minSalaryPerMonth: 10 } });
let width = 460;
const root = createRoot(document.getElementById('root')!);
function Fixture() {
  return <ConfigProvider locale={zhCN} theme={getTheme('light')}><AntApp>
    <main style={{ width, padding: 14, boxSizing: 'border-box', background: '#f5f6f8' }}>
      <Settings />
    </main>
  </AntApp></ConfigProvider>;
}
const render = () => root.render(<Fixture/>);
render();
const delay = (ms = 120) => new Promise(r => setTimeout(r, ms));
const result: any[] = [];
function check(name: string, cond: boolean) { result.push({ name, ok: cond }); if (!cond) throw new Error(name); }
function itemOf(labelPart: string): HTMLElement {
  const items = [...document.querySelectorAll('.sg-item')] as HTMLElement[];
  const hit = items.find(i => (i.querySelector('.field-label')?.textContent || '').includes(labelPart));
  if (!hit) throw new Error('sg-item 不存在：' + labelPart);
  return hit;
}
const inputOf = (labelPart: string) => itemOf(labelPart).querySelector('input') as HTMLInputElement;
function setNativeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
window.__run = async () => {
  await delay(600);
  const section = [...document.querySelectorAll('.settings-section-card')].find(c => (c.textContent || '').includes('硬性智能过滤')) as HTMLElement;
  check('硬性智能过滤分区已渲染', !!section);
  section.scrollIntoView({ block: 'start' });
  await delay(200);
  check('最低月薪输入存在', !!inputOf('最低月薪'));
  check('绝对下限输入存在', !!inputOf('绝对下限'));
  check('绝对下限带单位徽标（月口径）', (itemOf('绝对下限').textContent || '').includes('K元/月'));
  check('两个输入都带说明提示', [itemOf('最低月薪'), itemOf('绝对下限')].every(i => !!i.querySelector('.field-label__hint')));
  // 布局：分区卡与两个输入所在网格不水平溢出、按钮/标签无截断
  check('分区卡不水平溢出', section.scrollWidth <= section.clientWidth + 2);
  for (const label of ['最低月薪', '绝对下限']) {
    const el = itemOf(label).querySelector('.field-label') as HTMLElement;
    check('标签文字完整 ' + label, el.scrollWidth <= el.clientWidth + 2);
  }
  // 交互：真实输入写入 store 配置
  setNativeValue(inputOf('最低月薪'), '10');
  await delay(250);
  check('最低月薪写入配置', useSettingsStore.getState().config.minSalaryPerMonth === 10);
  setNativeValue(inputOf('绝对下限'), '8');
  await delay(250);
  check('绝对下限写入配置', useSettingsStore.getState().config.minSalaryAbsPerMonth === 8);
  // 交互：点击单位徽标切换日薪，阈值与绝对下限同步换算（floor：10K→454、8K→363 元/天，
  // 换算值不得高于真实等价，恰好达标的岗位不能被取整卡死）
  const toggle = itemOf('最低月薪').querySelector('.ant-input-number-group-addon [title="点击切换日薪/月薪"]') as HTMLElement;
  check('单位徽标可点击切换', !!toggle);
  toggle.click();
  await delay(300);
  const cfg = useSettingsStore.getState().config;
  check('切换后为日薪模式', cfg.minSalaryMode === 'day');
  check('最低阈值换算 10K → 454 元/天（floor）', cfg.minSalaryPerDay === 454);
  check('绝对下限换算 8K → 363 元/天（floor）', cfg.minSalaryAbsPerDay === 363);
  check('切换后标签变为日薪口径', (itemOf('绝对下限').querySelector('.field-label')?.textContent || '').includes('元/天'));
  check('切回月薪字段换算闭合（454→10.0、363→8.0）', cfg.minSalaryPerMonth === 10 && cfg.minSalaryAbsPerMonth === 8);
  // 回到月口径，供截图与复核
  (itemOf('最低日薪').querySelector('.ant-input-number-group-addon [title="点击切换日薪/月薪"]') as HTMLElement).click();
  await delay(300);
  check('切回月薪模式', useSettingsStore.getState().config.minSalaryMode === 'month');
  check('月口径标签与值回到 10 / 8', (itemOf('最低月薪').querySelector('.field-label')?.textContent || '').includes('K元/月')
    && Number(inputOf('最低月薪').value) === 10 && Number(inputOf('绝对下限').value) === 8);
  // QA#5：切换不吞另一侧新编辑——月在 10 → 切日 454 → 改月侧为 20 需先回月侧；此处直接在月侧改 20 再切日
  setNativeValue(inputOf('最低月薪'), '20');
  await delay(250);
  (itemOf('最低月薪').querySelector('.ant-input-number-group-addon [title="点击切换日薪/月薪"]') as HTMLElement).click();
  await delay(300);
  check('月侧改成 20K 后切日 → 909 元/天（新编辑不被旧值吞掉）', useSettingsStore.getState().config.minSalaryPerDay === 909);
  (itemOf('最低日薪').querySelector('.ant-input-number-group-addon [title="点击切换日薪/月薪"]') as HTMLElement).click();
  await delay(300);
  check('最终回到月薪模式', useSettingsStore.getState().config.minSalaryMode === 'month');
  return result;
};
window.__scenario = async (name: string) => {
  width = name === 'narrow' ? 360 : name === 'real' ? 700 : 460;
  render(); await delay(600);
  const section = [...document.querySelectorAll('.settings-section-card')].find(c => (c.textContent || '').includes('硬性智能过滤')) as HTMLElement;
  section.scrollIntoView({ block: 'start' });
  await delay(150);
  check(name + '：窄栏下分区卡不水平溢出', section.scrollWidth <= section.clientWidth + 2);
  const grid = section.querySelector('.settings-grid') as HTMLElement;
  check(name + '：设置网格不水平溢出', grid.scrollWidth <= grid.clientWidth + 2);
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
  writeFileSync(html, '<meta charset="utf-8"><link rel="stylesheet" href="ui.css"><div id="root"></div><script src="ui.js"></script>');
  writeFileSync(entry, `
const { app, BrowserWindow, session } = require('electron');
const fs = require('fs');
app.setPath('userData', ${JSON.stringify(join(temp, 'profile'))});
app.commandLine.appendSwitch('disable-background-networking');
const blocked = [];
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => { const allow = d.url.startsWith('file:') || d.url.startsWith('devtools:') || d.url.startsWith('http://127.0.0.1:') || d.url.startsWith('http://localhost:'); if (!allow) blocked.push(d.url); cb({ cancel: !allow }); });
  const w = new BrowserWindow({ show: false, width: 620, height: 1000, webPreferences: { contextIsolation: false, nodeIntegration: false } });
  const r = { ok: false, results: [], screenshots: [], blocked };
  try {
    await w.loadFile(${JSON.stringify(html)});
    await new Promise(resolve => setTimeout(resolve, 700));
    r.results = await w.webContents.executeJavaScript('window.__run()');
    for (const name of ['wide', 'narrow', 'real']) {
      await w.webContents.executeJavaScript('window.__scenario(' + JSON.stringify(name) + ')');
      const file = ${JSON.stringify(evidence)} + '/' + name + '.png';
      fs.writeFileSync(file, (await w.webContents.capturePage()).toPNG());
      r.screenshots.push(file);
    }
    r.ok = true;
  } catch (e) { r.error = String(e.stack || e); }
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(r, null, 2));
  app.exit(r.ok ? 0 : 1);
});
`);
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const proc = spawnSync(process.env.BOSSCLAW_ELECTRON || require('electron'), [entry], { env, encoding: 'utf8', timeout: 120_000, windowsHide: true });
  const result = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(proc.status, 0, result.error || proc.stderr);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.blocked.length, 0, '出现被拦截的外网请求：' + result.blocked.slice(0, 3).join(', '));
  console.log(`[薪资下限 UI] ${result.results.length} 项通过；截图 ${result.screenshots.join(', ')}`);
} finally { rmSync(temp, { recursive: true, force: true }); }
