import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const start = source.indexOf('var SOURCE_EFFORT_KEY');
const end = source.indexOf('function effortListFor(', start);
assert.ok(start >= 0 && end > start);
const hour = 3600000;
const now = 24 * hour;

// Run the client cache code with a manual clock and explicitly ordered responses.
function fixture(entry) {
  let time = now;
  const requests = [];
  const ctx = vm.createContext({
    Date: { now: () => time }, EFFORT_TIER_LABEL: {}, cascadeEl: null, effortState: null,
    localStorage: { getItem: () => JSON.stringify({ p: entry }), setItem() {} },
    fetch(_, { body }) {
      let resolve;
      const promise = new Promise(r => { resolve = r; });
      requests.push({ ...JSON.parse(body), resolve });
      return promise;
    },
  });
  vm.runInContext(source.slice(start, end), ctx);
  ctx.providerViewMap = () => ({ p: { baseURL: 'https://example.invalid' } });
  return {
    requests, advance: ms => { time += ms; },
    source: () => ctx.ensureSourceEfforts('p', true),
    single: id => ctx.ensureModelEfforts('p', id),
    ids: id => Array.from(ctx.sourceEffortsFor('p', id)?.list ?? [], x => x.id),
    hint: id => ctx.effortStatusText('p', id, ctx.sourceEffortsFor('p', id)),
    async reply(index, models, missing = 0) {
      const p = { ok: true, models, missing };
      requests[index].resolve({ json: async () => ({ ok: true, providers: { p } }) });
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('partial refresh neither revives nor extends older snapshot entries', async () => {
  const f = fixture({ at: now - 5 * hour, models: { old: ['low'] } });
  f.source();
  await f.reply(0, {}, 45);
  assert.deepEqual(f.ids('old'), ['low']);
  f.advance(hour);
  assert.deepEqual(f.ids('old'), []);
  f.source();
  await f.reply(1, { other: ['high'] }, 45);
  assert.deepEqual(f.ids('old'), []);
});

for (const missing of [0, 45]) {
  test(`incoming tiers replace stale per-model timestamp (missing=${missing})`, async () => {
    const f = fixture({ at: now, modelAt: { m: now - 7 * hour }, models: { m: ['low'] } });
    f.source();
    await f.reply(0, { m: ['high'] }, missing);
    assert.deepEqual(f.ids('m'), ['high']);
    f.single('m');
    assert.equal(f.requests.length, 1);
  });
}

test('expired snapshot cleanup preserves fresh single-model siblings', async () => {
  const f = fixture({ at: now - 7 * hour, models: { a: ['low'], b: ['high'] }, modelAt: { b: now - 2 * hour } });
  f.single('c');
  await f.reply(0, { c: ['max'] });
  assert.deepEqual(f.ids('a'), []);
  assert.deepEqual(f.ids('b'), ['high']);
  assert.deepEqual(f.ids('c'), ['max']);
});

test('expired entry can retry once; explicit empty declaration is a cache hit', async () => {
  const f = fixture({ at: now, incomplete: true, models: { m: ['low'], empty: [] }, modelAt: { m: now - 7 * hour } });
  f.single('empty');
  assert.equal(f.hint('empty'), '无档');
  f.single('m');
  f.single('m');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].models, ['m']);
  assert.equal(f.hint('m'), '读取');
  await f.reply(0, { m: ['high'] });
  assert.deepEqual(f.ids('m'), ['high']);
});

for (const first of ['single', 'source']) {
  test(`partial response keeps concurrent model result (${first} first)`, async () => {
    const f = fixture();
    f.single('m');
    f.source();
    if (first === 'single') await f.reply(0, { m: ['high'] });
    assert.equal(f.hint('other'), '读取');
    await f.reply(1, {}, 45);
    if (first === 'source') await f.reply(0, { m: ['high'] });
    assert.deepEqual(f.ids('m'), ['high']);
    f.source();
    await f.reply(2, {});
    assert.deepEqual(f.ids('m'), []);
    assert.equal(f.hint('m'), '无档');
  });
}

test('incoming tiers renew fresh per-model timestamp instead of keeping older modelAt', async () => {
  const f = fixture({ at: now, modelAt: { m: now - hour }, models: { m: ['low'] }, incomplete: true });
  f.source();
  await f.reply(0, { m: ['low', 'max'] }, 1);
  f.advance(5.5 * hour);
  assert.deepEqual(f.ids('m'), ['low', 'max']);
});

test('single-model failure is scoped per model and resets on retry', async () => {
  const f = fixture({ at: now, incomplete: true, models: { m0: ['low', 'high'] } });
  f.single('m1');
  assert.equal(f.hint('m1'), '读取');
  await f.reply(0, {});
  assert.equal(f.hint('m1'), '无档');
  assert.equal(f.hint('m2'), '读取');
  f.advance(2 * 60 * 1000);
  f.single('m1');
  assert.equal(f.hint('m1'), '读取');
  await f.reply(1, { m1: ['medium'] });
  assert.deepEqual(f.ids('m1'), ['medium']);
});

test('legacy v2 cache without modelAt remains readable and upgrades cleanly', async () => {
  const f = fixture({ at: now - hour, models: { a: ['low', 'high'], empty: [] }, incomplete: false });
  assert.deepEqual(f.ids('a'), ['low', 'high']);
  assert.equal(f.hint('empty'), '无档');
  f.single('b');
  await f.reply(0, { b: ['medium'] });
  f.advance(5.5 * hour);
  assert.deepEqual(f.ids('a'), []);
  assert.deepEqual(f.ids('b'), ['medium']);
});
