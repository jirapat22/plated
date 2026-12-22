// I.O. — Pat's Discord assistant. Pat drops a meal photo or a nutrition label
// into the #plated channel, I.O. estimates it, and on ✅ it logs it here.
//
// I.O. is a bot, not a person with a passcode, so it gets its own gate: the
// IO_API_KEY header, which acts as exactly ONE profile (IO_PROFILE_ID) and
// fails closed when either is unset. It reuses the real meals/foods routers so
// a quick log from Discord goes through the same validation, idempotency and
// bookkeeping as one typed in the app — but only through the handful of routes
// allowlisted below. Everything else (settings, export, most deletes, weight edits,
// other profiles) answers 404, so a leaked key can add meals and weigh-ins and read Pat's
// own food/weight history (for the coach), nothing more.
const express = require('express');
const { sendError } = require('../utils/sendError');
const { getDb } = require('../db');
const { sameKey } = require('./orbit');
const mealsRoutes = require('./meals');
const foodsRoutes = require('./foods');
const weightRoutes = require('./weight');
const measurementsRoutes = require('./measurements');
const { allSettings } = require('../utils/profileSettings');
const { trendWeight, recalcMacroGoals } = require('../utils/macros');
const { snapshotGoals } = require('../utils/goals');
const { todayLocal, tzFor } = require('../utils/tz');
const { phaseCalories } = require('./ironlog');

function requireIoKey(req, res, next) {
  const required = process.env.IO_API_KEY?.trim();
  const pid = parseInt(process.env.IO_PROFILE_ID);
  if (!required || !(pid > 0)) {
    return res.status(503).json({ error: 'I.O. access is not configured (IO_API_KEY / IO_PROFILE_ID unset)' });
  }
  if (!sameKey(req.headers['x-io-key'], required)) {
    return res.status(401).json({ error: 'invalid or missing I.O. key' });
  }
  req.profileId = pid;
  next();
}

// Only these "METHOD /path" pairs get through to the real router; a longer
// path ending in "/" is a prefix (GET /day/2026-10-29). A bare "/" is exact:
// as a prefix it would match everything under the mount, which is how the
// first version of this let GET /weight/day/... through on a "GET /" rule.
function allow(...rules) {
  return (req, res, next) => {
    const hit = rules.some(r => {
      const [method, p] = r.split(' ');
      const prefix = p.length > 1 && p.endsWith('/');
      return req.method === method && (prefix ? req.path.startsWith(p) : req.path === p);
    });
    if (!hit) return res.status(404).json({ error: 'Not available to I.O.' });
    // ?profile= lets a person view a connected profile's day. I.O. only ever
    // sees its own profile, so the parameter is refused rather than ignored.
    if (req.query.profile !== undefined) return res.status(400).json({ error: 'profile is not allowed here' });
    next();
  };
}

const router = express.Router();
router.use(requireIoKey);
// Undo, for the ↩️ button under a logged meal in Discord (Pat, 05/11). Only an entry I.O. logged
// ITSELF in the last 2 days: its id is in the answer Plated stored for one of I.O.'s own log calls
// (client_id "io-..."). Anything Pat logged in the app, or anything older, stays out of reach.
function ioLoggedEntry(req, res, next) {
  if (req.method !== 'DELETE' || !req.path.startsWith('/entries/')) return next();
  const id = parseInt(req.path.slice('/entries/'.length));
  const mine = id > 0 && getDb().prepare(`SELECT 1 FROM idempotency
    WHERE profile_id = $p AND client_id LIKE 'meal-log:io-%' AND created_at >= datetime('now', '-2 days')
      AND json_extract(response, '$.entry.id') = $id`).get({ p: req.profileId, id });
  if (!mine) return res.status(404).json({ error: 'I.O. can only undo what it logged itself (last 2 days)' });
  // Each I.O. log starts its own meal, so undoing the entry also removes that meal once it's empty.
  // Without this every ↩️ left an empty "Meal N" behind (33 of them on 14/11, from I.O.'s scenario tests).
  const row = getDb().prepare('SELECT meal_session_id, food_id FROM meal_entries WHERE id = $id').get({ id });
  const sid = row?.meal_session_id;
  if (sid) res.on('finish', () => {
    if (res.statusCode !== 200) return;
    getDb().prepare(`DELETE FROM meal_sessions WHERE id = $s AND profile_id = $p
      AND NOT EXISTS (SELECT 1 FROM meal_entries WHERE meal_session_id = $s)`).run({ s: sid, p: req.profileId });
    // A quick log's typed text is stored as its own 'quick' food. Once its only entry is undone nothing
    // points at it any more, so it goes too (15/11: 24 of them were left behind by I.O.'s scenario tests).
    if (row.food_id) {
      getDb().prepare('DELETE FROM profile_food_stats WHERE food_id = $f AND NOT EXISTS (SELECT 1 FROM meal_entries WHERE food_id = $f)').run({ f: row.food_id });
      getDb().prepare(`DELETE FROM foods WHERE id = $f AND source = 'quick' AND created_by_profile = $p
        AND NOT EXISTS (SELECT 1 FROM meal_entries WHERE food_id = $f)
        AND NOT EXISTS (SELECT 1 FROM leftovers WHERE food_id = $f)
        AND NOT EXISTS (SELECT 1 FROM batches WHERE food_id = $f)
        AND NOT EXISTS (SELECT 1 FROM preset_items WHERE food_id = $f)`).run({ f: row.food_id, p: req.profileId });
    }
  });
  next();
}

