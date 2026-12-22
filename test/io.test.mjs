// /api/io — the gate I.O. (Pat's Discord assistant) logs meals through.
// Real server as a child process on a throwaway DATA_DIR (same harness as
// http.test.mjs), so the key check, the allowlist and the profile pinning are
// exercised exactly as production wires them.
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'test-io-key-0123456789';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plated-io-'));
let child, patToken, otherToken;

const call = (method, p, body, headers = {}) => fetch(BASE + p, {
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const io = (method, p, body) => call(method, p, body, { 'x-io-key': KEY });

before(async () => {
  child = spawn(process.execPath, ['--experimental-sqlite', 'server.js'], {
    // Profile 1 is the first one created below, the same way PAT is profile 1 in production.
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), NODE_ENV: 'test', IO_API_KEY: KEY, IO_PROFILE_ID: '1' },
    cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..'),
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30000;
  for (;;) {
    try { await fetch(BASE + '/'); break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not start');
    await new Promise(r => setTimeout(r, 200));
  }
  patToken = (await (await call('POST', '/api/auth/profiles', { name: 'IOPAT', passcode: '4419' })).json()).token;
  otherToken = (await (await call('POST', '/api/auth/profiles', { name: 'IOOTHER', passcode: '4420' })).json()).token;
  assert.ok(patToken && otherToken, 'could not create test profiles');
});

after(() => {
  child?.kill();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
const meal = { quick: { name: 'Pork & kimchi bowl (photo)', calories_per_100g: 750, protein_per_100g: 35 }, quantity_g: 100 };

test('no key, or a wrong key, gets nothing', async () => {
  assert.strictEqual((await call('POST', '/api/io/meals/log', meal)).status, 401);
  assert.strictEqual((await call('POST', '/api/io/meals/log', meal, { 'x-io-key': 'nope' })).status, 401);
  // A person's session token is not an I.O. key either.
  assert.strictEqual((await call('POST', '/api/io/meals/log', meal, { Authorization: `Bearer ${patToken}` })).status, 401);
});

test('a quick log lands on the pinned profile only', async () => {
  const r = await io('POST', '/api/io/meals/log', { ...meal, meal_name: 'Lunch' });
  assert.strictEqual(r.status, 201);
  const body = await r.json();
  assert.strictEqual(body.entry.calories, 750);

  const mine = await (await call('GET', `/api/meals/day/${today()}`, undefined, { Authorization: `Bearer ${patToken}` })).json();
  assert.strictEqual(mine.sessions.length, 1);
  assert.strictEqual(mine.sessions[0].name, 'Lunch');
  const theirs = await (await call('GET', `/api/meals/day/${today()}`, undefined, { Authorization: `Bearer ${otherToken}` })).json();
  assert.strictEqual(theirs.sessions.length, 0, 'I.O. wrote into someone else\'s day');
});

test('I.O. can read its own day back, but not someone else\'s', async () => {
  const r = await io('GET', `/api/io/meals/day/${today()}`);
  assert.strictEqual(r.status, 200);
  assert.ok((await r.json()).totals.calories >= 750);
  assert.strictEqual((await io('GET', `/api/io/meals/day/${today()}?profile=2`)).status, 400);
});

test('a label becomes a library food that can then be logged by weight', async () => {
  const f = await io('POST', '/api/io/foods', { name: 'Test granola', brand: 'Label', calories_per_100g: 418, protein_per_100g: 5.5, serving_size_g: 55 });
  assert.strictEqual(f.status, 201);
  const food = await f.json();
  const r = await io('POST', '/api/io/meals/log', { food_id: food.id, quantity_g: 55 });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await r.json()).entry.calories, 229.9);
});

test('I.O. can undo an entry it logged itself, and nothing else', async () => {
  const auth = { Authorization: `Bearer ${patToken}` };
  const logged = await (await io('POST', '/api/io/meals/log', { ...meal, client_id: 'io-food-undo-test-1' })).json();
  // Pat's own entry from the app: I.O. must not be able to touch it
  const app = await (await call('POST', '/api/meals/log', meal, auth)).json();
  assert.strictEqual((await io('DELETE', `/api/io/meals/entries/${app.entry.id}`)).status, 404);
  // An I.O. log without an "io-" client id doesn't count either
  const plain = await (await io('POST', '/api/io/meals/log', meal)).json();
  assert.strictEqual((await io('DELETE', `/api/io/meals/entries/${plain.entry.id}`)).status, 404);
  assert.strictEqual((await io('DELETE', `/api/io/meals/entries/${logged.entry.id}`)).status, 200);
  const day = await (await call('GET', `/api/meals/day/${today()}`, undefined, auth)).json();
  const ids = day.sessions.flatMap(s => s.entries.map(e => e.id));
  assert.ok(!ids.includes(logged.entry.id) && ids.includes(app.entry.id));
  // ...and the meal that log started goes too, instead of staying behind empty
  assert.ok(!day.sessions.some(s => s.id === logged.session_id));
  // ...and so does the quick food that held its typed text (15/11: 24 were left behind)
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'plated.db'), { readOnly: true });
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM foods WHERE id = ?').get(logged.entry.food_id).c, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM foods WHERE id = ?').get(app.entry.food_id).c, 1);
  db.close();
});

test('everything outside the allowlist is closed', async () => {
  for (const [m, p] of [
    ['DELETE', '/api/io/weight/1'],          // not one I.O. logged
    ['PATCH', '/api/io/weight/1'],
    ['DELETE', '/api/io/meals/sessions/1'],
    ['GET', '/api/io/foods/search?q=egg'],
    ['GET', '/api/io/settings'],
    ['POST', '/api/io/meals/sessions'],
  ]) {
    assert.strictEqual((await io(m, p)).status, 404, `${m} ${p} should be closed to I.O.`);
  }
});

