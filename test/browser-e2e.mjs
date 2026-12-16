// Isolated browser/fixture test: real browser + unmodified patched client.js + patched host + local HTTP.
// No production profile, stored credential, or remote model is used. This is NOT a real provider certification.
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import * as fold from '../lib/index.js';

const deps = createRequire(process.env.DSH_PROFILE + '/package.json');
const { chromium } = deps(process.env.PLAYWRIGHT_NODE_PATH);
const root = new URL('../', import.meta.url);
const shots = new URL('../artifacts/', import.meta.url);
await fs.mkdir(shots, { recursive: true });
const outerChecks = [];
function record(id, name, pass, note = '') { outerChecks.push({ id, name, pass, note }); console.log(JSON.stringify(outerChecks.at(-1))); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const clientSrc = await fs.readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const version = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

let state = 'ok', aborts = 0;
const llm = {
  calls: [],
  listProviders: () => [{ id: 'isolated', name: 'Isolated' }],
  async *stream(req) {
    llm.calls.push(req);
    req.signal.addEventListener('abort', () => aborts++, { once: true });
    const st = state;
    if (st === 'ok') { yield { type: 'finish', reason: { kind: 'stop' } }; return; }
    if (st === 'error') { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'simulated invalid credential' } } }; return; }
    if (st === 'incomplete') { yield { type: 'text-delta', text: 'READY' }; return; }
    if (st === 'fail-after-text') { yield { type: 'text-delta', text: 'READY' }; yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'stream terminated' } } }; return; }
    if (st === 'throw') { yield { type: 'text-delta', text: 'READY' }; throw new Error('simulated stream transport error'); }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 14000);
      req.signal.addEventListener('abort', () => { clearTimeout(timer); reject(req.signal.reason || new Error('aborted')); }, { once: true });
    });
  }
};
let hooks;
const routes = {};
const ctx = {
  on(name, fn) { if (name === 'dispose') hooks = fn; }, logger: { info() {}, warn() {} }, llm,
  get(name) { return name === 'llm' ? llm : undefined; },
  inject: (deps, fn) => typeof fn === 'function' ? fn({ effect(fn) { hooks = fn(); }, get: ctx.get, webServer: {
    register(r) { routes[r.path] = r.handler; return () => { delete routes[r.path]; }; }
  } }) : undefined
};
fold.apply(ctx, {});
assert.ok(routes['/plugin/dsh-model-fold/probe']);
function attachment(pid, mid) {
  return `<!doctype html><html lang="zh"><style>#dsh-model-fold-style{display:none}</style><body><main><div id="app"></div></main><script>
    window.__errors=[]; window.addEventListener('error',e => window.__errors.push(String(e.error?.stack || e.message))); window.__DSH_MODEL_FOLD_TEST__ = true;
    const provider = {id:'isolated',name:'Isolated',models:[{id:'model-a',name:'Model A',reasoning:false}],api:'openai-completions'};
    const cfg = { llm: { providers: { isolated: { baseURL: '', apiKey: 'must-not-escape', api: 'openai-completions' } } } };
    const remotes = {
      settings: { describe: () => ({ getSnapshot: () => ({ value: cfg }) }) },
      llm: {},
      agentTeams: { get() { return null; } },
    };
    const svc = {
      modelDirectories: { catalog: { store: { getSnapshot: () => ({ value: { groups: [provider], selectedModel: 'model-a' } }) }, load() {} } },
      configForms: { describe: (ns) => ({ ensure: async () => {}, getSnapshot: () => ({value:{view:{namespaces:[{ns:'llm-pi-ai',value:{providers:{isolated:cfg.llm.providers.isolated}}}]}}}) }) },
      remote: new Proxy(remotes,{get(t,k){return k === 'then' ? undefined : (t[k] || remotes.llm)}})
    };
    window.__mockSvc = svc; window.addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.stack || e.reason)));
    const nativeFetch = window.fetch;
    window.fetchBeforeFold = nativeFetch;
    window.fetch = (url, opts) => nativeFetch(location.origin + url, opts);
    window.__ModuleLoader__ = {
      load(spec) {
        var module = { exports: {} };
        window.__moduleLoaderStep = 'factory';
        try {
          var _return = spec.factory((name) => {
            if (name === 'react') return { useEffect() {}, useRef(f) { return { current: f }; }, createElement(tag, p, ...children) { return { tag, p, children }; }, Fragment: 'Fragment' };
            if (name === 'react-dom') return { createPortal: x => x };
            return svc[name] || svc.remote[name] || (name === 'remote.llm' ? remotes.llm : {});
          });
          window.__factoryReturned = module.exports; window.__factoryKeysAfter = Object.keys(module.exports); window.__stateAfterFactory = module.exports.__test ? Object.keys(module.exports.__test) : null; window.__innerModuleType = typeof module; window.__same = window.__foldModule === module;
          window.__realFold = module.exports;
          window.__loaderResult = module.exports;
          window.__returned = _return;
          window.__returnType = typeof _return;
          window.__returnKeys = Object.keys(_return || {});
        } catch(e) { window.__bootError = String(e.stack || e); }
      }
    };
    document.body.appendChild(document.createElement('div'));
  </script><script src="/client.js"></script></body></html>`;
}
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path.startsWith('/plugin/dsh-model-fold/')) {
    const h = routes[path]; if (h) { await h(req, res); return; }
  }
  if (path === '/fixture') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(attachment()); return; }
  if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(clientSrc); return; }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1060, height: 740 } });
  const errors = [], clientResponses = [];
  page.on('pageerror', e => errors.push(e.message));
  const checks = []; const evidence = {};
  const SavePath = new URL('../artifacts/browser-e2e.json', import.meta.url);
  const record = (id, name, pass, note='') => { const x={ id, name, pass:!!pass, note: String(note) }; checks.push(x); outerChecks.push(x); console.log('TEST_RESULT', x.id, x.pass, x.note.slice(0,200)); return x.pass; };
  await page.addInitScript(() => { window.__e2eFinalChecks = []; });
  page.on('response', r => { if (r.url().endsWith('/plugin/dsh-model-fold/probe')) { void (r.request().method()==='POST' ? r.json() : {}).then(response => clientResponses.push({ request:r.request().postDataJSON(), method:r.request().method(), status:r.status(), response })).catch(e=>errors.push(String(e))); } });
  await page.addInitScript(() => { window.addEventListener('DOMContentLoaded', () => localStorage.removeItem('dsh-model-fold-probe-visible')); });
  await page.goto(origin + '/fixture');
  await wait(600);
  await wait(400);
  await page.evaluate(() => {
    const dbg = {}; window.__dbg = dbg; dbg.before = !!window.__foldModule;
    const e = window.__returned;
    window.__bundle = e;
    dbg.keys = Object.keys(e || {});
    dbg.type = typeof e?.apply; dbg.testKeys = Object.keys(e?.__test || {});
    if (typeof e?.apply === 'function') {
      const runtimeCtx = { effect(cb){ return cb(); }, get: name => window.__mockSvc[name] || window.__mockSvc.remote[name], inject(deps, cb){ window.__inject={deps:Array.from(deps)}; if (deps.includes('configForms') && cb) { cb({remote:window.__mockSvc.remote,configForms:window.__mockSvc.configForms,modelDirectories:window.__mockSvc.modelDirectories}); } } };
      try { window.__inner = e.apply(runtimeCtx); } catch (err) { window.__bootError = String(err.stack); }
    }
    dbg.panel = typeof e?.__test?.getPanel;
    dbg.cascade = !!document.getElementById('dsh-mf-cascade');
    dbg.dispose = typeof window.__dshModelFoldDispose;
    dbg.bundleVersion = window.__bundle?.version ?? null;
    dbg.bundleKeysCount = Object.keys(window.__bundle || {}).length;
  });
  await wait(600);
  await wait(600);
  const info = await page.evaluate(() => ({
    bootError: window.__bootError, dbg: window.__dbg, errors: window.__errors || [],
    loader: typeof window.__ModuleLoader__, hasFold: !!window.__realFold,
    exports: Object.keys(window.__realFold?.__test || {}), cascade: !!document.querySelector('#dsh-mf-cascade'),
    innerType: typeof window.__inner, innerKeys: Object.keys(window.__inner || {}),
    dispose: typeof window.__dshModelFoldDispose, inject: window.__inject
  }));
  info.pageErrors = errors;
  record('load', 'Chromium 真实载入修复客户端，无 boot 异常', !info.bootError && typeof info.dbg.dispose === 'string' && info.errors.length === 0, JSON.stringify(info));
  const mount = await page.evaluate(() => {
    const t = window.__returned.__test;
    t.buildCascade();
    document.getElementById('dsh-mf-cascade').classList.add('dsh-mf-open');
    const probe = t.getPanel();
    return { panel: typeof probe, html: document.querySelector('#dsh-mf-cascade')?.outerHTML.length };
  });
  record('mount', '真实客户端构造级联 DOM', mount.html > 0 && mount.panel === 'object', JSON.stringify(mount));
  const inspect = () => page.evaluate(() => {
    const p = document.querySelector('#dsh-mf-cascade');
    return { cls:p?.className, display:p&&getComputedStyle(p).display, opacity:p&&getComputedStyle(p).opacity, width:p?.getBoundingClientRect().width, styles:[...document.querySelectorAll('style')].map(s=>({id:s.id,len:s.textContent.length})) };
  });
  console.log('inspect', JSON.stringify(await inspect()));
  console.log('button-binding', await inspect().then(() => page.evaluate(() => { const b=document.querySelector('.dsh-mf-capcfg-visible'); const chain=[]; for(let n=b;n;n=n.parentElement) chain.push([n.tagName,n.id,n.className,getComputedStyle(n).display,getComputedStyle(n).visibility]); return {chain, click:typeof b.onclick, text:b.textContent}; })));
  await page.locator('.dsh-mf-capcfg-visible').dispatchEvent('click');
  await wait(200);
  console.log('inspect-visible', JSON.stringify(await inspect()));
  // 测试页无 Electron 官方触发按钮，只重建正常打开 UI 的 CSS 状态；
  // 不调用私有开关事件、不改 probeVisible，也不抹掉控制器自身逻辑。
  await page.evaluate(() => { const p = document.querySelector('#dsh-mf-cascade'); p.style.removeProperty('display'); p.classList.add('dsh-mf-open'); });
  await wait(120);
  console.log('display and visibility flags', await page.evaluate(() => ({ display:getComputedStyle(document.querySelector('#dsh-mf-cascade')).display, visible:document.querySelector('.dsh-mf-capcfg-visible').getAttribute('data-on'), marks:[...document.querySelectorAll('.dsh-mf-probe-mark')].map(x=>x.title) })));
  const stateText = () => page.locator('#dsh-mf-cascade').innerText();
  console.log('button-style', await page.evaluate(() => [...document.querySelectorAll('.dsh-mf-capcfg-btn')].map(b => ({ cls:b.className, rule:[...document.styleSheets].flatMap(ss=>{try{return [...ss.cssRules]}catch{return []}}).filter(r=>r.selectorText && b.matches(r.selectorText) && (r.style.display==='none'||r.style.visibility==='hidden')).map(r=>r.cssText), declarations:[...document.styleSheets].flatMap(ss=>{try{return [...ss.cssRules]}catch{return []}}).filter(r=>r.selectorText && b.matches(r.selectorText) && r.cssText.includes('display:none')).map(r=>r.cssText)  }))));
  console.log('parent-style', await page.evaluate(() => [...document.querySelectorAll('.dsh-mf-capcfg, .dsh-mf-capcfg > *')].map(b => ({ cls:b.className, display:getComputedStyle(b).display }))));
  console.log('vis', await page.locator('.dsh-mf-capcfg-probe-all').isVisible(), await page.locator('.dsh-mf-capcfg-visible').getAttribute('data-on'));
  console.log('buttons-detail', await page.evaluate(() => [...document.querySelectorAll('.dsh-mf-capcfg-btn')].map(b => ({ cls:b.className,rect:b.getBoundingClientRect().toJSON(),display:getComputedStyle(b).display,vis:getComputedStyle(b).visibility,on:b.getAttribute('data-on') }))));
  console.log('data-on', await page.locator('.dsh-mf-capcfg-visible').getAttribute('data-on'));
  let n = 0;
  await page.route('**/plugin/dsh-model-fold/probe', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    const body = route.request().postDataJSON();
    if (body.apiKey || body.baseURL) { record('key', '不得从隔离配置泄露 API key', false); await route.abort(); return; }
    n++;
    if (n === 1) {
      const response = await route.fetch();
      await wait(700);
      await page.evaluate(() => document.querySelector('.dsh-mf-capcfg-probe-all').click());
      await wait(200);
      const reopened = await stateText();
      console.log('after restart', reopened);
      console.log('reopen-buttons', await page.evaluate(() => [...document.querySelectorAll('.dsh-mf-capcfg-btn')].map(b=>[b.className,getComputedStyle(b).display]).filter(([c,d])=>c.includes('probe')||d!=='none')));
      console.log('models', await page.locator('#dsh-mf-cascade .dsh-mf-crow[data-model-id]').count(), await page.locator('#dsh-mf-cascade').evaluate(p => p.querySelector('.dsh-mf-col[data-col="2"] .dsh-mf-colbody')?.outerHTML));
      record('reopen', '关闭再开仍显示进行中的测活', reopened.includes('测活 0/1'), '');
      const reply = { ok: true, code: 'OK', message: '模拟联接', status: 200, keySource: 'runtime' };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply) });
    } else await route.continue();
  });
  await page.evaluate(() => document.querySelector('.dsh-mf-capcfg-probe-all').click());
  await wait(180);
  const loading = await stateText();
  record('loading', '真实点击进入测活 0/1', loading.includes('测活 0/1'), '');
  console.log('loading', loading);
  await page.waitForFunction(() => document.querySelector('.dsh-mf-capcfg-probe-all')?.textContent === '测活全部' && JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => !k.startsWith('dsh-model-fold-probe-') && k !== 'test-key-write') || '') || '{}')?.['isolated::model-a']?.ok === true, null, { timeout: 8000 }).catch(e => console.log('probe wait:', e.message));
  console.log('results', JSON.stringify({ clientResponses, store: await page.evaluate(() => localStorage.getItem(Object.keys(localStorage).find(k => !k.startsWith('dsh-model-fold-probe-') && k !== 'test-key-write') || '')), errors, status: await stateText() }));
  evidence.store = await page.evaluate(() => ({ keys:Object.keys(localStorage), sm:typeof window.__mockSvc, probe:window.__realFold?.__test?.getPanel?.(), stored:localStorage.getItem(Object.keys(localStorage).find(k => !k.startsWith('dsh-model-fold-probe-') && k !== 'test-key-write') || ''), writeTest: (() => { try { localStorage.setItem('test-key-write','yes'); return localStorage.getItem('test-key-write'); } catch(e) { return String(e); } })() }));
  console.log('localStorage.raw', await page.evaluate(() => Object.fromEntries(Object.entries(localStorage))));
  console.log('liveRows', await page.evaluate(() => [...document.querySelectorAll('.dsh-mf-crow[data-model-id]')].map(r=>r.outerHTML)));
  errors.forEach(x=>console.log('error-item',x));
  const done = await stateText();
  const final = await page.evaluate(() => { const r = {}; for (let i=0;i<localStorage.length;i++){ const k=localStorage.key(i); if (k.startsWith('dsh-model-fold-probe-') && k!=='dsh-model-fold-probe-visible') r[k]=localStorage.getItem(k); } return r; });
  console.log('local results', JSON.stringify(final));
  const parsed = Object.values(final).map(x=>JSON.parse(x)).find(x => x['isolated::model-a']);
  const row = page.locator('.dsh-mf-crow[data-model-id="model-a"]');
  record('final-status', '最终状态栏不再显示过期测活进度', done.includes('测活完成：可用 1/1') && !done.includes('测活 0/1'), '');
  if (!parsed || !parsed['isolated::model-a']?.ok) {
    record('final-marks', '测活结果能由真实显隐开关显示和隐藏', false, '结果未落盘');
  } else {
    const keys = await page.evaluate(() => Object.keys(localStorage).filter(k => !['dsh-model-fold-probe-visible', 'test-key-write'].includes(k)));
    record('probe-storage-key', '该真响应结果实际写入浏览器存储', keys.length === 1, JSON.stringify(keys));
    const visibleBtn = page.locator('.dsh-mf-capcfg-visible');
    if ((await page.evaluate(() => localStorage.getItem('dsh-model-fold-probe-visible'))) === '0') await visibleBtn.click();
    await wait(100);
    const shown = await row.locator('.dsh-mf-probe-mark').count();
    const title = shown ? await row.locator('.dsh-mf-probe-mark').first().getAttribute('title') : '';
    await visibleBtn.click();
    await wait(100);
    const hidden = await row.locator('.dsh-mf-probe-mark').count() === 0;
    evidence.ui = { hidden, shown, storageVisible: await page.evaluate(() => localStorage.getItem('dsh-model-fold-probe-visible')), title };
    record('final-marks', '结果可由显隐开关控制，打开后按保存结果显示可用', hidden && shown === 1 && (title || '').includes('可用'), JSON.stringify(evidence.ui));
  }
  record('persist', '结果保存到 localStorage（非真实模型兼容性）', parsed?.['isolated::model-a']?.ok === true && parsed?.['isolated::model-a']?.keySource === 'runtime', JSON.stringify(final));
  record('browser', '运行期间无浏览器或插件未捕获异常', errors.length === 0 && info.errors.length === 0, JSON.stringify(errors));
  console.log('done', done, 'post', final);
  console.log('assertions', outerChecks.length, 'passed', outerChecks.filter(x=>x.pass).length, outerChecks.filter(x=>!x.pass).map(x=>x.id));
} finally {
  await browser.close(); await new Promise(r => server.close(r)); hooks?.(); await fs.writeFile(new URL('../artifacts/browser-e2e.json', import.meta.url), JSON.stringify(outerChecks, null, 2));
}
if (!outerChecks.length || outerChecks.some(r => !r.pass)) process.exitCode=1;
