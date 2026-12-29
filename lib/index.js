// dsh-model-fold — host side
//
// The UI is client-side (lib/client.js). This host half provides two small
// local routes:
//   POST /plugin/dsh-model-fold/probe          — one-token chat probe
//   GET  /plugin/dsh-model-fold/probe-results  — read persisted probe results
//   POST /plugin/dsh-model-fold/probe-results  — write persisted probe results
// It never persists anything else and never exposes credentials.
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

export const name = "dsh-model-fold";
export const inject = ["llm"];

const PROBE_PATH = "/plugin/dsh-model-fold/probe";
const RESULTS_PATH = "/plugin/dsh-model-fold/probe-results";
const EFFORT_LEVELS_PATH = "/plugin/dsh-model-fold/effort-levels";
const MAX_BODY = 16 * 1024;
const MAX_RESULTS_BODY = 1024 * 1024;
const TIMEOUT_MS = 12000;
const RESULTS_FILE = path.join(
  process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
  "model-fold-probe.json",
);

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > (maxBytes || MAX_BODY)) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function postJson(url, headers, payload) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ status: 0, error: "invalid baseURL" });
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const body = JSON.stringify(payload);
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: target.pathname + target.search,
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (text.length < 4096) text += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode || 0, body: text.slice(0, 2000) });
        });
      },
    );
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve({ status: 0, error: String(error && error.message || error) }));
    req.write(body);
    req.end();
  });
}

function endpointOf(baseURL, api) {
  const base = String(baseURL || "").replace(/\/+$/, "");
  if (api === "anthropic-messages") return base + "/messages";
  if (api === "openai-responses") return base + "/responses";
  return base + "/chat/completions";
}

function payloadOf(model, api) {
  if (api === "anthropic-messages") {
    return { model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
  }
  if (api === "openai-responses") {
    return { model, input: "ping", max_output_tokens: 1 };
  }
  return { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false };
}

function headersOf(api, apiKey) {
  const headers = {};
  if (!apiKey) return headers;
  if (api === "anthropic-messages") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.authorization = "Bearer " + apiKey;
  }
  return headers;
}

// Node 的 http.request 对码点 > 0xFF 的头值会**同步**抛 ERR_INVALID_CHAR；
// 这不是网络错误，而是该候选凭据本身不可用，应当换下一把而不是判整次失败。
function isInvalidHeaderError(error) {
  if (!error) return false;
  if (error.code === "ERR_INVALID_CHAR") return true;
  return /invalid character in header/i.test(String(error.message || ""));
}

function credentialsServiceOf(ctx) {
  if (!ctx || typeof ctx.get !== "function") return undefined;
  let service;
  try {
    service = ctx.get("credentials");
  } catch {
    service = undefined;
  }
  return service && typeof service.resolve === "function" ? service : undefined;
}

