// 独立 Electron 用户目录，实际暂存组件与 Tasks 页面，不访问招聘平台。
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
const temp = mkdtempSync(join(tmpdir(), 'bossclaw-watchlist-ui-'));
const evidence = join(root, 'tmp', 'watchlist-ui');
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
import WatchlistPanel from './src/components/WatchlistPanel';
import WatchlistButton from './src/components/WatchlistButton';
import Tasks from './src/pages/Tasks';
import Workbench from './src/pages/Workbench';
import { useAppStore } from './src/store/useAppStore';
import { useDataStore } from './src/store/useDataStore';
import { useSettingsStore } from './src/store/useSettingsStore';
import { DEFAULT_CONFIG } from './src/lib/bossclaw/defaults';
import './src/index.css';
import './src/index.polish.css';
window.electron = { notify: async () => ({ok:true}) } as any;
useAppStore.setState({ autoAssist:false, activeRoute:'workbench' });
useSettingsStore.setState({ config: {...DEFAULT_CONFIG, systemNotify:false} });
const mk = (id: string, status = 'watchlisted'): any => ({id,status,createdAt:Date.now(),deliveryGreeting:'您好，希望有机会进一步沟通，谢谢。',job:{platform:'boss',jobId:id,title:'高级 Java 后端工程师与企业智能体应用开发（离线夹具）',company:'特别关注示例公司',location:'武汉·洪山区',salary:'20-30K',url:'https://offline.invalid/job/'+id,description:'完整岗位职责：负责 Java 后端服务及智能体平台的研发与治理。'}});
const D = useDataStore;
D.setState({pending:Array.from({length:7},(_,i)=>mk('hold'+i))});
let mode = 'panel';
let width = 420;
const root = createRoot(document.getElementById('root')!);
function Fixture() {
  const pending = D((s)=>s.pending);
  return <ConfigProvider locale={zhCN} theme={getTheme('light')}><AntApp>
    {mode === 'tasks' ? <Tasks/> : mode === 'workbench' ? <div style={{height:950}}><Workbench/></div> : <main style={{width,padding:14,boxSizing:'border-box'}}>
      <WatchlistPanel onOpen={()=>{}}/>
      <section aria-label="采集结果">{pending.filter(p=>p.status!=='watchlisted').map(p=><article key={p.id} data-ordinary-id={p.id}><strong>{p.job.title}</strong><WatchlistButton item={p}/></article>)}</section>
    </main>}
  </AntApp></ConfigProvider>;
}
const render = () => root.render(<Fixture/>);
render();
const delay = (ms=80)=>new Promise(r=>setTimeout(r,ms));
const result: any[] = [];
function check(name:string,cond:boolean) { result.push({name,ok:cond}); if(!cond) throw new Error(name); }
const button = (scope:ParentNode,text:string) => [...scope.querySelectorAll('button')].find(b=>(b.textContent||'').replace(/\\s+/g,'')===text.replace(/\\s+/g,'')) as HTMLButtonElement;
const click = async (scope:ParentNode,text:string) => { const b=button(scope,text); if(!b) throw new Error('按钮不存在 '+text); b.click(); await delay(180); };
const held = (id:string) => document.querySelector('[data-watchlist-id="'+id+'"]')!;
const current = (id:string) => D.getState().pending.find(p=>p.id===id);
const heading = () => document.querySelector('.watchlist-heading') as HTMLButtonElement;
const modal = () => [...document.querySelectorAll('.ant-modal')].find(e=>{
  const wrap=e.closest('.ant-modal-wrap');
  return e.getBoundingClientRect().width>0 && !!wrap && getComputedStyle(wrap).display!=='none'
    && getComputedStyle(wrap).visibility!=='hidden' && !String(e.className).includes('leave');
})!;
function layout() {
  const panel=document.querySelector('.watchlist-panel') as HTMLElement;
  check('独立区域未水平溢出',panel.scrollWidth<=panel.clientWidth+2);
  for(const b of panel.querySelectorAll('button')) {
    const r=b.getBoundingClientRect();
    if(!r.width) continue;
    check('按钮文字完整 '+(b.textContent||''),b.scrollWidth<=b.clientWidth+2);
    check('按钮未越过区域 '+(b.textContent||''),r.right<=panel.getBoundingClientRect().right+1);
  }
}
window.__layout = layout;
window.__run = async () => {
  await delay(300);
  check('多卡片默认只展示五条',document.querySelectorAll('[data-watchlist-id]').length===5);
  layout();
  await click(document,'展开其余 2 个关注岗位');
  check('展开显示全部七条',document.querySelectorAll('[data-watchlist-id]').length===7);
  heading().click(); await delay();
  check('关注暂存可收起',document.querySelectorAll('[data-watchlist-id]').length===0);
  check('收起后有展开入口',heading().getAttribute('aria-expanded')==='false');
  heading().click(); await delay();
  await click(held('hold0'),'加入投递队列');
  check('放行先显示确认框',!!modal());
  await click(modal(),'取消'); await delay(350);
  check('取消不放行',current('hold0')?.status==='watchlisted');
  await click(held('hold0'),'加入投递队列');
  await click(modal(),'确认加入队列'); await delay(350);
  check('确认后才进入投递队列',current('hold0')?.status==='approved_queue');
  await click(held('hold1'),'移回待确认');
  check('移回待确认不投递',current('hold1')?.status==='pending');
  const ordinary=document.querySelector('[data-ordinary-id="hold1"]')!;
  await click(ordinary,'特别关注');
  check('采集结果卡片可再次暂存',current('hold1')?.status==='watchlisted');
  await click(held('hold2'),'移除记录');
  await click(modal(),'取消'); await delay(350);
  check('取消移除保留岗位',!!current('hold2'));
  await click(held('hold2'),'移除记录');
  await click(modal(),'确认移除'); await delay(350);
  check('确认移除只删该岗位',!current('hold2')&&!!current('hold1'));
  return result;
};
window.__scenario = async (next:string) => {
  mode=next==='tasks'?'tasks':next==='workbench'?'workbench':'panel';
  width=next==='narrow'?320:420;
  D.setState({pending:next==='empty'?[]:[...Array.from({length:7},(_,i)=>mk('image'+i)), ...(next==='workbench'?[mk('ordinary','pending')]:[])]});
  render(); await delay(350);
  if(mode==='panel') layout();
  if(mode==='workbench') {
    const center=document.querySelector('.workbench-center') as HTMLElement;
    document.querySelector('.watchlist-section')?.scrollIntoView({block:'start'});
    await delay();
    check('工作台暂存区真实挂载',!!document.querySelector('.workbench-center .watchlist-panel'));
    check('工作台普通卡片提供关注入口',!!document.querySelector('.wb-jobs .watchlist-save-button'));
    check('工作台中栏没有水平溢出',center.scrollWidth<=center.clientWidth+2);
    layout();
  }
  return result;
};
` },
    bundle:true, platform:'browser', format:'iife', outfile:bundle, logLevel:'silent',
    alias:{'@':join(root,'src')}, tsconfig:join(root,'tsconfig.json'),
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    plugins:[{ name:'offline-browser-boundary', setup(builder) {
      builder.onLoad({filter:/[\\/]components[\\/]BrowserView\.tsx$/},()=>({loader:'tsx',contents:'import React from "react";export default function BrowserView(){return <div aria-label="离线浏览器替身">仅替换浏览器出网边界</div>}'}));
    }}],
  });
  writeFileSync(html,'<meta charset="utf-8"><link rel="stylesheet" href="ui.css"><div id="root"></div><script src="ui.js"></script>');
  writeFileSync(entry, `
