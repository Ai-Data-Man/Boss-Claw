// llm-net 回归（2026-12-05 自签名网关修复）
//
// 背景：私有网关（自签名证书 + 非流式「异步占位」）导致「配置了模型不可用」。修复分散在四层：
//   electron/llmNet.cjs        —— requestOutbound（caPem → node:https 严格校验）+ SSE 聚合 + 占位判定
//   electron/main.cjs          —— jc:llm-proxy / jc:models-probe 接 caPem；占位时自动改流式聚合
//   electron/preload/app.cjs   —— 两个 IPC 透传第 5 参
//   src（types/modelProfiles/llm/capabilitiesStore/Settings/ModelProfileModal）—— caPem 全链路投影
// 本脚本守住：① 聚合与占位判定的纯函数行为；② 本地自签 TLS 下「无 CA 必败、带 CA 必成」；
//   ③ 四层接线的源码守卫（防任何一层悄悄断链）。
//
// 用法：node scripts/llm-net-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const llmNet = require(join(root, 'electron', 'llmNet.cjs'));
const read = (p) => readFileSync(join(root, p), 'utf8');

// ===== A. SSE 聚合 =====
{
  const sse = [
    'data: {"id":"c1","object":"chat.completion.chunk","created":1700,"model":"m","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}',
    '',
    ': keep-alive 注释行应被忽略',
    'data: not-json 应被忽略',
    'data: {"choices":[{"index":0,"delta":{"content":"，世界"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
    'data: [DONE]',
  ].join('\n');
  const j = llmNet.aggregateSseToChatCompletion(sse);
  ok('A1 聚合出 chat.completion', !!j && j.object === 'chat.completion', JSON.stringify(j));
  eq('A2 content 拼接', j && j.choices[0].message.content, '你好，世界');
  eq('A3 finish_reason 取末值', j && j.choices[0].finish_reason, 'stop');
  ok('A4 usage 取携带帧', j && j.usage && j.usage.total_tokens === 5, JSON.stringify(j && j.usage));
  ok('A5 头部字段来自首帧', (j && j.id) === 'c1' && (j && j.model) === 'm', JSON.stringify(j && [j.id, j.model]));

  const reasoning = 'data: {"choices":[{"index":0,"delta":{"reasoning_content":"思维链"}}]}\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}';
  const jr = llmNet.aggregateSseToChatCompletion(reasoning);
  eq('A6 content 空时回落 reasoning_content', jr && jr.choices[0].message.content, '思维链');

  eq('A7 无 data 帧 → null', llmNet.aggregateSseToChatCompletion('HTTP/1.1 200 OK\nhello'), null);
  eq('A8 空文本 → null', llmNet.aggregateSseToChatCompletion(''), null);

  // 占位判定：判据收窄到 finish_reason==='in_progress' 且 content 空 —— 正常网关永远不命中
  ok('A9 in_progress+空 content → 占位', llmNet.chatCompletionLooksAsyncPlaceholder({ choices: [{ finish_reason: 'in_progress', message: { role: 'assistant', content: '' } }] }));
  ok('A10 正常 stop → 非占位', !llmNet.chatCompletionLooksAsyncPlaceholder({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'x' } }] }));
  ok('A11 stop+空 content → 非占位（callModel 有自己的空内容重试）', !llmNet.chatCompletionLooksAsyncPlaceholder({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }] }));
  ok('A12 缺 choices → 非占位', !llmNet.chatCompletionLooksAsyncPlaceholder({}));
}

// ===== B. 本地自签 TLS：无 CA 必败、带 CA 必成（openssl 缺失时优雅跳过）=====
{
  const dir = mkdtempSync(join(tmpdir(), 'bossclaw-llmnet-'));
  const keyF = join(dir, 'k.pem');
  const crtF = join(dir, 'c.pem');
  const binCandidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'];
  let openssl = null;
  for (const b of binCandidates) {
    const p = spawnSync(b, ['version'], { encoding: 'utf8' });
    if (p.status === 0) { openssl = b; break; }
  }
  if (!openssl) {
    console.log('[skip] B 组：本机无 openssl，跳过自签 TLS 实测');
  } else {
    const gen = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyF, '-out', crtF, '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' });
    ok('B0 生成自签证书', gen.status === 0 && existsSync(crtF), String(gen.stderr).slice(0, 160));

    const server = https.createServer({ key: fsRead(keyF), cert: fsRead(crtF) }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"pong":true}');
    });
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

    const noCa = await llmNet.requestOutbound({ url: `https://127.0.0.1:${port}/ping`, timeoutMs: 8000 });
    ok('B1 无 CA（默认严格校验）→ 失败', noCa.ok === false && !!noCa.error, JSON.stringify(noCa).slice(0, 160));
    ok('B2 失败原因带证书码（可定位，不再只有 fetch failed）', /CERT|CERTIFICATE|self.signed|unable to verify/i.test(String(noCa.error)), noCa.error);

    const withCa = await llmNet.requestOutbound({ url: `https://127.0.0.1:${port}/ping`, timeoutMs: 8000, caPem: fsRead(crtF) });
    ok('B3 带 CA（用户 PEM 作信任锚）→ 成功', withCa.ok === true && withCa.text.includes('pong'), JSON.stringify(withCa).slice(0, 160));

    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
}