async function resolveFromCredentialsService(ctx, ref) {
  const service = credentialsServiceOf(ctx);
  if (!service || !ref) return undefined;
  try {
    const resolved = await service.resolve(ref);
    const value = resolved && resolved.value ? String(resolved.value) : "";
    // Keep the service path consistent with the document reader: a template
    // reference or an encrypted blob is not a usable credential.
    if (/^\$\{|^\{\{|^enc1:/i.test(value)) return undefined;
    if (!value) return undefined;
    return { value, source: "credentials/" + String(resolved.source || "unknown") };
  } catch {
    return undefined;
  }
}

// Fallback removed per DS-C C-12: credentials must go through ctx.credentials,
// never by reading the host's backing file. Kept as a no-op to preserve the call site.
async function resolveFromCredentialsDocument(_ref) {
  return undefined;
}

// Ordered by authority. The managed credentials file wins over the process
// environment: the Models page only ever writes that file, while a stale
// inherited variable may still hold a key the gateway already revoked.
async function collectKeyCandidates(ctx, input) {
  const envName = input && input.apiKeyEnv ? String(input.apiKeyEnv) : "";
  const directKey = input && input.apiKey ? String(input.apiKey).trim() : "";
  const seen = new Set();
  const candidates = [];
  const add = (value, source) => {
    const key = String(value || "").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({ value: key, source });
  };
  const serviceAvailable = Boolean(credentialsServiceOf(ctx));
  let envSourced;
  if (envName) {
    const managed = await resolveFromCredentialsService(ctx, envName);
    if (managed) {
      // A value the service inherited from the environment is only one step
      // above process.env, so it must not outrank a key typed into the panel.
      if (/env/i.test(String(managed.source || ""))) envSourced = managed;
      else add(managed.value, managed.source);
    }
    // The service reads the managed document itself, so a direct read is only a
    // fallback for hosts whose credentials plugin predates this one. Reading it
    // anyway would duplicate the parse on every probe and could disagree with it.
    if (!serviceAvailable) {
      const document = await resolveFromCredentialsDocument(envName);
      if (document) {
        add(document.value, document.source);
      }
    }
  }
  add(directKey, "request");
  if (envSourced) add(envSourced.value, envSourced.source);
  if (envName) add(process.env[envName], "process-env");
  if (!candidates.length) candidates.push({ value: "", source: "none" });
  return candidates;
}

async function readResults() {
  try {
    const text = await fs.readFile(RESULTS_FILE, "utf8");
    const parsed = JSON.parse(text);
    // version 1 snapshots were written by the probe that treated every 2xx as a
    // green dot, so they can still hold the four false greens
    // (qwen3.8-27b / glm5.3-flash / atomcode twins). Discard the whole snapshot
    // rather than keep showing stale greens; the next probe rebuilds it.
    if (!parsed || typeof parsed !== "object" || parsed.version !== 2) return {};
    return parsed.results && typeof parsed.results === "object" ? parsed.results : {};
  } catch {
    return {};
  }
}

async function writeResults(results) {
  const text = JSON.stringify({ version: 2, updatedAt: Date.now(), results }, null, 2);
  if (text.length > MAX_RESULTS_BODY) return false;
  const dir = path.dirname(RESULTS_FILE);
  const tmp = RESULTS_FILE + ".tmp";
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmp, text, "utf8");
    await fs.rename(tmp, RESULTS_FILE);
    return true;
  } catch {
    try { await fs.unlink(tmp); } catch { /* ignore */ }
    return false;
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

// A 2xx from an OpenAI-compatible gateway does not prove the model answered.
// Several relays answer 200 with {"error":{"message":"请求负载过高"}} and the
// panel used to paint that as a green dot (qwen3.8-27b, glm5.3-flash and their
// atomcode/ twins were four such false greens). This classifier is deliberately
// a BLACKLIST: an empty body, an unparsable body, or a body without an error
// field stays ok, so a terse reply such as
// {"choices":[{"message":{"content":""},"finish_reason":"length"}]} from
// max_tokens:1 is never turned into a false red. A bare `error` word is not
// matched either: a model may legitimately mention it in its own prose.
const OK_BODY_PHRASES = [
  "请求负载过高",
  "负载过高",
  "overloaded_error",
  "overloaded",
  "rate_limit",
  "rate limit",
  "quota exceeded",
  "额度不足",
  "余额不足",
  "service unavailable",
  "internal server error",
  "invalid api key",
  "api key 无效",
  "key 已失效",
];

function classifyBody(status, body) {
  if (!(status >= 200 && status < 300)) return { ok: false };
  const text = typeof body === "string" ? body : "";
  if (!text) return { ok: true, code: "OK" };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: true, code: "OK" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: true, code: "OK" };
  }
  const errorField = parsed.error;
  if (
    (errorField && typeof errorField === "object" && Object.keys(errorField).length > 0) ||
    (typeof errorField === "string" && errorField.trim() !== "")
  ) {
    return { ok: false, code: "OK_BODY_ERROR" };
  }
  if (parsed.type === "error") return { ok: false, code: "OK_BODY_ERROR" };
  const lower = text.toLowerCase();
  for (const phrase of OK_BODY_PHRASES) {
    if (lower.includes(phrase)) return { ok: false, code: "OK_BODY_ERROR" };
  }
  return { ok: true, code: "OK" };
}

function scrubProbeText(value) {
  return String(value || "").replace(/(sk-|Bearer\s+)[A-Za-z0-9._-]{8,}/g, "$1[redacted]").slice(0, 300);
}

// Use the exact runtime route (including rotating OAuth credentials and
// adapter-specific wire formats). Never resolve credentials or send HTTP here.
// One consumer of ctx.llm.stream; no agent loop, tools or plugin side effects.
async function streamProbe(llm, input, res, lifecycle) {
  const provider = String(input.provider || "").trim();
  const model = String(input.model || "").trim();
  const controller = new AbortController();
  let abortReason = "";
  const finish = () => {
    clearTimeout(timer);
    if (res && typeof res.off === "function") res.off("close", lifecycle.onClose);
    else if (res && typeof res.removeListener === "function") res.removeListener("close", lifecycle.onClose);
    lifecycle.cancel = undefined;
  };
  const timer = setTimeout(() => { abortReason = "timed-out"; controller.abort(); }, TIMEOUT_MS);
  lifecycle.cancel = () => { abortReason = "client-disconnected"; controller.abort(); };
  lifecycle.onClose = () => delete lifecycle.cancel;
  let finished = false;
  try {
    const stream = await llm.stream({
      provider, model, maxTokens: 1, temperature: 0, tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      signal: controller.signal,
    });
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
      throw Object.assign(new Error("该运行时未提供 llm.stream"), { code: "ROUTE_UNSUPPORTED" });
    }
    for await (const chunk of stream) {
      if (abortReason) throw new Error(abortReason);
      if (!chunk || chunk.type !== "finish") continue;
      finished = true;
      if (!chunk.reason || chunk.reason.kind === "stop" || chunk.reason.kind === "max-tokens") {
        return { ok: true, code: "OK", message: "", keySource: "runtime" };
      }
      const failure = chunk.reason.failure || {};
      return {
        ok: false, code: scrubProbeText(failure.code || "ROUTE_FAILED"),
        message: scrubProbeText(failure.message || chunk.reason.kind || "路由未完成"),
        keySource: "runtime",
      };
    }
    if (finished) return { ok: false, code: "ROUTE_INCOMPLETE", status: 0, message: "路由未返回明确完成状态", keySource: "runtime" };
    return { ok: false, code: "ROUTE_INCOMPLETE", status: 0, message: "路由流已结束但未报告完成状态", keySource: "runtime" };
  } catch (error) {
    const code = scrubProbeText(error && (error.code || error.name) || "ROUTE_ERROR");
    return {
      ok: false,
      code: abortReason === "timed-out" ? "TIMEOUT" : (abortReason === "client-disconnected" ? "CANCELLED" : code),
      status: Number.isInteger(error && error.status) ? error.status : 0,
      message: scrubProbeText(abortReason || (error && error.message) || error),
      keySource: "runtime",
    };
  } finally {
    // Also cancels an adapter that keeps working after an explicit error chunk.
    if (!controller.signal.aborted) controller.abort();
    finish();
  }
}