const { app,BrowserWindow,session }=require('electron');
const fs=require('fs');
app.setPath('userData',${JSON.stringify(join(temp,'profile'))});
app.commandLine.appendSwitch('disable-background-networking');
const blocked=[];
app.whenReady().then(async()=>{
  session.defaultSession.webRequest.onBeforeRequest((d,cb)=>{const allow=d.url.startsWith('file:')||d.url.startsWith('devtools:');if(!allow)blocked.push(d.url);cb({cancel:!allow});});
  const w=new BrowserWindow({show:false,width:1100,height:1000,webPreferences:{contextIsolation:false,nodeIntegration:false}});
  const r={ok:false,results:[],screenshots:[],blocked};
  try {
    await w.loadFile(${JSON.stringify(html)});
    await new Promise(resolve=>setTimeout(resolve,500));
    r.results=await w.webContents.executeJavaScript('window.__run()');
    for(const name of ['panel','narrow','empty','tasks','workbench']){
      const results=await w.webContents.executeJavaScript('window.__scenario('+JSON.stringify(name)+')');
      r.results=results;
      const file=${JSON.stringify(evidence)}+'/'+name+'.png';
      fs.writeFileSync(file,(await w.webContents.capturePage()).toPNG());r.screenshots.push(file);
    }
    r.ok=true;
  } catch(e){r.error=String(e.stack||e);}
  fs.writeFileSync(${JSON.stringify(report)},JSON.stringify(r,null,2));
  app.exit(r.ok?0:1);
});
`);
  const env={...process.env,ELECTRON_ENABLE_LOGGING:'0'};
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const proc=spawnSync(process.env.BOSSCLAW_ELECTRON||require('electron'),[entry],{env,encoding:'utf8',timeout:120_000,windowsHide:true});
  const result=JSON.parse(readFileSync(report,'utf8'));
  assert.equal(proc.status,0,result.error||proc.stderr);
  assert.equal(result.ok,true,result.error);
  console.log(`[关注暂存 UI] ${result.results.length} 项通过；截图 ${result.screenshots.join(', ')}`);
} finally { rmSync(temp,{recursive:true,force:true}); }
