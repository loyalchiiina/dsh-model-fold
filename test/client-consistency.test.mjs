import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('MF_VERSION matches package.json version', () => {
  const m = source.match(/var MF_VERSION = "([^"]+)";/);
  assert.ok(m, 'MF_VERSION constant not found');
  assert.equal(m[1], pkg.version);
});

test('pruneProbeResults removes records absent from the current model catalog', () => {
  const begin = source.indexOf('function pruneProbeResults()');
  const end = source.indexOf('function loadProbeResults()', begin);
  assert.ok(begin >= 0 && end > begin, 'pruneProbeResults function not found');
  const raw = source.slice(begin, end);
  const context = {
    cascadeState: {
      groups: [{ id: 'keep-provider', models: [{ id: 'keep-model' }] }],
      probeResults: {
        'keep-provider::keep-model': { ok: true },
        'removed-provider::removed-model': { ok: false, code: 'NO_BASEURL' },
        'openai-codex::gpt-6.2-astra': { ok: false, code: 'NO_BASEURL' }
      }
    },
    probeKey: (pid, mid) => `${pid}::${mid}`
  };
  vm.runInNewContext(raw, context);
  const removed = context.pruneProbeResults();
  assert.equal(removed, 2);
  assert.deepEqual(Object.keys(context.cascadeState.probeResults), ['keep-provider::keep-model']);
});

test('pruneProbeResults refuses to prune when groups are not loaded yet', () => {
  const begin = source.indexOf('function pruneProbeResults()');
  const end = source.indexOf('function loadProbeResults()', begin);
  const raw = source.slice(begin, end);
  const context = {
    cascadeState: {
      groups: [],
      probeResults: { 'openai-codex::gpt-6.2-astra': { ok: false } }
    },
    probeKey: (pid, mid) => `${pid}::${mid}`
  };
  vm.runInNewContext(raw, context);
  assert.equal(context.pruneProbeResults(), 0);
  assert.equal(Object.keys(context.cascadeState.probeResults).length, 1);
});