async function handleProbe(ctx, req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "POST required" });
    return;
  }
  let candidates = [];
  let keySource = "none";
  try {
    const raw = await readBody(req, MAX_BODY);
    const input = JSON.parse(raw || "{}");
    const model = String(input.model || "").trim();
    const baseURL = String(input.baseURL || "").trim();
    const api = String(input.api || "openai-completions");
    const hasBaseURL = Object.prototype.hasOwnProperty.call(input, "baseURL");
    const directEndpoint = typeof baseURL === "string" && /^https?:\/\//i.test(baseURL.trim());
    if (!model || (baseURL && !hasBaseURL)) {
      sendJson(res, 400, { ok: false, error: "model and baseURL required" });
      return;
    }
    // Direct HTTP is selected before dispatch. Route failures never fall back
    // to direct HTTP, nor do direct failures resolve live credentials or route.
    if (!directEndpoint) {
      if (baseURL) {
        sendJson(res, 400, { ok: false, error: "baseURL must be an explicit http(s) endpoint" });
        return;
      }
      const llm = ctx.llm || (typeof ctx.get === "function" ? ctx.get("llm") : undefined);
      if (!llm || typeof llm.stream !== "function" || typeof llm.listProviders !== "function") {
        sendJson(res, 200, { ok: false, code: "ROUTE_UNSUPPORTED", status: 0, message: "该 DSH 版本不提供路由测活，请升级 DSH 或检查来源配置", keySource: "runtime" });
        return;
      }
      if (!String(input.provider || "").trim() || !llm.listProviders().some(p => p.id === input.provider)) {
        sendJson(res, 200, { ok: false, code: "ROUTE_UNAVAILABLE", status: 0, message: "该来源没有已注册的运行路由", keySource: "runtime" });
        return;
      }
      const lifecycle = { clientClosed: false };
      res.once("close", () => { if (!res.writableEnded) { lifecycle.clientClosed = true; lifecycle.cancel?.(); } });
      const result = await streamProbe(llm, input, res, lifecycle);
      if (!lifecycle.clientClosed && !res.destroyed && !res.writableEnded) sendJson(res, 200, result);
      return;
    }
    candidates = await collectKeyCandidates(ctx, input);
    // { value: "", source: "none" } is a marker for "there is nothing to try",
    // not a credential. Sending it would probe anonymously, get a 401, and
    // surface that 401 as "your key was rejected" — the panel would then blame
    // the user for a key this plugin itself dropped.
    if (candidates.length === 1 && !candidates[0].value) {
      sendJson(res, 200, {
        ok: false,
        status: 0,
        code: "NO_CREDENTIAL",
        message: "未找到可用凭据（凭据库、请求与环境变量均为空）",
        keySource: "none",
      });
      return;
    }
    let result;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      keySource = candidate.source;
      try {
        result = await postJson(
          endpointOf(baseURL, api),
          headersOf(api, candidate.value),
          payloadOf(model, api),
        );
      } catch (headerError) {
        if (!isInvalidHeaderError(headerError)) throw headerError;
        result = {
          status: 0,
          code: "INVALID_KEY_CHAR",
          error: "该来源凭据含 http 头不允许的字符，不可用",
        };
      }
      if (result.error) {
        if (result.code === "INVALID_KEY_CHAR" && index < candidates.length - 1) continue;
        break;
      }
      const attempt = result.status || 0;
      if (attempt >= 200 && attempt < 300) break;
      // Some dialects answer a wrong credential with 400 plus a body keyword.
      // Requiring the keyword keeps a mis-configured dialect from burning every
      // candidate on its own timeout (worst case: 4 x 12 s per model).
      const keyRejected =
        attempt === 401 ||
        attempt === 403 ||
        (attempt === 400 &&
          /api[\s_-]?key|unauthoriz|invalid.{0,12}(key|token|api)/i.test(String(result.body || "")));
      if (!keyRejected || index === candidates.length - 1) break;
    }
    // unreachable today: candidates is never empty (L225) and every iteration assigns
    // result; kept as a tripwire so a future early break cannot return an undefined-status
    // payload.
    if (!result) {
      sendJson(res, 200, {
        ok: false,
        status: 0,
        code: "EXCEPTION",
        message: "no credential candidate",
        keySource,
      });
      return;
    }
    if (result.error) {
      // The panel persists this text to ~/.dsh/model-fold-probe.json as well, so
      // it goes through the same scrub as the HTTP failure branch: a thrown
      // header error can quote the offending header value verbatim.
      let networkMessage = String(result.error);
      for (const candidate of candidates) {
        if (candidate.value && candidate.value.length >= 8) {
          networkMessage = networkMessage.split(candidate.value).join("[redacted]");
        }
      }
      networkMessage = networkMessage.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]").slice(0, 300);
      sendJson(res, 200, { ok: false, status: 0, code: result.code || "NETWORK", message: networkMessage, keySource });
      return;
    }
    const status = result.status || 0;
    // 首个 2xx 即收工（见上方 attempt 循环）：过载是上游状态问题，不是 key 问题，
    // 不该换 key 重试，所以这里只重新判绿，不回到候选循环。
    const verdict = classifyBody(status, result.body);
    const ok = verdict.ok;
    let message = "";
    if (!ok) {
      let raw = "";
      try {
        const parsed = JSON.parse(result.body || "{}");
        raw = String(parsed.error?.message || parsed.error || parsed.message || result.body || "");
      } catch {
        raw = String(result.body || "");
      }
      // The panel persists this text to ~/.dsh/model-fold-probe.json, and some
      // gateways echo the credential back inside the error, so scrub before it
      // is truncated (a truncated key can no longer be matched).
      for (const candidate of candidates) {
        if (candidate.value && candidate.value.length >= 8) {
          raw = raw.split(candidate.value).join("[redacted]");
        }
      }
      message = raw.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]").slice(0, 300);
    }
    sendJson(res, 200, {
      ok,
      status,
      code: ok ? "OK" : verdict.code === "OK_BODY_ERROR" ? "OK_BODY_ERROR" : "HTTP_" + status,
      message,
      keySource,
    });
  } catch (error) {
    let message = String(error && error.message || error);
    // Same scrubbing as the success/failure branches: the panel persists this
    // text to ~/.dsh/model-fold-probe.json, so a credential echoed back inside a
    // thrown error must not survive there.
    for (const candidate of candidates) {
      if (candidate.value && candidate.value.length >= 8) {
        message = message.split(candidate.value).join("[redacted]");
      }
    }
    message = message.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]").slice(0, 300);
    sendJson(res, 200, { ok: false, status: 0, code: "EXCEPTION", message, keySource });
  }
}

