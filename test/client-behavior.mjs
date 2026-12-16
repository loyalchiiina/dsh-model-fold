import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const begin = source.indexOf('function runProbe(');
const end = source.indexOf('function probeProviderModels()', begin);
assert.ok(end > begin);
assert.ok(begin > 0 && end > begin);
const raw = source.slice(begin, end).replace(/^[\t ]*function runProbe\(scope\) \{[\r\n]*/, '');
const tick = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

async function arrange(providers, tasks, response) {
  const context = {
    probe: { running: false }, cs: { modelRows: {}, probeRunning: true, probeVisible: true, probeScope: '', probeResults: {} },
    date: { now: () => 1 }, _status: [], saved: [], rows: [], requests: [], releases: [],
    setStatus(v) { this.status.push(v); }, save() { this.saved.push(1); }, marks() {}, clear() {}, setStatus: (v) => context._status.push(v), save: () => context.saved.push(1), marks: () => {}, clear: () => {},
    mark(row, state, msg) { this.rows.push({ row, state, msg }); }, mark: (row, state, msg) => context.rows.push({ row, state, msg }), pkey(a, b) { return a + ':' + b; },
    getSvc: (name) => name === 'configForms' ? ({ describe: () => ({ ensure: async () => {}, getSnapshot: () => ({ value: { view: { namespaces: [{ ns: 'llm-pi-ai', value: { providers } }] } } }) }) }) : null,
    taskOf: () => tasks.slice(),
  };
  let body = raw
    .replace('if (PROBE.running) return;', '')
    .replace('cascadeEl ? cascadeEl.querySelectorAll(".dsh-mf-crow[data-model-id]") : [];', '[];')
    .replace('rows.length; rj++)', 'rows.length && false; rj++)')
    .replaceAll('PROBE.', 'probe.').replaceAll('cascadeState.', 'cs.')
    .replace('PROBE', 'probe').replace('Date', 'date').replace('cascadeState', 'cs')
    .replaceAll('probeButtonsSync()', 'void 0').replaceAll('saveProbeResults()', 'save()')
    .replaceAll('setCapStatus', 'setStatus').replace('probeKey(', 'pkey(').replaceAll('applyProbeMarks()', 'marks()').replace('clearProbeMarks()', 'clear()')
    .replaceAll('setProbeMark', 'mark').replace('cascadeEl', 'document.el').replace('probeTasksOf(', 'taskOf(')
    ;
  body = body.replace('Date.now()', 'date.now()');
  context.status = context._status;
  if (process.env.PROBE_STUB_DEBUG) { const script = `(function runProbe(scope) { ${body.trimEnd().replace(/\}[\t ]*$/, '')} })`.replaceAll('fetch(', 'fetch("/p", ').replace('Promise.resolve', 'console.log("ERR", e); Promise.resolve'); try { new vm.Script(script); console.log('COMPILED'); } catch(e) { console.log(e.stack); } }
  context.console = console;
  context.fetch = (url, req) => new Promise(resolve => {
    context.requests.push(JSON.parse(req.body));
    context.releases.push(() => resolve({ status: response.status || 200, json: async () => response.answer || {} }));
  });
  context.document = { el: { querySelectorAll: () => [] } };
  context.cs.groups = tasks.map(t => ({ id: t.providerId, models: [t.model] }));
  if (process.env.PROBE_STUB_DEBUG) { const script = `(function runProbe(scope) { ${body.trimEnd().replace(/\}[\t ]*$/, '')} })`.replaceAll('fetch(', 'fetch("/p", '); try { new vm.Script(script); console.log('SCRIPT OK'); } catch (e) { console.log(e.stack); console.log(script.split(/\r?\n/).slice(48,65).map((l,i)=>`${i+50}: ${l}`).join('\n')); } }
  context.runProbe = new vm.Script(`(function runProbe(scope) { ${body.trimEnd().replace(/\}[\t ]*$/, '')} })`).runInNewContext(context);
  context.runProbe('all');
  if (process.env.PROBE_STUB_DEBUG) console.log('FIRST', context.status);
  await tick();
  if (process.env.PROBE_STUB_DEBUG) console.log({ status: context.status, probe: context.probe, requests: context.requests });
  return context;
}

test('production client probe: all legacy and credential providers routed, only real explicit endpoints direct', async () => {
  const ids = ['oauth', 'zai', 'direct', 'blank', 'ftp', 'http-wrong-method'];
  const tasks = ids.map(id => ({ providerId: id, model: { id } }));
  const providers = {
    oauth: { api: 'custom', apiKey: 'must-not-send-client' }, zai: { baseURL: ' ', apiKey: 'must-not-send-client', apiKeyEnv: 'ZAI' },
    direct: { baseURL: 'https://direct.example/v1', api: 'anthropic-messages', apiKey: 'legacy-direct', apiKeyEnv: 'DIRECT' },
    blank: { baseURL: '', apiKey: 'must-not-send-client' }, ftp: { baseURL: 'ftp://invalid.test', apiKey: 'must-not-send-client' },
    'http-wrong-method': { baseURL: 'https://direct.example/v1', api: 'custom', apiKey: 'legacy-direct' },
  };
  const c = await arrange(providers, tasks, { answer: { ok: true, code: 'OK', keySource: 'runtime' } });
  assert.equal(c.status[1], '测活 0/6');
  assert.equal(c.requests.length, 4);
  for (const item of c.requests) {
    if (item.provider === 'direct') {
      assert.equal(item.baseURL, providers.direct.baseURL); assert.equal(item.apiKey, 'legacy-direct'); assert.equal(item.apiKeyEnv, 'DIRECT'); assert.equal(item.api, 'anthropic-messages');
    } else {
      assert.equal(item.baseURL, ''); assert.equal(item.apiKey, ''); assert.equal(item.apiKeyEnv, ''); assert.equal(item.api, undefined);
    }
  }
  for (const i of c.releases.splice(0, 4)) i();
  await tick();
  assert.equal(c.requests.length, 6); assert.equal(c.requests[4].provider, 'ftp'); assert.equal(c.requests[4].baseURL, ''); assert.equal(c.probe.done, 4);
  for (const i of c.releases.splice(0)) i();
  await tick();
  assert.equal(c.rows.length, 12); assert.ok(c.rows.filter(row => row.state !== 'pending').every(row => row.state === 'ok'));
  assert.equal(c.probe.ok, 6); assert.equal(c.probe.running, false);
});

test('client runtime/version errors are visible as infrastructure failures, not healthy probes', async () => {
  const providers = { auth: {} }; const tasks = [{ providerId: 'auth', model: { id: 'm' } }];
  for (const [code, answer, pattern] of [
    ['unsupported', { ok: false, code: 'ROUTE_UNSUPPORTED', message: '宿主测活入口不存在' }, /宿主测活入口不存在/],
    ['roadmap_missing', { ok: false, code: 'ROUTE_UNAVAILABLE', message: '该来源没有已注册的运行路由' }, /没有已注册的运行路由/],
  ]) {
    const c = await arrange(providers, tasks, { answer });
    for (let j = 0; j < 8 && c.probe.done < 1; j++) { for (const i of c.releases.splice(0)) i(); await tick(); }
    assert.equal(c.probe.ok, 0, code); assert.equal(c.rows.find(row => row.state !== 'pending').state, 'bad');
    assert.match(c.status.at(-1), /测活失败/); assert.match(c.status.at(-1), pattern);
  }
});

test('client continues remaining models after infrastructure error and reports an updated-probe requirement', async () => {
  const providers = { a: {}, b: {} }; const tasks = ['a', 'b'].map(id => ({ providerId: id, model: { id } }));
  const c = await arrange(providers, tasks, { status: 500, answer: { ok: false, code: 'ROUTE_UNAVAILABLE', message: '该来源没有已注册的运行路由' } });
  for (let j = 0; j < 8 && c.probe.done < 2; j++) { for (const i of c.releases.splice(0)) i(); await tick(); }
  assert.equal(c.probe.done, 2); assert.equal(c.probe.fail, 2); assert.match(c.status.at(-1), /没有已注册的运行路由/);
  const old = await arrange(providers, tasks, { status: 404, answer: { ok: false, message: '宿主探针尚未加载' } });
  for (let j = 0; j < 8 && old.probe.done < 2; j++) { for (const i of old.releases.splice(0)) i(); await tick(); }
  assert.equal(old.probe.done, 2); assert.match(old.status.at(-1), /宿主 probe 未加载/);
});
