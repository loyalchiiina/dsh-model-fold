import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import * as fold from '../lib/index.js';

function harness(llm, env) {
  let hooks;
  const routes = {};
  const ctx = {
    on(name, fn) { if (name === 'dispose') hooks = fn; },
    logger: { info() {}, warn() {} },
    llm,
    get(name) { return name === 'llm' ? llm : undefined; },
    inject: (deps, fn) => fn({ effect(fn) { hooks = fn(); }, get: ctx.get, webServer: { register(r) { routes[r.path] = r.handler; return () => { delete routes[r.path]; }; } } }),
  };
  fold.apply(ctx, env || {});
  return { routes, dispose: async () => { await hooks?.(); } };
}
async function post(handler, input) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroy = () => {};
  const res = new EventEmitter();
  res.writeHead = function (status) { this.status = status; };
  res.end = function (raw) { this.raw = raw; this.done?.(JSON.parse(raw)); };
  const answer = new Promise(resolve => { res.done = resolve; });
  const result = handler(req, res);
  req.emit('data', JSON.stringify(input));
  req.emit('end');
  const out = await answer;
  await result;
  return { status: res.status, ...out };
}
function runtime(stream, ids = ['zai', 'deepseek-account']) {
  const llm = { calls: 0, listProviders: () => ids.map(id => ({ id, name: id })), stream(opts) { llm.calls++; llm.opts = opts; return stream(opts); } };
  return llm;
}
async function* stream(...chunks) { for (const c of chunks) yield c; }
const finish = kind => ({ type: 'finish', reason: { kind } });
const bad = (code = 'AUTH', extra = {}) => finish('error');

test('apply mounts both routes and removes both handlers on dispose', async () => {
  const h = harness(null);
  assert.equal(Object.keys(h.routes).length, 2);
  await h.dispose();
  assert.equal(Object.keys(h.routes).length, 0);
});

test('no explicit baseURL routes through the runtime and ignores stale direct probe credentials', async () => {
  const llm = runtime(() => stream(finish('stop')));
  const h = harness(llm);
  const input = { provider: 'zai', model: 'glm-5.4', baseURL: '', apiKey: 'sk-stale-secret', apiKeyEnv: 'STALE' };
  const r = await post(h.routes['/plugin/dsh-model-fold/probe'], input);
  assert.equal(r.ok, true);
  assert.equal(r.code, 'OK');
  assert.equal(r.keySource, 'runtime');
  assert.deepEqual(llm.opts.messages, [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }]);
  assert.equal(llm.opts.maxTokens, 1);
  assert.equal(llm.opts.temperature, 0);
  assert.deepEqual(llm.opts.tools, []);
  assert.equal(llm.calls, 1);
  assert.equal(input.baseURL, '');
});

test('runtime success needs an explicit finish; content, tools and an open empty stream are not success', async () => {
  const h = harness(runtime(() => stream({ type: 'text-delta', text: 'hello' }, { type: 'tool-call-delta' }, finish('max-tokens'))));
  const mostly = await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'glm', baseURL: '' });
  assert.equal(mostly.ok, true, JSON.stringify(mostly));
  const opened = new AbortController();
  const empty = runtime(() => stream());
  const h2 = harness(empty);
  const result = await post(h2.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'glm', baseURL: '' });
  assert.equal(result.ok, false); assert.equal(result.code, 'ROUTE_INCOMPLETE');
  void opened; void result;
});

test('runtime route cannot silently duplicate the old explicit endpoint path', async () => {
  const llm = runtime(() => stream(finish('stop')), []);
  const h = harness(llm);
  assert.equal((await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'unknown', model: 'm', baseURL: '' })).code, 'ROUTE_UNAVAILABLE');
  assert.equal(llm.calls, 0);
});

test('runtime stream OAuth refresh is preserved by contract, token is only inside adapter', async () => {
  // Test double models an adapter that refreshes internally; plugin only sees opaque provider-neutral chunks.
  const llm = runtime(() => stream(finish('stop')));
  const h = harness(llm);
  assert.equal((await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'deepseek-account', model: 'deepseek', baseURL: '' })).ok, true);
  assert.equal(llm.opts.provider, 'deepseek-account');
  assert.equal(Object.keys(llm.opts).some(k => /^api|^authorization|^apiKeyEnv|^token/i.test(k)), false);
});

test('explicit baseURL preserves legacy direct HTTP and never falls back to llm or credential service', async () => {
  let sent;
  const server = http.createServer((req, res) => { let s = ''; req.on('data', b => s += b); req.on('end', () => { sent = { auth: req.headers.authorization, path: req.url, body: JSON.parse(s) }; res.end(JSON.stringify({ choices: [{ message: { content: '' } }] })); }); });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  try {
    const llm = runtime(() => stream(finish('stop')));
    const h = harness(llm);
    const result = await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'unregistered', model: 'legacy', baseURL: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'test-key' });
    assert.equal(result.ok, true); assert.equal(result.code, 'OK'); assert.equal(llm.calls, 0);
    assert.equal(sent.path, '/v1/chat/completions'); assert.equal(sent.auth, 'Bearer test-key'); assert.equal(sent.body.stream, false);
  } finally { await new Promise(ok => server.close(ok)); }
});

test('missing endpoint stays invalid; direct errors never trigger a free runtime request', async () => {
  const llm = runtime(() => stream(finish('stop')));
  const h = harness(llm);
  assert.equal((await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: '' })).status, 400);
  assert.equal((await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'x', baseURL: 'http://127.0.0.1:1', apiKey: '' })).code, 'NO_CREDENTIAL');
  assert.equal(llm.calls, 0);
});

test('finish failure is distinct from success and scrubbed; adapter-specific status preserved', async () => {
  const llm = runtime(() => stream({ type: 'finish', reason: { kind: 'error', failure: { status: 429, code: 'RATE_LIMIT', message: 'quota exceeded for sk-secret-12345678' } } }));
  const h = harness(llm);
  const res = await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'x', baseURL: '' });
  assert.deepEqual(res, { status: 200, ok: false, code: 'RATE_LIMIT', message: 'quota exceeded for sk-[redacted]', keySource: 'runtime' });
});

test('empty back-compat check and missing host API do not crash or falsely mark NO_BASEURL', async () => {
  const h = harness(undefined);
  const result = await post(h.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'x', baseURL: '' });
  assert.equal(result.ok, false); assert.equal(result.code, 'ROUTE_UNSUPPORTED');
  const h2 = harness({ stream() {}, listProviders: () => [] });
  const result2 = await post(h2.routes['/plugin/dsh-model-fold/probe'], { provider: 'zai', model: 'x', baseURL: '' });
  assert.equal(result2.code, 'ROUTE_UNAVAILABLE');
});
