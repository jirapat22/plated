// Orbit's "Get fit" ring (04/12/2026) reads weight_goal from /api/orbit.
// It must only ever report what the profile really stored: no target = null.
import { test, before } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plated-wgoal-'));
const { initDb, getDb } = require_('../src/db.js');

let db, weightGoalFor, pid;
before(() => {
  initDb();
  db = getDb();
  weightGoalFor = require_('../src/routes/orbit.js').weightGoalFor;
  pid = Number(db.prepare("INSERT INTO profiles (name, pass_hash, pass_salt) VALUES ('WGOAL', 'x', 'x')").run().lastInsertRowid);
});

const setTarget = (v) => db.prepare(
  `INSERT INTO profile_settings (profile_id, key, value) VALUES ($pid, 'target_weight_kg', $v)
   ON CONFLICT(profile_id, key) DO UPDATE SET value = excluded.value`
).run({ pid, v });
const weigh = (date, kg) => db.prepare(
  'INSERT INTO weight_log (profile_id, date, weight_kg) VALUES ($pid, $date, $kg)'
).run({ pid, date, kg });

test('no target stored -> null (Orbit draws no ring)', () => {
  assert.strictEqual(weightGoalFor(db, pid), null);
});

test('a junk or zero target is treated as no target', () => {
  setTarget('');
  assert.strictEqual(weightGoalFor(db, pid), null);
  setTarget('0');
  assert.strictEqual(weightGoalFor(db, pid), null);
});

test('target but no weigh-ins -> target only, no start', () => {
  setTarget('68');
  assert.deepStrictEqual(weightGoalFor(db, pid), { target_kg: 68, start_kg: null, start_date: null });
});

test('the start is the FIRST weigh-in on record, not the latest', () => {
  weigh('2026-05-01', 75.04);
  weigh('2026-04-23', 76.6);
  weigh('2026-12-04', 71.3);
  assert.deepStrictEqual(weightGoalFor(db, pid), { target_kg: 68, start_kg: 76.6, start_date: '2026-04-23' });
});