test('I.O. logs a weigh-in ("weight 72.4", approved 11b), sees it on the day, and can undo only its own', async () => {
  assert.strictEqual(await (await io('GET', `/api/io/weight/day/${today()}`)).json(), null);
  assert.strictEqual((await io('POST', '/api/io/weight', { weight_kg: 'abc' })).status, 400);   // same checks as the app
  const r = await io('POST', '/api/io/weight', { weight_kg: 72.4, client_id: 'io-weight-test-1' });
  assert.strictEqual(r.status, 201);
  const w = await r.json();
  assert.strictEqual(w.weight_kg, 72.4);
  // A resend with the same client_id doesn't add a second weigh-in
  const again = await (await io('POST', '/api/io/weight', { weight_kg: 72.4, client_id: 'io-weight-test-1' })).json();
  assert.strictEqual(again.id, w.id);
  assert.strictEqual((await (await io('GET', `/api/io/weight/day/${today()}`)).json()).id, w.id);
  // A weigh-in Pat typed in the app can't be deleted through I.O.'s key
  const mineInApp = await (await call('POST', '/api/weight', { weight_kg: 71.9 }, { Authorization: `Bearer ${patToken}` })).json();
  assert.strictEqual((await io('DELETE', `/api/io/weight/${mineInApp.id}`)).status, 404);
  assert.strictEqual((await io('DELETE', `/api/io/weight/${w.id}?profile=2`)).status, 404);
  assert.strictEqual((await io('DELETE', `/api/io/weight/${w.id}`)).status, 200);
  assert.strictEqual((await io('DELETE', `/api/io/weight/${mineInApp.id}`)).status, 404);
  await call('DELETE', `/api/weight/${mineInApp.id}`, undefined, { Authorization: `Bearer ${patToken}` });
});

test('the coach can read daily totals, weight and measurements, for the pinned profile only', async () => {
  for (const p of ['/api/io/meals/summary?days=14', '/api/io/weight?limit=30', '/api/io/measurements']) {
    assert.strictEqual((await io('GET', p)).status, 200, p);
  }
  const days = await (await io('GET', '/api/io/meals/summary?days=14')).json();
  const kcal = (Array.isArray(days) ? days : days.days || []).reduce((t, d) => t + (d.calories || 0), 0);
  assert.ok(kcal >= 750, `the meal logged above should be in the totals (${JSON.stringify(days).slice(0, 200)})`);
  assert.strictEqual((await io('GET', '/api/io/meals/summary?profile=2')).status, 400);
});

test('I.O. can read the goal numbers for the weekly review, and nothing else from Settings', async () => {
  const r = await io('GET', '/api/io/targets');
  assert.strictEqual(r.status, 200);
  const body = await r.json();
  assert.deepStrictEqual(Object.keys(body).sort(),
    ['bulk_surplus', 'calorie_goal', 'cut_deficit', 'phase', 'protein_goal', 'protein_min', 'target_weight_kg',
     'trend_weight_kg', 'week_budget']);
  assert.strictEqual((await call('GET', '/api/io/targets')).status, 401);           // no key, no numbers
  assert.strictEqual((await io('GET', '/api/io/settings')).status, 404);            // the rest stays closed
});

test('goal nudge: a small change through the cut deficit, at most +-100, once every 6 days', async () => {
  const auth = { Authorization: `Bearer ${patToken}` };
  // No phase yet: refused (nothing Plated owns to move)
  assert.strictEqual((await io('POST', '/api/io/goal-nudge', { kcal: -50 })).status, 409);
  const set = await call('PATCH', '/api/settings', { tdee: '2300', phase: 'cut', cut_deficit: '400', calorie_goal: '1900' }, auth);
  assert.strictEqual(set.status, 200);
  for (const bad of [0, 150, -101, 12.5, '50', null]) {
    assert.strictEqual((await io('POST', '/api/io/goal-nudge', { kcal: bad })).status, 400, String(bad));
  }
  assert.strictEqual((await call('POST', '/api/io/goal-nudge', { kcal: -50 })).status, 401);   // no key
  // Bug hunt 22/12/2026: a nudge to a deficit of 0 was saved, but every reader treats 0 as "unset" (|| 500), so the
  // next IronLog sync dropped the goal by ~500 kcal. It's refused now, and nothing is written.
  await call('PATCH', '/api/settings', { cut_deficit: '100' }, auth);
  assert.strictEqual((await io('POST', '/api/io/goal-nudge', { kcal: 100 })).status, 409);
  assert.strictEqual(String((await (await call('GET', '/api/settings', undefined, auth)).json()).cut_deficit), '100');
  await call('PATCH', '/api/settings', { cut_deficit: '400' }, auth);
  const r = await io('POST', '/api/io/goal-nudge', { kcal: -100 });
  assert.strictEqual(r.status, 200);
  const body = await r.json();
  assert.strictEqual(body.cut_deficit, 500);                 // less food = a bigger deficit
  assert.strictEqual(body.calorie_goal, 1800);               // 2300 - 500, derived like a sync would
  assert.strictEqual(body.previous_calorie_goal, 1900);
  const s = await (await call('GET', '/api/settings', undefined, auth)).json();
  assert.strictEqual(String(s.calorie_goal), '1800');
  assert.strictEqual(String(s.cut_deficit), '500');
  // A second nudge the same week is refused
  assert.strictEqual((await io('POST', '/api/io/goal-nudge', { kcal: 50 })).status, 429);
});
