// electron/llmNet.cjs —— LLM 出网请求的共用底层（jc:llm-proxy / jc:models-probe 的唯一实现）
// ---------------------------------------------------------------------------
// 为什么单独一个模块：
//   1) 部分私有网关用自签名证书（实测 2026-12 的 111.228.54.166 网关：CN=issuer=该 IP），
//      双击启动的安装版拿不到 NODE_EXTRA_CA_CERTS（ZCode 只注入自己的进程树），Node 严格校验
//      直接 DEPTH_ZERO_SELF_SIGNED_CERT → 界面只剩「网络请求失败」。这里的解法是**由用户在模型
//      配置里提供该网关的 CA 证书（PEM）**：带 caPem 时走 node:https 并把 PEM 作为附加信任锚，
//      仍然严格校验（绝不全局关校验），信任范围只限这一个网关。
//   2) 同一网关对**非流式**请求返回「异步占位」：HTTP 200 + finish_reason='in_progress' +
//      空 content + usage 全 0；真实结果只有 stream:true 才拿得到（实测 2026-12）。占位判定与
//      SSE→非流式聚合放在这里，主进程识别到占位时自动改发流式并聚合，渲染层零改动。
// 纯函数 + 薄 IO：aggregate / 占位判定可直接单测（scripts/llm-net-regression.mjs）。

const https = require('node:https');

/** 出网响应体上限（与 main.cjs 的 L-2 口径一致） */
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 统一出网请求。返回 { ok, status, text, error? }。
 * @param {string} opts.url 完整 URL（调用方已做 SSRF 校验）
 * @param {string} [opts.caPem] 模型配置里的自签名 CA 证书（PEM 文本）。非空且 https → node:https + 该 CA
 *   （严格校验，信任锚 = 系统 CA + 此 PEM）；空 → 全局 fetch（既有路径，行为不变）。
 *   fetch 的 catch 里把 e.cause.code（如 DEPTH_ZERO_SELF_SIGNED_CERT）拼进 error —— 原实现只回
 *   'fetch failed'，真实原因被吞，用户无从定位。
 */
function requestOutbound({ url, method = 'GET', headers = {}, body = null, timeoutMs = 90000, caPem = '', maxBytes = DEFAULT_MAX_BYTES }) {
  const u = new URL(url);
  const payload = body == null ? null : typeof body === 'string' ? body : JSON.stringify(body);
  if (caPem && u.protocol === 'https:') {
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: u.hostname,
          port: u.port || 443,
          path: u.pathname + u.search,
          method,
          headers: { ...headers, ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}) },
          // 严格校验：信任锚 = Node 内置 CA + 用户提供的 PEM。不给 rejectUnauthorized:false 后门。
          ca: String(caPem),
          servername: u.protocol === 'https:' && /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) ? undefined : u.hostname,
        },
        (res) => {
          const chunks = [];
          let total = 0;
          let killed = false;
          res.setEncoding('utf8');
          res.on('data', (c) => {
            total += Buffer.byteLength(c);
            if (total <= maxBytes) {
              chunks.push(c);
              return;
            }
            killed = true;
            req.destroy(new Error(`响应体超过 ${maxBytes} 字节上限，已中止`));
          });
          res.on('end', () => {
            if (killed) return; // destroy 后的 end 不再上报半截数据
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: chunks.join('') });
          });
          res.on('error', (e) => resolve({ ok: false, status: res.statusCode, text: chunks.join(''), error: String(e.message || e) }));
        },
      );
      req.setTimeout(Math.max(1000, Number(timeoutMs) || 90000), () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ ok: false, status: 0, text: '', error: String((e.code ? `${e.code} ` : '') + e.message).trim() }));
      if (payload) req.write(payload);
      req.end();
    });
  }
  return fetch(url, { method, headers, body: payload == null ? undefined : payload })
    .then(async (res) => {
      const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
      let text = '';
      if (reader) {
        const decoder = new TextDecoder('utf-8');
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* 忽略 */ }
            throw new Error(`响应体超过 ${maxBytes} 字节上限，已中止`);
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } else {
        text = await res.text();
      }
      return { ok: res.ok, status: res.status, text };
    })
    .catch((e) => {
      const cause = e && e.cause;
      const code = cause && cause.code ? `${cause.code} ` : '';
      return { ok: false, status: 0, text: '', error: `${code}${String((cause && cause.message) || e.message || e)}` };
    });
}

/**
 * 占位判定：非流式响应是不是上面说的「异步占位」。判据收得很窄 —— finish_reason==='in_progress'
 * （非 OpenAI 兼容的标准取值）且 content 为空；正常网关永远不会命中，不会误伤。
 */
function chatCompletionLooksAsyncPlaceholder(parsed) {
  const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  if (!choice) return false;
  const content = String((choice.message && choice.message.content) || '').trim();
  return choice.finish_reason === 'in_progress' && !content;
}

/**
 * 把 chat.completion.chunk 的 SSE 文本聚合成一次非流式 chat.completion 形状。
 * 处理：content 增量拼接、reasoning_content 兜底（思考型网关 content 为空时取思维链，与非流式兜底
 * 同口径）、finish_reason 取最后一次出现的非空值、usage 取任意携带 usage 的帧、[DONE] 与坏行忽略。
 * 没有任何可解析的 data 帧 → null（调用方保留原响应，不硬造结果）。
 */
function aggregateSseToChatCompletion(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  let head = null;
  let content = '';
  let reasoning = '';
  let finish = '';
  let usage = null;
  let sawAny = false;
  for (const line of lines) {
    const m = line.match(/^data:\s*(.*)$/);
    if (!m) continue;
    const data = m[1].trim();
    if (!data || data === '[DONE]') continue;
    let j;
    try { j = JSON.parse(data); } catch { continue; }
    sawAny = true;
    if (!head && (j.id || j.created || j.model)) head = { id: j.id, created: j.created, model: j.model };
    if (j.usage && typeof j.usage === 'object') usage = j.usage;
    const c = j.choices && j.choices[0];
    if (!c) continue;
    const d = c.delta || {};
    if (typeof d.content === 'string') content += d.content;
    if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
    if (c.finish_reason) finish = c.finish_reason;
  }
  if (!sawAny) return null;
  return {
    id: (head && head.id) || '',
    object: 'chat.completion',
    created: (head && head.created) || Math.floor(Date.now() / 1000),
    model: (head && head.model) || '',
    choices: [{ index: 0, message: { role: 'assistant', content: content || reasoning }, finish_reason: finish || 'stop' }],
    usage: usage || null,
  };
}

module.exports = { requestOutbound, chatCompletionLooksAsyncPlaceholder, aggregateSseToChatCompletion, DEFAULT_MAX_BYTES };
