// I.O. — Pat's Discord assistant. Pat drops a meal photo or a nutrition label
// into the #plated channel, I.O. estimates it, and on ✅ it logs it here.
//
// I.O. is a bot, not a person with a passcode, so it gets its own gate: the
// IO_API_KEY header, which acts as exactly ONE profile (IO_PROFILE_ID) and
// fails closed when either is unset. It reuses the real meals/foods routers so
// a quick log from Discord goes through the same validation, idempotency and
// bookkeeping as one typed in the app — but only through the handful of routes
// allowlisted below. Everything else (settings, export, most deletes, weight edits,
// other profiles) answers 404, so a leaked key can add meals and read Pat's own
// food/weight history (for the coach), nothing more.
const express = require('express');
const { sendError } = require('../utils/sendError');
const { getDb } = require('../db');
const { sameKey } = require('./orbit');
const mealsRoutes = require('./meals');
const foodsRoutes = require('./foods');
const weightRoutes = require('./weight');
const measurementsRoutes = require('./measurements');
const { allSettings } = require('../utils/profileSettings');
const { trendWeight } = require('../utils/macros');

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
const TARGET_KEYS = ['calorie_goal', 'protein_goal', 'protein_min', 'week_budget', 'phase', 'target_weight_kg'];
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

router.use('/meals', allow('POST /log', 'GET /day/', 'GET /summary', 'DELETE /entries/'), ioLoggedEntry,
  mealsRoutes);                                                      // log a meal (and undo it), read days back
router.use('/foods', allow('POST /'), foodsRoutes);                    // save a food read off a label
// Read-only, for I.O.'s training coach (daily totals above, plus weight and tape measurements)
router.use('/weight', allow('GET /'), weightRoutes);
router.use('/measurements', allow('GET /'), measurementsRoutes);

module.exports = router;