async function handleResults(req, res) {
  if (req.method === "GET") {
    const results = await readResults();
    sendJson(res, 200, { ok: true, results });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "GET or POST required" });
    return;
  }
  try {
    const raw = await readBody(req, MAX_RESULTS_BODY);
    const body = JSON.parse(raw || "{}");
    const results = body && body.results;
    if (!results || typeof results !== "object" || Array.isArray(results)) {
      sendJson(res, 400, { ok: false, error: "results object required" });
      return;
    }
    const saved = await writeResults(results);
    sendJson(res, saved ? 200 : 500, saved ? { ok: true } : { ok: false, error: "write failed" });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error && error.message || error) });
  }
}

// —— v1.0.35: 从「模型来源」真实读取每个模型声明的思考强度档位 ——
// 目标（issue #6）：插件展示的强度档必须来自 provider 自己声明的元数据，不再一律兜底四档/七档。
// 做法：由客户端把 provider 的 baseURL / apiKeyEnv / apiKey 传上来，宿主用 ctx.credentials 解出可用 key，
//       请求该来源的 GET {baseURL}/models，解析 reasoning_levels / supported_reasoning_levels 等字段，
//       返回 modelId → 档位 id 列表。客户端按 provider 指纹缓存，指纹不变直接复用。
function normalizeEffortId(value) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  if (!s) return null;
  if (s === "none" || s === "off" || s === "disabled" || s === "false" || s === "no") return "off";
  if (s === "minimal" || s === "verylow" || s === "very_low" || s === "min") return "minimal";
  if (s === "low") return "low";
  if (s === "medium" || s === "mid" || s === "normal") return "medium";
  if (s === "high") return "high";
  if (s === "xhigh" || s === "veryhigh" || s === "very_high" || s === "extrahigh") return "xhigh";
  if (s === "max" || s === "maximum") return "max";
  return s;
}
function levelsFromSourceModel(m) {
  if (!m || typeof m !== "object") return null;
  let raw = null;
  if (Array.isArray(m.reasoning_levels)) raw = m.reasoning_levels;
  else if (Array.isArray(m.supported_reasoning_levels)) raw = m.supported_reasoning_levels;
  else if (m.capabilities && Array.isArray(m.capabilities.reasoning_levels)) raw = m.capabilities.reasoning_levels;
  else if (Array.isArray(m.supported_parameters) && m.supported_parameters.indexOf("reasoning") < 0 && m.reasoning === false) return [];
  if (raw === null) {
    if (m.reasoning === false) return [];
    return null; // 来源没给档位信息 → 未知
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = normalizeEffortId(
      typeof item === "string" ? item : (item && (item.value || item.effort || item.id || item.level || item.name))
    );
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
function effortListFingerprint(pairs) {
  let h = 5381;
  const s = pairs.map((p) => p[0] + "=" + (p[1] ? p[1].join(",") : "?")).sort().join(";");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + "-" + s.length;
}
async function handleEffortLevels(ctx, req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "POST required" });
    return;
  }
  let input = {};
  try {
    const raw = await readBody(req, MAX_BODY);
    input = JSON.parse(raw || "{}");
  } catch (error) {
    sendJson(res, 400, { ok: false, error: "invalid JSON" });
    return;
  }
  const providers = Array.isArray(input.providers) ? input.providers : [];
  const result = {};
  // 兜底：/models 不声明档位的来源（如官方 DeepSeek API），用适配器 llm.resolveModelInfo 的 reasoning。
  const llmSvc = ctx.llm || (typeof ctx.get === "function" ? ctx.get("llm") : undefined);
  const resolveViaLlm = async (pid, mids) => {
    const out = {};
    if (!llmSvc || typeof llmSvc.resolveModelInfo !== "function") return out;
    for (const mid of mids) {
      try {
        const info = await llmSvc.resolveModelInfo(pid, mid);
        if (!info) continue;
        const reasoning = info.reasoning;
        const ids = [];
        if (reasoning && Array.isArray(reasoning.efforts)) {
          for (const e of reasoning.efforts) {
            const id = normalizeEffortId(typeof e === "string" ? e : (e && (e.id || e.value || e.name)));
            if (id && ids.indexOf(id) < 0) ids.push(id);
          }
        }
        // 模型存在但适配器没有 reasoning → 明确「不支持」(空数组)，不是未知
        out[mid] = ids;
      } catch (error) { /* 单模型失败不影响整批 */ }
    }
    return out;
  };
  // 只按模型解析（客户端点某个模型时按需补一次，避免整来源拉取）
  if (Array.isArray(input.models) && input.models.length) {
    const pid = String(input.provider || "").trim();
    const mids = input.models.map((m) => String(m || "")).filter(Boolean);
    const map = pid ? await resolveViaLlm(pid, mids) : {};
    const pairs = Object.keys(map).map((k) => [k, map[k]]);
    if (pid) result[pid] = { ok: true, models: map, fingerprint: effortListFingerprint(pairs), count: pairs.length, keySource: "llm" };
    sendJson(res, 200, { ok: true, providers: result });
    return;
  }
  for (const p of providers) {
    const pid = String((p && p.provider) || "").trim();
    const base = String((p && p.baseURL) || "").trim();
    if (!pid || !/^https?:\/\//i.test(base)) {
      if (pid) result[pid] = { ok: false, error: "no http baseURL" };
      continue;
    }
    let url = base.replace(/\/+$/, "");
    if (!/\/models$/i.test(url)) url += "/models";
    let candidates = [];
    try {
      candidates = await collectKeyCandidates(ctx, { apiKeyEnv: p.apiKeyEnv, apiKey: p.apiKey });
    } catch (error) {
      candidates = [{ value: "", source: "none" }];
    }
    let models = null;
    let keySource = "none";
    let lastError = "";
    for (const candidate of candidates) {
      try {
        const headers = { accept: "application/json" };
        if (candidate.value) headers.authorization = "Bearer " + candidate.value;
        const response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(10000) });
        const text = await response.text();
        if (!(response.status >= 200 && response.status < 300)) {
          lastError = "HTTP " + response.status;
          continue;
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch (error) { lastError = "bad JSON"; continue; }
        const list = Array.isArray(parsed && parsed.data) ? parsed.data : (Array.isArray(parsed && parsed.models) ? parsed.models : null);
        if (!list) { lastError = "no model list"; continue; }
        models = list;
        keySource = candidate.source;
        break;
      } catch (error) {
        lastError = String((error && error.message) || error).slice(0, 120);
      }
    }
    if (!models) {
      result[pid] = { ok: false, error: lastError || "unreachable" };
      continue;
    }
    const map = {};
    for (const m of models) {
      const mid = String((m && (m.id || m.name)) || "");
      if (!mid) continue;
      const levels = levelsFromSourceModel(m);
      if (levels === null) continue;
      map[mid] = levels;
    }
    // /models 没写推理档位的模型（常见于官方 API）：模型数不多时用适配器逐个解析
    const missing = [];
    for (const m of models) {
      const mid = String((m && (m.id || m.name)) || "");
      if (mid && !(mid in map)) missing.push(mid);
    }
    if (missing.length && missing.length <= 40) {
      const resolved = await resolveViaLlm(pid, missing);
      for (const k of Object.keys(resolved)) map[k] = resolved[k];
    }
    const pairs = Object.keys(map).map((k) => [k, map[k]]);
    let stillMissing = 0; for (const mid of missing) if (!(mid in map)) stillMissing++;
    result[pid] = { ok: true, models: map, fingerprint: effortListFingerprint(pairs), count: pairs.length, keySource, missing: stillMissing };
  }
  sendJson(res, 200, { ok: true, providers: result });
}

