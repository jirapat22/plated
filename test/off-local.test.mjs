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
});
// A fake OFF search API: `total` NZ products served 1000 a page
const fakeOff = (total, calls = []) => async url => {
  calls.push(url);
  const page = Number(new URL(url).searchParams.get('page'));
  const products = [];
  for (let i = (page - 1) * 1000; i < Math.min(page * 1000, total); i++) products.push(product(i));
  return { ok: true, json: async () => ({ count: total, products }) };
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
  const n = await offLocal.refresh({ dir, fetchImpl: fakeOff(2500, calls), wait: noWait });
  assert.strictEqual(n, 2500);
  assert.strictEqual(calls.length, 3);
  assert.ok(calls.every(u => u.includes('countries_tags_en=new-zealand')));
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