// Read-only goal numbers for I.O.'s Sunday weekly review (19/11/2026): the calorie goal, protein minimum
// and aim, weekly budget switch, phase, target weight and today's trend weight. Just these keys, so the
// rest of Settings (passcodes, connections, export) stays closed to the key.
// cut_deficit / bulk_surplus (12/12): the planned pace, for I.O.'s weekly calorie nudge (goal-nudge below).
const TARGET_KEYS = ['calorie_goal', 'protein_goal', 'protein_min', 'week_budget', 'phase', 'target_weight_kg',
  'cut_deficit', 'bulk_surplus'];
router.get('/targets', (req, res) => {
  try {
    const db = getDb();
    const all = allSettings(db, req.profileId);
    const out = Object.fromEntries(TARGET_KEYS.map(k => [k, all[k] ?? null]));
    const bw = trendWeight(db, req.profileId);
    out.trend_weight_kg = bw != null ? Math.round(bw * 10) / 10 : null;
    res.json(out);
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/io/goal-nudge {kcal} (12/12/2026, North Star "weekly calorie auto-adjust"): I.O. suggests a small
// change from Pat's weight TREND once a week and he taps Apply. The calorie goal is DERIVED here (tdee - cut
// deficit / + bulk surplus, see ironlog.js "Who owns what"), and every IronLog sync recomputes it, so writing
// calorie_goal straight would be undone. This moves the part Plated owns (deficit or surplus) instead.
// Tight on purpose: whole kcal, at most +-100, a cut or bulk with a TDEE, deficit/surplus kept 0-1000, and
// at most once every 6 days (a stolen key can only nudge, never wreck the plan).
const NUDGE_MAX = 100;
const NUDGE_EVERY_DAYS = 6;
router.post('/goal-nudge', express.json(), (req, res) => {
  try {
    const kcal = req.body?.kcal;
    if (!Number.isInteger(kcal) || kcal === 0 || Math.abs(kcal) > NUDGE_MAX) {
      return res.status(400).json({ error: `kcal must be a whole number from -${NUDGE_MAX} to ${NUDGE_MAX}, not 0` });
    }
    const db = getDb();
    const pid = req.profileId;
    const s = allSettings(db, pid);
    const phase = s.phase;
    const tdee = parseFloat(s.tdee) || null;
    if (!['cut', 'bulk'].includes(phase) || !tdee) {
      return res.status(409).json({ error: 'needs a cut or bulk phase with a TDEE set in Plated' });
    }
    const today = todayLocal(tzFor(db, pid));
    const last = s.io_goal_nudge_at;
    if (last && (new Date(today) - new Date(last)) / 86400000 < NUDGE_EVERY_DAYS) {
      return res.status(429).json({ error: `already nudged on ${last}`, last });
    }
    const key = phase === 'cut' ? 'cut_deficit' : 'bulk_surplus';
    const before = parseFloat(s[key]) || (phase === 'cut' ? 500 : 300);
    // More food = a smaller deficit or a bigger surplus
    const after = phase === 'cut' ? before - kcal : before + kcal;
    // At least 1: everywhere else reads a 0 deficit/surplus as "not set" (`|| 500` / `|| 300`), so a saved 0 came
    // back as 500 at the next IronLog sync and quietly cut ~500 kcal off the goal (bug hunt 22/12/2026).
    if (after < 1 || after > 1000) return res.status(409).json({ error: `${key} would be ${after}, outside 1-1000` });
    const set = db.prepare('INSERT OR REPLACE INTO profile_settings (profile_id, key, value) VALUES ($pid, $key, $value)');
    const oldGoal = parseFloat(s.calorie_goal) || null;
    const goal = phaseCalories(tdee, phase, phase === 'cut' ? after : 500, phase === 'bulk' ? after : 300);
    set.run({ pid, key, value: String(after) });
    set.run({ pid, key: 'calorie_goal', value: String(goal) });
    set.run({ pid, key: 'io_goal_nudge_at', value: today });
    recalcMacroGoals(db, pid);
    snapshotGoals(db, pid, today);
    res.json({ phase, [key]: after, calorie_goal: goal, previous_calorie_goal: oldGoal });
  } catch (err) {
    sendError(res, err);
  }
});

router.use('/meals', allow('POST /log', 'GET /day/', 'GET /summary', 'DELETE /entries/'), ioLoggedEntry,
  mealsRoutes);                                                      // log a meal (and undo it), read days back
router.use('/foods', allow('POST /'), foodsRoutes);                    // save a food read off a label
// Weight: read for the coach, plus (approved 11b, Pat 13/12/2026) "weight 72.4" typed in Discord logs a weigh-in
// through the app's own POST (same validation, idempotency, IronLog push), GET /day/ tells I.O. whether today is
// logged yet, and DELETE is only for a weigh-in I.O. itself logged in the last 2 days (its ↩️ Undo).
function ioLoggedWeight(req, res, next) {
  // Only DELETE /<id>, and only for an id that one of I.O.'s own weigh-ins answered with
  const m = /^\/(\d+)$/.exec(req.path);
  const id = m ? parseInt(m[1]) : 0;
  const mine = id > 0 && req.query.profile === undefined && getDb().prepare(`SELECT 1 FROM idempotency
    WHERE profile_id = $p AND client_id LIKE 'weight:io-%' AND created_at >= datetime('now', '-2 days')
      AND json_extract(response, '$.id') = $id`).get({ p: req.profileId, id });
  if (!mine) return res.status(404).json({ error: 'I.O. can only undo a weigh-in it logged itself (last 2 days)' });
  next();
}
const weightGate = allow('GET /', 'GET /day/', 'POST /');
router.use('/weight', (req, res, next) => (req.method === 'DELETE' ? ioLoggedWeight : weightGate)(req, res, next),
  weightRoutes);
router.use('/measurements', allow('GET /'), measurementsRoutes);

module.exports = router;
