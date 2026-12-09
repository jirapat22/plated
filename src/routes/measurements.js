const express = require('express');
const { sendError } = require('../utils/sendError');
const { getDb } = require('../db');
const { todayLocal, tzFor, isRealDate } = require('../utils/tz');

const router = express.Router();

// Waist circumference at the navel. One row per profile per day — measuring
// twice in a day replaces rather than appends, same as a weigh-in should.
// Chest and arm (Q9, Pat asked 09/12/2026) are OPTIONAL extras on the same row.
// ponytail: waist_cm is NOT NULL from the waist-only days, and changing that
// means rebuilding the table (rewriting every row), so a brand-new day still
// needs a waist; chest/arm alone can be added to a day that already has one.
// Rebuild the table if "chest only" days ever matter.

// Plausible bands in cm. Like the waist's, wide enough for any real body and
// tight enough to catch inches typed into a cm box.
const BANDS = { waist_cm: [40, 200, 'Waist'], chest_cm: [50, 200, 'Chest'], arm_cm: [15, 80, 'Arm'] };

// Read one optional size from the body: undefined = not given, null = bad.
function size(body, key) {
  const raw = body?.[key];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = parseFloat(raw);
  const [lo, hi] = BANDS[key];
  return v >= lo && v <= hi ? Math.round(v * 10) / 10 : null;
}

// GET /api/measurements?limit=90 — newest first
router.get('/', (req, res) => {
  try {
    // Math.max(...,1): SQLite reads a negative LIMIT as "no limit" (same fix as weight.js).
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 180, 1), 5000);
    res.json(getDb().prepare(
      'SELECT date, waist_cm, chest_cm, arm_cm FROM measurements WHERE profile_id = $pid ORDER BY date DESC LIMIT $limit'
    ).all({ pid: req.profileId, limit }));
  } catch (err) { sendError(res, err); }
});

// POST /api/measurements { waist_cm?, chest_cm?, arm_cm?, date? }
// Any of the three; a size left out keeps what that day already had.
router.post('/', (req, res) => {
  try {
    const vals = {};
    for (const key of Object.keys(BANDS)) {
      const v = size(req.body, key);
      if (v === null) {
        const [lo, hi, name] = BANDS[key];
        return res.status(400).json({ error: `${name} must be between ${lo} and ${hi} cm` });
      }
      vals[key] = v;
    }
    if (Object.values(vals).every(v => v === undefined)) {
      return res.status(400).json({ error: 'Waist must be between 40 and 200 cm' });
    }
    // A date that was SENT but isn't real is an error, not "today": quietly filing
    // it on today would put the reading on the wrong day (weight.js does the same).
    const sent = req.body?.date;
    if (sent != null && sent !== '' && !isRealDate(sent)) {
      return res.status(400).json({ error: 'Not a real date, use YYYY-MM-DD' });
    }
    const db = getDb();
    const date = sent ? sent : todayLocal(tzFor(db, req.profileId));
    const had = db.prepare('SELECT waist_cm FROM measurements WHERE profile_id = $pid AND date = $d')
      .get({ pid: req.profileId, d: date });
    if (!had && vals.waist_cm === undefined) {
      return res.status(400).json({ error: 'Add your waist too for a new day (chest and arm are extras on top of it)' });
    }
    const p = { pid: req.profileId, d: date, w: vals.waist_cm ?? null, c: vals.chest_cm ?? null, a: vals.arm_cm ?? null };
    // An existing day is UPDATEd, not upserted: SQLite checks waist_cm's NOT NULL
    // on the INSERT half before it ever reaches ON CONFLICT, so "arm only" 500'd.
    if (had) {
      db.prepare(`UPDATE measurements SET waist_cm = COALESCE($w, waist_cm), chest_cm = COALESCE($c, chest_cm),
                    arm_cm = COALESCE($a, arm_cm), logged_at = datetime('now')
                  WHERE profile_id = $pid AND date = $d`).run(p);
    } else {
      db.prepare(`INSERT INTO measurements (profile_id, date, waist_cm, chest_cm, arm_cm)
                  VALUES ($pid, $d, $w, $c, $a)`).run(p);
    }
    res.status(201).json(db.prepare('SELECT date, waist_cm, chest_cm, arm_cm FROM measurements WHERE profile_id = $pid AND date = $d')
      .get({ pid: req.profileId, d: date }));
  } catch (err) { sendError(res, err); }
});

// DELETE /api/measurements/:date
router.delete('/:date', (req, res) => {
  try {
    const info = getDb().prepare('DELETE FROM measurements WHERE profile_id = $pid AND date = $d')
      .run({ pid: req.profileId, d: req.params.date });
    if (!info.changes) return res.status(404).json({ error: 'No measurement on that date' });
    res.json({ success: true });
  } catch (err) { sendError(res, err); }
});

module.exports = router;
