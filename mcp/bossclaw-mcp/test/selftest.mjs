// test/selftest.mjs —— MCP 协议自检
// 以真实子进程方式启动服务，完成 initialize / tools/list / tools/call 握手，
// 并对若干只读工具做实际调用，验证服务可用。
// 用法：node test/selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', 'bin', 'bossclaw-mcp.mjs');
import { runWhitelistParity } from './whitelist-parity.mjs';
import { runBridgePath } from './bridge-path.mjs';

const spawnEnv = process.env.BOSSCLAW_REPO
  ? { ...process.env }
  : { ...process.env, BOSSCLAW_REPO: path.resolve(__dirname, '..', '..', '..') };
const child = spawn(process.execPath, [BIN], { stdio: ['pipe', 'pipe', 'pipe'], env: spawnEnv });

let buffer = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      console.error('❌ 收到非 JSON 的 stdout 行：', line.slice(0, 200));
      process.exitCode = 1;
      continue;
    }
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    } else {
      console.error('⚠️ 收到无法对应的消息：', JSON.stringify(msg).slice(0, 200));
    }
  }
});

const stderrChunks = [];
child.stderr.on('data', (c) => stderrChunks.push(c.toString('utf8')));

let seq = 0;
function rpc(method, params) {
  seq += 1;
  const id = seq;
  const payload = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
  child.stdin.write(`${JSON.stringify(payload)}\n`);
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`请求超时：${method}`));
      }
    }, 120_000);
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`);
}

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!pass) process.exitCode = 1;
}

try {
  // 0) 白名单双源一致性（H10 / P6-08）：MCP RENDERER_ACTIONS ⊆ controlRuntime.ts::handlers
  const parityExit = runWhitelistParity();
  record('白名单双源一致性', parityExit === 0, parityExit === 0 ? 'MCP ⊆ TS（差集仅豁免项 state）' : '发现 TS 侧不存在的幽灵动作');

  // 0b) 桥信息文件多路径查找（审查 #66 / 批次 10）：应用回退 tmpdir 时 MCP 仍能命中
  const bridgePathExit = await runBridgePath();
  record('桥信息路径解析', bridgePathExit === 0, bridgePathExit === 0 ? 'userData + tmpdir 双候选，回退分支可命中' : '多候选查找或 infoFile 标注异常');

  // 0c) 安装版形态下「应用目录」必须真实存在：它同时是 bossclaw_app_start 的 spawn cwd。asar 打包下
  //     resources/app 不是目录，指向它会让 Node 报 spawn ENOENT——且发生在 force 结束旧实例之后。
  //     默认子进程带 BOSSCLAW_REPO（custom 形态）测不到这条，单独起一个不带它的探针。
  {
    const probeEnv = { ...process.env };
    delete probeEnv.BOSSCLAW_REPO;
    const contextUrl = pathToFileURL(path.resolve(__dirname, '..', 'src', 'context.mjs')).href;
    const probe = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import(${JSON.stringify(contextUrl)}).then((m) => console.log(JSON.stringify({ mode: m.MODE, desktop: m.DESKTOP_DIR })))`],
      { encoding: 'utf8', env: probeEnv }
    );
    let shape = null;
    try {
      shape = JSON.parse(String(probe.stdout).trim());
    } catch { /* 下方断言 */
    }
    record(
      '应用目录（spawn cwd）真实存在',
      !!shape && (shape.mode !== 'installed' || fs.existsSync(shape.desktop)),
      shape ? `${shape.mode}: ${shape.desktop}` : String(probe.stderr || '').slice(0, 120)
    );
  }

  // 1) initialize
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'bossclaw-mcp-selftest', version: '1.0.0' },
  });
  const info = init.result;
  record('initialize 握手', !!info?.protocolVersion && info?.serverInfo?.name === 'bossclaw-mcp', `protocol=${info?.protocolVersion} server=${info?.serverInfo?.name}@${info?.serverInfo?.version}`);
  record('instructions 已下发', typeof info?.instructions === 'string' && info.instructions.includes('bossclaw_app_status'));
  record('instructions 含在场协议', typeof info?.instructions === 'string' && info.instructions.includes('bossclaw_agent_wake'));
  notify('notifications/initialized');

  // 2) ping
  const pong = await rpc('ping');
  record('ping', pong.result !== undefined);

  // 3) tools/list
  const list = await rpc('tools/list');
  const tools = list.result?.tools || [];
  record('tools/list', tools.length > 0, `${tools.length} 个工具`);
  const badSchema = tools.filter((t) => !t.name || !t.description || !t.inputSchema || t.inputSchema.type !== 'object');
  record('工具 schema 完整', badSchema.length === 0, badSchema.map((t) => t.name).join(', ') || '全部合法');
  // agent 代答组必须在册（应用未配置 API Key 时靠这四个工具接管 AI 生成与全自动发送；wake 负责持续在场）
  const agentNames = ['bossclaw_agent_tasks', 'bossclaw_agent_submit', 'bossclaw_agent_cancel', 'bossclaw_agent_send', 'bossclaw_agent_wake'];
  const missingAgent = agentNames.filter((n) => !tools.some((t) => t.name === n));
  record('agent 代答工具已注册', missingAgent.length === 0, missingAgent.length ? `缺：${missingAgent.join(', ')}` : agentNames.join(', '));
  const groups = tools.reduce((acc, t) => {
    const g = t.name.replace(/^bossclaw_/, '').split('_')[0];
    acc[g] = (acc[g] || 0) + 1;
    return acc;
  }, {});
  console.log(`   工具分组：${Object.entries(groups).map(([k, v]) => `${k}=${v}`).join(' ')}`);

  // 4) 只读工具实测（仅应用控制类；控制桥未开启时按「预期失败」处理）
  const readOnlySamples = [
    ['bossclaw_app_status', {}],
    ['bossclaw_app_state', {}],
    ['bossclaw_app_action', { action: 'navigate', params: { route: 'home' } }],
    ['bossclaw_agent_tasks', { waitMs: 0 }],
  ];
  const CONTROl_DEPENDENT = ['bossclaw_app_state', 'bossclaw_app_action', 'bossclaw_agent_tasks'];
  for (const [name, args] of readOnlySamples) {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res.result?.content?.[0]?.text || '';
    const isError = res.result?.isError === true;
    // 控制桥未开启时，这些工具「失败但给出明确启用指引」才是正确行为
    const mayFail = CONTROl_DEPENDENT.includes(name) ? '（控制桥未开启时预期失败）' : '';
    record(`tools/call ${name}`, !res.error && text.length > 0 && (!isError || mayFail !== ''), `${text.split('\n')[0].slice(0, 110)}${mayFail}`);
  }

  // 5) 错误处理
  const bad = await rpc('tools/call', { name: 'bossclaw_不存在', arguments: {} });
  record('未知工具返回错误', !!bad.error);
  const missingParam = await rpc('tools/call', { name: 'bossclaw_app_action', arguments: {} });
  record('缺参返回 isError', missingParam.result?.isError === true);
  // agent 代答的参数校验在进控制桥之前就应拦下（缺 id / 空 content），不依赖应用是否在跑
  const submitNoId = await rpc('tools/call', { name: 'bossclaw_agent_submit', arguments: {} });
  record('agent_submit 缺 id 返回 isError', submitNoId.result?.isError === true && /缺少 id/.test(submitNoId.result?.content?.[0]?.text || ''));
  const cancelNoId = await rpc('tools/call', { name: 'bossclaw_agent_cancel', arguments: {} });
  record('agent_cancel 缺 id 返回 isError', cancelNoId.result?.isError === true);

  // 5b) 在场监听：wake 返回的必须是本机绝对路径、可直接后台运行的命令（不依赖控制桥是否开启）
  const wake = await rpc('tools/call', { name: 'bossclaw_agent_wake', arguments: { maxWaitMs: 3000 } });
  const wakeData = wake.result?.structuredContent || {};
  const wakeText = wake.result?.content?.[0]?.text || '';
  record(
    'agent_wake 返回可运行的后台命令',
    wake.result?.isError !== true &&
      path.isAbsolute(wakeData.command || '') && fs.existsSync(wakeData.command || '') &&
      wakeData.script === path.resolve(__dirname, '..', 'bin', 'agent-wake.mjs') && fs.existsSync(wakeData.script || '') &&
      wakeData.args?.[1] === '--max-wait' && wakeData.args?.[2] === '3000' &&
      wakeData.shell?.includes(`"${wakeData.script}"`) && wakeData.runInBackground === true,
    wakeData.shell || wakeText.split('\n')[0]
  );
  record('agent_wake 文本含循环协议与先回填再拉起', /bossclaw_agent_submit/.test(wakeText) && /整批处理完再重新拉起/.test(wakeText) && /单消费者/.test(wakeText));
  record('agent_wake 输出不含令牌', !/token/i.test(wakeText) && !/token/i.test(JSON.stringify(wakeData)));

  // 5c) 返回的 command+args 确实能跑：隔离到空 userData（不受宿主活桥影响），桥不可用按契约 stderr 报 error、退出码 2
  const isolatedUserdata = fs.mkdtempSync(path.join(os.tmpdir(), 'bossclaw-wake-selftest-'));
  let wakeRun;
  try {
    wakeRun = spawnSync(wakeData.command, wakeData.args, {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, BOSSCLAW_USERDATA: isolatedUserdata, BOSSCLAW_CONTROL_BRIDGE_FILE: path.join(isolatedUserdata, 'no-bridge.json') },
    });
  } finally {
    fs.rmSync(isolatedUserdata, { recursive: true, force: true });
  }
  record(
    'agent_wake 命令可执行（桥不可用 → exit 2 + error）',
    wakeRun?.status === 2 && JSON.parse(String(wakeRun.stderr || '').trim().split('\n').pop() || '{}')?.type === 'error',
    `exit=${wakeRun?.status} ${String(wakeRun.stderr || '').trim().slice(0, 80)}`
  );

  // 5c) 现成注册片段（注册前用）：按 ZCode 形态打印，node 与入口必须是存在的绝对路径，且键集符合 strict schema
  for (const [target, pick] of [
    ['zcode', (j) => j?.mcp?.servers?.bossclaw],
    ['', (j) => j?.mcpServers?.bossclaw],
  ]) {
    const printed = spawnSync(process.execPath, [BIN, '--print-config', target].filter(Boolean), { encoding: 'utf8' });
    let entry = null;
    try {
      entry = pick(JSON.parse(printed.stdout));
    } catch { /* 下方断言 */ }
    const allowedKeys = target === 'zcode' ? ['type', 'command', 'args', 'timeoutMs'] : ['command', 'args', 'env'];
    record(
      `--print-config ${target || '(通用)'} 片段可用`,
      printed.status === 0 && !!entry &&
        path.isAbsolute(entry.command) && fs.existsSync(entry.command) &&
        entry.args?.length === 1 && entry.args[0] === BIN &&
        Object.keys(entry).every((k) => allowedKeys.includes(k)),
      entry ? `${entry.command} ${entry.args?.[0]}` : printed.stderr?.split('\n')[0]
    );
  }
  const unknownMethod = await rpc('nonexistent/method');
  record('未知方法返回 -32601', unknownMethod.error?.code === -32601);
} catch (e) {
  record('自检执行', false, String(e?.message || e));
} finally {
  child.stdin.end();
  child.kill();
  const failed = results.filter((r) => !r.pass);
  console.log(`\n汇总：${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((f) => f.name).join(', ')}` : ''}`);
  if (failed.length) {
    console.log('\n--- 服务 stderr ---');
    console.log(stderrChunks.join('').slice(-4000));
  }
  process.exit(process.exitCode || 0);
}