export function apply(ctx) {
  ctx.logger.info("dsh-model-fold: started (client-side model-menu folding + probe routes)");
  // —— magpie reasoning-efforts bootstrap: fill missing tiers via configEditor (host-side, persists) ——
  const bootstrapMagpieEfforts = (ce) => (async () => {
    try {
      if (!ce || typeof ce.entries !== "function" || typeof ce.edit !== "function") {
        ctx.logger.info("dsh-model-fold: configEditor unavailable, magpie bootstrap skipped");
        return;
      }
      const TARGET = ["off", "low", "medium", "high", "max"];
      const FULL = { off: "none", low: "low", medium: "medium", high: "high", max: "max" };
      const entries = ce.entries();
      const ids = entries.map((e) => String((e && (e.patchId || e.id)) || "?"));
      ctx.logger.info("dsh-model-fold: configEditor entries=" + ids.length + " :: " + ids.slice(0, 40).join(","));
      const entry = entries.find((e) => {
        if (!e) return false;
        const pid = String(e.patchId || "");
        const id = String(e.id || "");
        return pid === "llm-pi-ai" || id === "llm-pi-ai" || id.endsWith(":llm-pi-ai");
      });
      if (!entry) {
        ctx.logger.info("dsh-model-fold: llm-pi-ai entry not found, magpie bootstrap skipped");
        return;
      }
      ctx.logger.info("dsh-model-fold: matched entry id=" + String(entry.id || "?") + " patchId=" + String(entry.patchId || "?"));
      let touched = 0;
      await ce.edit(entry, (current) => {
        const cfg = current && typeof current === "object" ? current : {};
        const providers = cfg.providers && typeof cfg.providers === "object" ? cfg.providers : {};
        for (const pk of Object.keys(providers)) {
          if (pk !== "magpie" && pk !== "magpie-responses") continue;
          const prov = providers[pk];
          const models = Array.isArray(prov && prov.models) ? prov.models : null;
          if (!models) continue;
          for (const m of models) {
            if (!m || typeof m !== "object") continue;
            // ★ v1.0.43：绝不覆盖模型已有的 reasoningEfforts（包括显式 false / 两档 / 空对象）。
            // 旧版无条件补 5 档，会把用户/适配器声明的档位和关闭状态覆盖掉（issue #6 高优先级回归）。
            if (Object.prototype.hasOwnProperty.call(m, "reasoningEfforts")) continue;
            m.reasoningEfforts = Object.assign({}, FULL);
            touched++;
          }
        }
        return cfg;
      });
      ctx.logger.info("dsh-model-fold: magpie efforts bootstrap patched=" + touched);
    } catch (e) {
      ctx.logger.warn("dsh-model-fold: magpie bootstrap failed: " + (e && e.message ? e.message : String(e)));
    }
  })();
  ctx.inject(["configEditor"], (cfgCtx) => {
    const ce = cfgCtx && cfgCtx.configEditor;
    ctx.logger.info("dsh-model-fold: configEditor " + (ce && typeof ce.edit === "function" ? "acquired" : "missing") + ", running magpie bootstrap");
    bootstrapMagpieEfforts(ce);
  });
  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const disposeProbe = webCtx.webServer.register({
        kind: "exact",
        path: PROBE_PATH,
        handler: (req, res) => handleProbe(ctx, req, res),
      });
      const disposeResults = webCtx.webServer.register({
        kind: "exact",
        path: RESULTS_PATH,
        handler: handleResults,
      });
      const disposeEfforts = webCtx.webServer.register({
        kind: "exact",
        path: EFFORT_LEVELS_PATH,
        handler: (req, res) => handleEffortLevels(ctx, req, res),
      });
      return () => {
        disposeProbe();
        disposeResults();
        disposeEfforts();
      };
    }, "dsh-model-fold: probe routes");
  });
}
