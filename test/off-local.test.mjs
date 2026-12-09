// Q4 (Pat 09/12/2026): the weekly NZ copy of Open Food Facts.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);
const offLocal = require_('../src/utils/offLocal.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plated-off-'));
const product = i => ({
  code: String(9400000000000 + i), product_name: `Thing ${i}`, brands: 'Brand',
  serving_size: '30 g', nutrition_data_per: '100g',
  nutriments: { 'energy-kcal_100g': 100 + i, proteins_100g: 5, sodium_100g: 0.2, 'energy-kj': 1 },
  last_modified_t: 1500000000 + i * 1000,
});
// A fake search.openfoodfacts.org: `total` NZ products (one every 1000 s of
// last_modified_t), filtered by the query's time range, served 1000 a page, and
// like the real engine it won't page past 10,000 hits or count exactly past them.
const fakeOff = (total, calls = []) => async url => {
  calls.push(url);
  const u = new URL(url);
  const page = Number(u.searchParams.get('page'));
  const [, lo, hi] = u.searchParams.get('q').match(/last_modified_t:\[(\d+) TO (\d+)\]/).map(Number);
  const all = [];
  for (let i = 0; i < total; i++) { const p = product(i); if (p.last_modified_t >= lo && p.last_modified_t <= hi) all.push(p); }
  if (page > 10) return { ok: false, status: 400 };
  return { ok: true, json: async () => ({ count: Math.min(all.length, 10000), is_count_exact: all.length <= 10000,
                                          hits: all.slice((page - 1) * 1000, page * 1000) }) };
};
const noWait = async () => {};

test('compact keeps only what a scan needs', () => {
  const c = offLocal.compact(product(1));
  assert.deepStrictEqual(Object.keys(c.nutriments).sort(), ['energy-kcal_100g', 'proteins_100g']);
  assert.strictEqual(c.serving_size, '30 g');
  assert.strictEqual(offLocal.compact({ code: 'abc' }), null);
  assert.strictEqual(offLocal.compact({}), null);
});

test('refresh pages through every NZ product and lookup finds them', async () => {
  const dir = tmp();
  const calls = [];
  const r = await offLocal.refresh({ dir, fetchImpl: fakeOff(2500, calls), wait: noWait });
  assert.deepStrictEqual([r.count, r.complete], [2500, true]);
  assert.strictEqual(calls.length, 3);
  assert.ok(calls.every(u => new URL(u).searchParams.get('q').startsWith('countries:"en:new-zealand"')));
  const hit = offLocal.lookup(['123', String(9400000002499)], dir);
  assert.strictEqual(hit.code, '9400000002499');
  assert.strictEqual(hit.product.product_name, 'Thing 2499');
  assert.strictEqual(offLocal.isStale(dir), false);
  assert.strictEqual(offLocal.info(dir).count, 2500);
});

test('a broken refresh keeps the old copy', async () => {
  const dir = tmp();
  await offLocal.refresh({ dir, fetchImpl: fakeOff(1500), wait: noWait });
  await assert.rejects(offLocal.refresh({ dir, fetchImpl: fakeOff(10), wait: noWait }), /only 10 products/);
  const deadEarly = async url => (new URL(url).searchParams.get('page') === '1'
    ? fakeOff(1500)(url) : { ok: false, status: 503 });   // every try at page 2 fails
  // page 1 (1000 products) then a failure: 1000 is enough to keep, saved as a partial copy
  const partial = await offLocal.refresh({ dir: tmp(), fetchImpl: deadEarly, wait: noWait });
  assert.deepStrictEqual([partial.count, partial.complete], [1000, false]);
  const down = async () => ({ ok: false, status: 503 });
  await assert.rejects(offLocal.refresh({ dir, fetchImpl: down, wait: noWait }), /503/);
  assert.strictEqual(offLocal.info(dir).count, 1500);
  assert.ok(!fs.existsSync(offLocal.filePath(dir) + '.tmp'));
});

test('no copy yet means no answer (the live API is used)', () => {
  const dir = tmp();
  assert.strictEqual(offLocal.lookup(['9400000000001'], dir), null);
  assert.strictEqual(offLocal.isStale(dir), true);
});

test('more NZ products than the 10k search window: sliced by time, all of them kept', async () => {
  const dir = tmp();
  const calls = [];
  const r = await offLocal.refresh({ dir, fetchImpl: fakeOff(25000, calls), wait: noWait });
  assert.deepStrictEqual([r.count, r.complete], [25000, true]);
  assert.ok(offLocal.lookup(['9400000000000'], dir));
  assert.ok(offLocal.lookup(['9400000024999'], dir));
  assert.ok(calls.length < 60, `${calls.length} calls`);
});

test('a slice failing part way keeps what came back, marked partial and retried after a day', async () => {
  const dir = tmp();
  const pages = fakeOff(12000);
  let n = 0;
  const flaky = async url => (++n > 20 ? { ok: false, status: 503 } : pages(url));
  const r = await offLocal.refresh({ dir, fetchImpl: flaky, wait: noWait });
  assert.strictEqual(r.complete, false);
  assert.ok(r.count >= 1000, String(r.count));
  assert.match(r.failed, /HTTP 503/);
  const now = Date.now();
  assert.strictEqual(offLocal.isStale(dir, now + 3600e3), false);
  assert.strictEqual(offLocal.isStale(dir, now + 25 * 3600e3), true);         // partial: a day
  await offLocal.refresh({ dir, fetchImpl: fakeOff(1500), wait: noWait });   // a full copy
  assert.strictEqual(offLocal.isStale(dir, now + 25 * 3600e3), false);        // full: a week
});

test('brand tags from the new search read as plain names', () => {
  assert.strictEqual(offLocal.brandText(['xx:isey', 'xx:pams-finest']), 'Isey, Pams Finest');
  assert.strictEqual(offLocal.brandText('Anchor'), 'Anchor');
  assert.strictEqual(offLocal.brandText([]), null);
  assert.strictEqual(offLocal.brandText(["xx:whittaker's"]), "Whittaker's");
  assert.strictEqual(offLocal.compact({ ...product(1), brands: ['xx:isey'] }).brands, 'Isey');
});