// ===== C. 四层接线源码守卫 =====
{
  const main = read('electron/main.cjs');
  ok('C1 llm-proxy 处理器带 caPem 参数', /jc:llm-proxy.*caPem|caPem = ''\) =>/s.test(main) || /_event, url, payload, apiKey, timeoutMs = 90000, caPem/.test(main));
  ok('C2 占位判定接线（主进程）', main.includes('llmNet.chatCompletionLooksAsyncPlaceholder'));
  ok('C3 SSE 聚合降级接线（主进程）', main.includes('llmNet.aggregateSseToChatCompletion'));
  ok('C4 证书失败文案把原因说破', /证书校验失败/.test(main) && /自签名/.test(main));

  const preload = read('electron/preload/app.cjs');
  ok('C5 preload llmProxy 透传 caPem', /llmProxy: \(url, payload, apiKey, timeoutMs, caPem\) => ipcRenderer\.invoke\('jc:llm-proxy', url, payload, apiKey, timeoutMs, caPem\)/.test(preload));
  ok('C6 preload modelsProbe 透传 caPem', /modelsProbe: \(url, apiKey, timeoutMs, caPem\) => ipcRenderer\.invoke\('jc:models-probe', url, apiKey, timeoutMs, caPem\)/.test(preload));

  const api = read('src/lib/electronApi.ts');
  ok('C7 electronApi llmProxy 带第 5 参', /timeoutMs\?: number,\s*\n?\s*caPem\?: string/.test(api));
  const llm = read('src/lib/bossclaw/llm.ts');
  ok('C8 callModel 从配置取 caPem 并随请求下发', /const caPem = String\(config\?\.caPem \|\| ''\)\.trim\(\) \|\| undefined;/.test(llm) && /requestModel\(url, payload, apiKey, timeoutMs, caPem\)/.test(llm));
  ok('C9 TLS 失败翻成可操作提示（AI_TLS）', /AI_TLS/.test(llm) && /自签名/.test(llm));

  const types = read('src/lib/bossclaw/types.ts');
  ok('C10 ModelProfile 与 AppConfig.model 均有 caPem', (types.match(/caPem\?: string;/g) || []).length >= 2);
  const mp = read('src/lib/bossclaw/modelProfiles.ts');
  ok('C11 三处投影携带 caPem（快照/反投影/归一）', (mp.match(/caPem: String\(/g) || []).length === 3);

  const modal = read('src/components/ModelProfileModal.tsx');
  ok('C12 弹窗有「自签名 CA 证书」输入', /自签名 CA 证书/.test(modal) && /patch\(\{ caPem: e\.target\.value \}\)/.test(modal));

  const rt = read('src/lib/controlRuntime.ts');
  ok('C13 /state 快照对 caPem 报长度不报原文', /<pem \$\{String\(p\.caPem\)\.length\} chars>/.test(rt));

  const store = read('src/lib/bossclaw/capabilitiesStore.ts');
  ok('C14 能力探测与模型列表透传 caPem', (store.match(/MODELS_PROBE_TIMEOUT_MS, caPem/g) || []).length === 2);
  const settings = read('src/pages/Settings.tsx');
  ok('C15 设置页调用带 caPem', /probeModelCapabilities\(b, m, config\.model\.apiKey \|\| '', config\.model\.caPem \|\| undefined\)/.test(settings) && /listGatewayModels\(b, apiKeyRef\.current, config\.model\.caPem \|\| undefined\)/.test(settings));
}

// fsRead helper（放在使用点之后声明亦可，函数提升作用域覆盖 B 组）
function fsRead(p) {
  return readFileSync(p, 'utf8');
}

if (fails.length) {
  console.error(`llm-net regression: ${pass} passed, ${fails.length} failed`);
  for (const f of fails) console.error('FAIL ' + f);
  process.exitCode = 1;
} else {
  console.log(`llm-net regression: ${pass}/${pass} passed`);
}
