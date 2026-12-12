const express = require('express');
const { sendError } = require('../utils/sendError');
const { getDb } = require('../db');
const { todayLocal, localDayOf, tzFor, isRealDate, isValidTz } = require('../utils/tz');
// IronLog is a remote server whose JSON is written straight into weight_log and
// profile_settings. Both of those have had guards at the form since someone
// could type 700 kg — this path had none at all, so the same rules now apply to
// what the network says as to what a keyboard says.
const { badWeight, badSetting, isSafeExternalUrl } = require('../utils/validate');
const { recalcMacroGoals } = require('../utils/macros');
const { snapshotGoals } = require('../utils/goals');

// Extract all goals from IronLog profile data
function extractProfile(profileData) {
  if (!profileData) return {};
  return {
    // Canonical name first, legacy spellings after. IronLog ea4b95d made the
    // first of each pair the only thing IT sends — but the URL is per profile
    // and profile 2210 points at its OWN IronLog deployment, which that commit
    // did not touch and which may still send the older names. Dropping the
    // tails would work perfectly against the updated instance and silently
    // return null against the other, and a null bodyweight is not a cosmetic
    // failure: trendWeight stops moving, which in g/kg mode stops the macro
    // goals tracking, with nothing on screen to say why.
    //
    // So the tails stay until both deployments are known to be current, and
    // the order says which is expected. Cost: one `??` each.
    tdee:         profileData.tdee_kcal        ?? profileData.tdee             ?? profileData.maintenance_calories ?? profileData.total_daily_energy ?? null,
    bodyweight:   profileData.bodyweight_kg     ?? profileData.weight_kg        ?? profileData.bodyweight           ?? null,
    calorie_goal: profileData.calorie_goal      ?? profileData.calories_goal    ?? null,
    protein_goal: profileData.protein_g         ?? profileData.protein_goal     ?? null,
    carb_goal:    profileData.carbs_g           ?? profileData.carb_goal        ?? profileData.carbs_goal           ?? null,
    fat_goal:     profileData.fat_g             ?? profileData.fat_goal         ?? null,
    fiber_goal:   profileData.fiber_g           ?? profileData.fiber_goal       ?? null,
    phase:        profileData.goal              ?? profileData.phase            ?? null,
    // Whether IronLog's tdee_kcal ALREADY contains logged training. True at its
    // moderate/very/athlete activity levels, where the BMR multiplier assumes
    // regular sessions; false at sedentary/light, where a workout is genuinely
    // extra. Plated adds calories_burned on top of the goal, so getting this
    // wrong is a silent few-hundred-kcal overshoot on every training day.
    // ?? not ||, because false is the meaningful value here.
    tdee_includes_workouts: profileData.tdee_includes_workouts ?? null,
  };
}

// The stored answer to "may I add today's burn to the target?". Absent for a
// profile that has never synced, or an IronLog too old to send the field — in
// which case fall back to adding it, which is what Plated did before the field
// existed and is the safe direction for the sedentary/light users who are the
// only ones who had it right by accident.
function tdeeIncludesWorkouts(pid) {
  return profileSetting(pid, 'tdee_includes_workouts') === '1';
}

// Mirrors public/js/utils/phase.js's phaseCalorieGoal on the frontend — can't
// share a module across the fetch boundary without a build step, so keep the
// two in sync by hand if this formula ever changes.
function phaseCalories(tdee, phase, deficit, surplus) {
  // The frontend twin returns null here and this one didn't, so the two had
  // quietly stopped being the same function: with no TDEE, a cut came out as
  // Math.round(null - 500) = -500, a calorie goal of minus five hundred, where
  // the client showed nothing at all. Both call sites below happen to guard on
  // tdee already, so nothing reaches it that way today — this is closing the
  // trap before the third caller finds it, and restoring the parity the comment
  // above claims.
  if (!tdee) return null;
  if (phase === 'cut')  return Math.round(tdee - deficit);
  if (phase === 'bulk') return Math.round(tdee + surplus);
  return Math.round(tdee);
}

const router = express.Router();

// IronLog is configured per profile — the URL and key live in that profile's
// settings (profile 2210 has its own IronLog, separate from everyone else's).
function profileSetting(pid, key) {
  return getDb()
    .prepare('SELECT value FROM profile_settings WHERE profile_id = $pid AND key = $key')
    .get({ pid, key })?.value;
}

function getBaseUrl(pid) {
  const url = profileSetting(pid, 'ironlog_api_url')?.trim();
  if (!url) throw new Error('IronLog URL not configured');
  // Checked again HERE, not only where it was written. The PATCH handler has
  // refused internal addresses for a while, but a restored backup wrote the
  // setting directly (fixed now), and any URL stored before that guard existed
  // is still sitting in the database unvalidated. This is the line that decides
  // where the server actually sends a request, so it is the line that has to be
  // sure — /api/ironlog/raw echoes the response verbatim.
  if (!isSafeExternalUrl(url)) {
    throw new Error('IronLog URL must be a public http(s) address — re-enter it in Settings');
  }
  return url.replace(/\/$/, ''); // strip trailing slash
}

// Trim whitespace/newlines that sneak in when pasting the key.
function getApiKey(pid) {
  return profileSetting(pid, 'ironlog_api_key')?.trim() || null;
}

// 6 seconds and no retry was fine while IronLog was always on.
//
// Railway App Sleeping is being enabled across these projects, so IronLog now
// stops after ~10 minutes idle and its first request pays a container start —
// which can exceed 6s and, per Railway's docs, may come back as a 502 from the
// proxy instead of a timeout. Either way this threw, and a thrown getProfile
// makes /today answer `connected: false`: opening Plated after a quiet
// afternoon would say IronLog is disconnected when it is merely asleep, and
// nothing retried, so it stayed wrong until the user opened Today again.
//
// 15s, and one retry on a transport failure or a proxy 5xx — never on a 401 or
// a 4xx, which are answers, not wakes. Today fires four of these in parallel,
// so the first wakes the container and the retries land on a warm one.
const IRON_TIMEOUT_MS = 15000;
const IRON_RETRY_MS   = 1200;
const WAKE_STATUS = new Set([502, 503, 504]);

// Whether this outcome is worth one more try. `status` is null when fetch
// itself threw (timeout, connection refused) — both of which are what a
// container start looks like from here. A 401 or any other 4xx is an answer
// IronLog actually gave, so retrying it just asks the same question twice.
// Pure and exported so the once-only semantics are pinned: the URL guard
// (correctly) refuses loopback, so the retry cannot be exercised end to end
// without weakening it, and an off-by-one here is a retry loop.
const shouldRetryIron = (status, retried) =>
  !retried && (status == null || WAKE_STATUS.has(status));

async function ironFetch(pid, path, retried = false, body = null) {
  const url    = getBaseUrl(pid);
  const apiKey = getApiKey(pid);

  const headers = apiKey
    ? { 'X-API-Key': apiKey, 'Authorization': `Bearer ${apiKey}` }
    : {};
  if (body) headers['Content-Type'] = 'application/json';

  const again = async () => {
    await new Promise(r => setTimeout(r, IRON_RETRY_MS));
    return ironFetch(pid, path, true, body);
  };

  let resp;
  try {
    resp = await fetch(`${url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(IRON_TIMEOUT_MS),
    });
  } catch (err) {
    if (shouldRetryIron(null, retried)) return again();  // timed out or refused — likely waking
    throw err;
  }
  if (resp.status === 401) throw new Error('IronLog rejected the API key (401 Unauthorized) — check the key in Settings');
  if (shouldRetryIron(resp.status, retried)) return again();
  if (!resp.ok) throw new Error(`IronLog returned ${resp.status} for ${path}`);

  const json = await resp.json();
  if (json && json.success === false) throw new Error(json.error || `IronLog request failed for ${path}`);
  return json;
}

// Typed helpers for the IronLog Plated API
// Bring IronLog weigh-ins into weight_log, which is the copy every calculation
// in the app reads. Deduped by local calendar day, and a day you already have
// is never overwritten — a manual correction outranks the scale.
//
// Shared by /sync and /today so the two can't disagree about which day a
// weigh-in belongs to: localDayOf, not split('T')[0]. Weighing at 7am NZ
// timestamps at ~19:00 UTC the day BEFORE, which is how 74% of one profile's
// weigh-ins once landed a day early.
function importBodyweight(db, pid, bwList) {
  if (!Array.isArray(bwList) || !bwList.length) return 0;
  const tz     = tzFor(db, pid);
  const exists = db.prepare('SELECT weight_kg, source FROM weight_log WHERE profile_id = $pid AND date = $date');
  const insert = db.prepare(
    "INSERT INTO weight_log (date, weight_kg, profile_id, source) VALUES ($date, $kg, $pid, 'ironlog')"
  );
  // A corrected weigh-in has to reach us, and it never did.
  //
  // This route imports on EVERY /today call, and the rule was "a day you
  // already have is never overwritten". That protects a manual correction,
  // which is right — but it also froze the first value we happened to see for
  // a day, so fixing a mis-typed weight in IronLog changed nothing here. As of
  // IronLog 5432f8d its own POST dedupes per local day and newest wins, so
  // corrections now EXIST on their side; without this half they still would not
  // arrive.
  //
  // Only rows we wrote ourselves. source is 'ironlog' for these and 'manual'
  // for anything typed in Plated — including every pre-migration row, since
  // the ALTER defaulted to 'manual'. So a weight the user entered or edited
  // here still outranks the scale, exactly as before; the only thing that
  // changes is that our own stale copy stops winning against its own source.
  const update = db.prepare(
    "UPDATE weight_log SET weight_kg = $kg WHERE profile_id = $pid AND date = $date AND source = 'ironlog'"
  );
  let added = 0, corrected = 0;
  for (const w of bwList) {
    const date = localDayOf(w.date, tz);
    const kg   = w.bodyweight_kg ?? w.weight_kg ?? w.weight;   // canonical first — see extractProfile
    if (!date || kg == null) continue;
    // Everything POST /api/weight enforces, applied to the other end of the
    // wire. localDayOf passes a plain YYYY-MM-DD through untouched, so a
    // remote 2026-02-30 became a weigh-in on a day that does not exist; and the
    // raw value went into a REAL column, so a "70abc" landed as TEXT. That one
    // is the expensive one: it makes trendWeight return NaN, which fails the
    // `bw > 0` guard in recalcMacroGoals, so the g/kg macro goals silently stop
    // tracking bodyweight for good and nothing on screen says why.
    if (!isRealDate(date) || badWeight(kg)) continue;
    const row = exists.get({ pid, date });
    const val = parseFloat(kg);
    if (!row) { insert.run({ date, kg: val, pid }); added++; continue; }
    // 0.01 kg, not equality: these are floats off a scale and a REAL column,
    // and re-writing the same number on every /today would churn the row for
    // nothing.
    if (row.source === 'ironlog' && Math.abs(row.weight_kg - val) > 0.01) {
      update.run({ date, kg: val, pid });
      corrected++;
    }
  }
  // Both counts matter to the caller: either means trend weight moved, and in
  // g/kg mode the macro goals follow it.
  return added + corrected;
}

const getProfile         = (pid)             => ironFetch(pid, '/api/plated/profile');
const getBodyweight       = (pid, limit = 30) => ironFetch(pid, `/api/plated/bodyweight?limit=${limit}`);
// tz = client's getTimezoneOffset() (minutes behind UTC; NZ = -720). IronLog
// uses it to bucket workouts into the user's local calendar day.
const getWorkoutCalories  = (pid, date, tz = 0)      => ironFetch(pid, `/api/plated/workouts/calories${date ? `?date=${date}&tz=${tz}` : ''}`);
const getRecentWorkouts   = (pid, limit = 7, tz = 0) => ironFetch(pid, `/api/plated/workouts/recent?limit=${limit}&tz=${tz}`);
// One call for the whole Today screen: profile + calories + recent + bodyweight,
// composed on IronLog's side from the same builders its individual endpoints
// use, so the two cannot drift (IronLog 5432f8d). Four cold-start-prone
// requests become one, which matters now that it sleeps after ~10 idle minutes.
//
// Not assumed to exist. Profile 2210 points at its OWN IronLog, and any
// instance older than that commit has no /summary — so a failure here falls
// back to the four separate calls rather than taking the screen down.
// Send IronLog the four facts it needs and cannot get anywhere else.
//
// IronLog's own profile gates tdee/goal/macros behind
// `!!(weightKg && heightCm && age)`, and in the real database its height and
// age are empty strings — so it has been returning nulls, and its Progress tab
// has been showing "Set height, age to see your daily calorie targets". Plated
// already holds all of it for the TDEE estimator, so the alternative was the
// user typing their own height into two apps.
//
// birth_year, not age, deliberately: an age stored once is wrong for up to
// twelve months. IronLog derives it at read time.
//
// activity_level goes too, but the tdee_includes_workouts flag stays IronLog's
// to compute — we send the input, they own the conclusion, so there is one
// source of truth for the rule that decides whether a burn is eaten back.
async function pushProfile(pid) {
  const body = {};
  for (const key of ['height_cm', 'birth_year', 'sex', 'activity_level']) {
    const v = profileSetting(pid, key);
    if (v != null && String(v).trim() !== '') body[key] = String(v).trim();
  }
  if (!Object.keys(body).length) return { pushed: false, reason: 'nothing to send' };
  const out = await ironFetch(pid, '/api/plated/profile', false, body);
  return { pushed: true, profile: out?.data ?? out };
}

const getSummary = (pid, date, tz = 0) =>
  ironFetch(pid, `/api/plated/summary?date=${date}&tz=${tz}&limit=30`);

// How much of a day's burn IronLog measured, and how much it guessed.
//
// Sessions with no stored calorie figure are estimated at 4 kcal/min, which is
// crude: a 35-minute run reports 140 kcal against a real ~440. That is
// harmless at moderate+ activity, where the TDEE already prices in training
// and Plated adds nothing — and at sedentary/light it goes straight onto the
// plate, so a guess becomes a few hundred kcal of under-eating. Surfaced, not
// silently discounted: which way to lean is the user's call, not this route's.
function splitEstimated(calsData) {
  const sessions = calsData?.sessions;
  if (!Array.isArray(sessions)) return { estimated_kcal: null, estimated_count: null };
  let kcal = 0, count = 0;
  for (const sess of sessions) {
    if (sess?.calories_estimated !== true) continue;
    kcal += workoutCalories(sess);
    count++;
  }
  return { estimated_kcal: Math.round(kcal), estimated_count: count };
}

const workoutCalories = w =>
  Number(w?.calories_burned ?? w?.calories ?? w?.total_calories ?? w?.kcal ?? 0) || 0;   // canonical first

// Resolve a workout's calendar date in the USER's local timezone.
// Accepts a plain 'YYYY-MM-DD' (used as-is — already the user's logging day) or
// an ISO timestamp (shifted by the client's tz offset, in minutes behind UTC).
function workoutLocalDate(w, tzOffsetMin = 0) {
  const raw = w?.date ?? w?.performed_at ?? w?.completed_at ?? w?.created_at ?? w?.logged_at ?? w?.timestamp;
  if (!raw) return null;
  const s = String(raw);
  // The plain-date branch is now the expected one: IronLog ea4b95d made `date`
  // always the user's local calendar day and gave instants their own names
  // (logged_at, finished_at). The timestamp branch below stays for the second
  // deployment, which has not had that change — same reason the name chains
  // keep their tails.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return s.split('T')[0] || null;
  return new Date(t - tzOffsetMin * 60000).toISOString().split('T')[0];
}

// GET /api/ironlog/today — profile + calories burned for today
router.get('/today', async (req, res) => {
  const pid = req.profileId;
  let last_synced = null;
  try { last_synced = profileSetting(pid, 'ironlog_last_synced') || null; } catch { /* ignore */ }

  try {
    // Use the caller's local date when supplied — the server's UTC "today" can
    // be the user's yesterday and pull the wrong day's workout.
    const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '')
      ? req.query.date
      : todayLocal(tzFor(getDb(), pid));
    const tzOff = Number.isFinite(parseInt(req.query.tz)) ? parseInt(req.query.tz) : 0;

    // One request if IronLog is new enough, four if it is not.
    //
    // /summary returns the same four payloads, so everything below reads
    // identically either way. The fallback is not defensive habit: profile 2210
    // has its own IronLog instance, and any deployment predating 5432f8d has no
    // /summary at all — a 404 there must not take Today down.
    // Which IronLog contract this profile's instance speaks (IronLog 9bc47da).
    //
    // Recorded, NOT branched on. The obvious use would be gating the legacy
    // name fallbacks on >= 3 — but a `??` chain already resolves correctly
    // against both shapes, so a gate would mean writing the canonical read AND
    // the legacy read AND the comparison: strictly more code than the chain it
    // replaces, and a new way to be wrong, in exchange for deleting something
    // that costs one `??`. Not worth it while both shapes are live.
    //
    // What it IS worth: this is the only way to tell whether profile 2210's
    // separate deployment has been updated. Stored per profile, so "can the
    // tails go yet" becomes a question the database answers instead of a fleet
    // audit — and if burn_disagreement ever fires, the version says at once
    // whether it came from the old instance.
    let profileRes, calsRes, recentRes, bwRes, resolved = null, contractVersion = null;
    const wrap = v => ({ status: 'fulfilled', value: v });
    let sum = null;
    try { sum = await getSummary(pid, today, tzOff); } catch { /* older IronLog */ }
    const sd = sum?.data ?? sum;
    if (sd?.profile) {
      profileRes = wrap(sd.profile);
      calsRes    = wrap(sd.calories);
      recentRes  = wrap(sd.recent);
      bwRes      = wrap(sd.bodyweight);
      resolved   = sd.resolved ?? null;
      contractVersion = Number(sd.contract_version) || null;
    } else {
      [profileRes, calsRes, recentRes, bwRes] = await Promise.allSettled([
        getProfile(pid),
        getWorkoutCalories(pid, today, tzOff),
        getRecentWorkouts(pid, 30, tzOff),
        getBodyweight(pid, 30),
      ]);
    }

    if (profileRes.status !== 'fulfilled') {
      // calories_burned null, not 0. A failed request knows nothing about
      // today's training, and 0 is an answer: it draws a filled "rest day"
      // ring and takes the Eat Target ring off the screen, which is how a
      // Railway-side blip came to look like a day off. null says unknown, and
      // Today keeps showing the last figure it actually got.
      return res.json({
        connected: false, error: profileRes.reason?.message,
        profile: null, calories_burned: null, calorie_target: null, last_synced,
      });
    }

    const profileData = profileRes.value?.data ?? profileRes.value;

    const calsData     = calsRes.status === 'fulfilled' ? (calsRes.value?.data ?? calsRes.value) : null;
    const endpointBurned = Number(calsData?.calories_burned ?? calsData?.total ?? calsData?.calories ?? 0) || 0;

    let matchedBurned = 0, matchedCount = 0;
    if (recentRes.status === 'fulfilled') {
      const list = recentRes.value?.data ?? recentRes.value;
      if (Array.isArray(list)) {
        for (const w of list) {
          if (workoutLocalDate(w, tzOff) === today) { matchedBurned += workoutCalories(w); matchedCount++; }
        }
      }
    }

    // Which figure to believe.
    //
    // This used to always prefer the locally re-matched sum, because the
    // calories endpoint "can miss the day when IronLog dates workouts in UTC
    // but we ask for the user's local date". IronLog says that is fixed and
    // demonstrated it (two workouts either side of UTC midnight, both returned
    // for the NZ local day). I have not re-run that against their server, so
    // this trusts it where it can be CHECKED rather than on the say-so:
    // /summary echoes `resolved.date`, the day it actually bucketed to, and
    // when that matches the day we asked for, the endpoint's own total is the
    // authority.
    //
    // Otherwise the old re-derivation still stands. It costs nothing now —
    // `recent` arrives in the same payload — so keeping the safety net is free
    // and losing it would be a silent wrong burn on a training day.
    const dayConfirmed = resolved?.date === today;
    const burned = dayConfirmed ? endpointBurned
      : (matchedCount > 0 ? matchedBurned : endpointBurned);
    // Worth knowing if it ever disagrees by more than rounding.
    // Carries enough to act on without a second round trip: IronLog says by its
    // own test this can never fire, so if it does, it is a bug on their side
    // and they asked for the date, the tz and both numbers.
    const burnDisagreement = dayConfirmed && matchedCount > 0 && Math.abs(matchedBurned - endpointBurned) > 5
      ? {
          endpoint: endpointBurned,
          matched: Math.round(matchedBurned),
          date: today,
          resolved_date: resolved?.date ?? null,
          tz_offset_minutes: tzOff,
          contract_version: contractVersion,
        }
      : null;
    const est = splitEstimated(calsData);

    // Latest IronLog bodyweight — shown on Today when nothing is logged locally.
    let bodyweight = null;
    if (bwRes.status === 'fulfilled') {
      const bwList = bwRes.value?.data ?? bwRes.value;
      // Import, not just display. This route already had the weigh-ins in hand
      // and only rendered them, while the copy that Trends actually does maths
      // on (weight_log) was written solely by the manual Sync button in
      // Settings. So Today showed a weight from this morning while real
      // maintenance was computed from a scale reading four days old — the
      // number on screen and the number in the sum were different weights, with
      // nothing to suggest it.
      // A GET that writes, deliberately: this route already stamps
      // ironlog_last_synced below, and importing here is what finally makes
      // that label true.
      try {
        // `changed`, not `added`: importBodyweight returns inserts PLUS
        // corrections, and the gate has to fire for both. Named `added` here
        // until the IronLog session read this line, concluded a correction-only
        // sync skipped the recalc, and carried it to its user as a finding
        // about Plated. The code was right and the name was lying — a
        // correction with no insert returns 1 and recalculates, which
        // ironlog-ingest asserts directly.
        const changed = importBodyweight(getDb(), pid, bwList);
        // New weigh-ins move trend weight, and in g/kg mode the macro goals
        // follow it. Without this they'd lag until the next manual sync.
        if (changed) { recalcMacroGoals(getDb(), pid); snapshotGoals(getDb(), pid, today); }
      } catch { /* best-effort — never fail Today over the scale */ }
      if (Array.isArray(bwList) && bwList.length) {
        const norm = bwList
          .map(w => ({ date: workoutLocalDate(w, tzOff), kg: Number(w.bodyweight_kg ?? w.weight_kg ?? w.weight) || null }))
          .filter(w => w.date && w.kg != null)
          .sort((a, b) => a.date.localeCompare(b.date));
        const todays = norm.find(w => w.date === today);
        const latest = norm[norm.length - 1];
        const pick = todays || latest;
        if (pick) bodyweight = { date: pick.date, weight_kg: pick.kg, is_today: pick.date === today };
      }
    }

    const now = new Date().toISOString();
    try {
      getDb().prepare("INSERT OR REPLACE INTO profile_settings (profile_id,key,value) VALUES ($pid,'ironlog_last_synced',$v)")
        .run({ pid, v: now });
      // 0 for an instance that does not send one, which is how an old
      // deployment identifies itself — absence is the signal.
      getDb().prepare("INSERT OR REPLACE INTO profile_settings (profile_id,key,value) VALUES ($pid,'ironlog_contract_version',$v)")
        .run({ pid, v: String(contractVersion ?? 0) });
    } catch { /* non-fatal */ }

    const calorieGoal = parseFloat(profileSetting(pid, 'calorie_goal')) || null;

    // Taken from the profile THIS request already fetched, not the copy stored
    // at last sync — same data, one round trip newer, and it means a user who
    // changes their IronLog activity level sees the correct target on the next
    // app open rather than after they remember to hit Sync.
    const liveFlag = extractProfile(profileData).tdee_includes_workouts;
    const includesWorkouts = liveFlag != null ? !!liveFlag : tdeeIncludesWorkouts(pid);
    // The part of the burn you may actually eat back. Zero when the TDEE the
    // goal was derived from already assumed the training.
    const eatable = includesWorkouts ? 0 : burned;

    res.json({
      connected:       true,
      profile:         profileData,
      calories_burned: burned,
      // How much of that figure IronLog guessed from duration rather than
      // measured. Only actionable when the burn is eaten back at all, so the
      // client shows it beside the Eat Target and nowhere else.
      calories_estimated_kcal:  est.estimated_kcal,
      calories_estimated_count: est.estimated_count,
      burn_disagreement: burnDisagreement,
      contract_version: contractVersion,
      tdee_includes_workouts: includesWorkouts,
      calorie_target:  calorieGoal != null ? Math.round(calorieGoal + eatable) : null,
      bodyweight,
      last_synced:     now,
    });
  } catch (err) {
    // Same reasoning as the profile-fetch failure above: unknown is null.
    res.json({ connected: false, error: err.message, profile: null, calories_burned: null, calorie_target: null, last_synced });
  }
});

// GET /api/ironlog/bodyweight — weight history for Trends view
router.get('/bodyweight', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 30;
    const data    = await getBodyweight(req.profileId, limit);
    const entries = data?.data ?? data;
    res.json({ entries: Array.isArray(entries) ? entries : [] });
  } catch {
    res.json({ entries: [] });
  }
});

// GET /api/ironlog/raw — shows exactly what IronLog sends (for debugging).
// No longer reachable from Settings: a raw JSON dump is not something anyone
// in this household needs on a phone. Still here because it is the fastest way
// to see what the other side actually returned — hit it directly when a sync
// looks wrong.
router.get('/raw', async (req, res) => {
  try {
    const pid = req.profileId;
    const today = todayLocal(tzFor(getDb(), pid));
    const [profileRes, calsRes, bwRes, recentRes] = await Promise.allSettled([
      getProfile(pid),
      getWorkoutCalories(pid, today),
      getBodyweight(pid, 30),
      getRecentWorkouts(pid, 7),
    ]);
    res.json({
      profile:         profileRes.status === 'fulfilled' ? profileRes.value : { error: profileRes.reason?.message },
      calories:        calsRes.status    === 'fulfilled' ? calsRes.value    : { error: calsRes.reason?.message    },
      bodyweight:      bwRes.status      === 'fulfilled' ? bwRes.value      : { error: bwRes.reason?.message      },
      recent_workouts: recentRes.status  === 'fulfilled' ? recentRes.value  : { error: recentRes.reason?.message  },
    });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/ironlog/sync — pull all goals directly from IronLog profile
router.post('/sync', async (req, res) => {
  try {
    const db = getDb();
    const pid = req.profileId;

    // Push BEFORE pulling, so the profile we read back a line later is
    // computed with the height and birth year we just sent — otherwise the
    // first sync after this always returns the old nulls and the user has to
    // press Sync twice to see a TDEE appear.
    //
    // Best-effort: an IronLog too old to accept the write, or one that rejects
    // a value, must not stop the pull that already worked before this existed.
    let pushed = null;
    try { pushed = await pushProfile(pid); }
    catch (e) { pushed = { pushed: false, reason: e.message }; }

    const profileRaw  = await getProfile(pid);
    const profileData = profileRaw?.data ?? profileRaw;
    const p           = extractProfile(profileData);

    if (!p.tdee && !p.bodyweight && !p.calorie_goal) {
      return res.status(422).json({
        error: 'IronLog profile did not include recognisable fields.',
        profile_raw: profileData,
      });
    }

    // What IronLog sent that this app will not store. Reported rather than
    // dropped in silence — if the other end starts sending a 999,999 kcal TDEE
    // the user needs to know their sync is partially failing, not wonder why
    // one number never updates.
    const rejected = [];
    const setSetting = (key, value) => {
      if (value == null) return false;
      // The ranges PATCH /api/settings enforces. Without this, sync wrote a
      // tdee of 999999 (band 500-20000), a protein_goal of 99999 (0-2000) and a
      // bodyweight_kg of 700 (20-400) — every one of them refused from the
      // user's own settings form, arriving from the network instead.
      const bad = badSetting(key, value, isValidTz);
      if (bad) { rejected.push({ key, value, reason: bad }); return false; }
      db.prepare('INSERT OR REPLACE INTO profile_settings (profile_id, key, value) VALUES ($pid, $key, $value)')
        .run({ pid, key, value: String(value) });
      return true;
    };
    const getSetting = key => profileSetting(pid, key);

    const updates = {};

    if (p.tdee && setSetting('tdee', p.tdee)) updates.tdee = p.tdee;
    // Re-read every sync: it tracks the user's IronLog activity level, so it
    // changes the moment they edit that, and a stale copy silently restores the
    // double count.
    if (p.tdee_includes_workouts != null) {
      if (setSetting('tdee_includes_workouts', p.tdee_includes_workouts ? '1' : '0')) {
        updates.tdee_includes_workouts = !!p.tdee_includes_workouts;
      }
    }
    if (p.bodyweight && setSetting('bodyweight_kg', p.bodyweight)) updates.bodyweight_kg = p.bodyweight;
    if (p.protein_goal && setSetting('protein_goal', p.protein_goal)) updates.protein_goal = p.protein_goal;
    if (p.carb_goal && setSetting('carb_goal', p.carb_goal)) updates.carb_goal = p.carb_goal;
    if (p.fat_goal && setSetting('fat_goal', p.fat_goal)) updates.fat_goal = p.fat_goal;
    if (p.fiber_goal && setSetting('fiber_goal', p.fiber_goal)) updates.fiber_goal = p.fiber_goal;

    // ── Who owns what ───────────────────────────────────────────────────────
    // IronLog owns TDEE and bodyweight: it measures them. Plated owns phase and
    // deficit: you choose them here, in the Goal Phase UI, and POST /phase
    // already derives the calorie goal from tdee + your phase + your deficit
    // via phaseCalories(). The goal is DERIVED, never stored independently.
    //
    // This route used to ignore all of that and write IronLog's phase and
    // calorie_goal verbatim. Live example: IronLog reported goal "maintain" and
    // calorie_goal 2043 while this profile was cutting at 1743 with a 300
    // deficit. One tap on Sync would have flipped the phase to maintain and
    // raised the goal by 300 — a deliberate cut undone silently, visible only
    // as a goal_history row nobody was looking at. The scale would have shown
    // it weeks later.
    //
    // So: adopt IronLog's phase only when this profile has never set one, and
    // recompute the goal locally whenever we have a phase to compute it from.
    // IronLog's calorie_goal is used only as the fallback for a profile with no
    // phase of its own — a fresh connection with nothing local to preserve.
    const localPhase = getSetting('phase');
    const phase = ['cut', 'maintain', 'bulk'].includes(localPhase) ? localPhase
      : (['cut', 'maintain', 'bulk'].includes(p.phase) ? p.phase : null);
    if (phase && phase !== localPhase && setSetting('phase', phase)) updates.phase = phase;

    const tdeeNow = parseFloat(getSetting('tdee')) || null;
    if (phase && tdeeNow) {
      const deficit = parseFloat(getSetting('cut_deficit'))  || 500;
      const surplus = parseFloat(getSetting('bulk_surplus')) || 300;
      const goal = phaseCalories(tdeeNow, phase, deficit, surplus);
      if (setSetting('calorie_goal', goal)) {
        updates.calorie_goal = goal;
        // Say so, so the Settings panel can show why the number is not the one
        // IronLog sent — otherwise this reads as the sync quietly disagreeing.
        updates.calorie_goal_source = 'derived';
      }
      if (p.calorie_goal && Math.round(p.calorie_goal) !== goal) {
        updates.ironlog_calorie_goal = Math.round(p.calorie_goal);
      }
    } else if (p.calorie_goal && setSetting('calorie_goal', p.calorie_goal)) {
      updates.calorie_goal = p.calorie_goal;
      updates.calorie_goal_source = 'ironlog';
    }

    // Import bodyweight history from IronLog into the weight log (dedupe by date)
    let weightsImported = 0;
    try {
      const bwRaw = await getBodyweight(pid, 60);
      weightsImported = importBodyweight(db, pid, bwRaw?.data ?? bwRaw);
    } catch { /* bodyweight import is best-effort */ }
    if (weightsImported) updates.bodyweight_entries_imported = weightsImported;

    // Runs last, so it sees both the imported weigh-ins and any calorie goal
    // IronLog just pushed. In g/kg mode this overrides the macro goals IronLog
    // sent — the local multipliers are the source of truth for that profile.
    const macros = recalcMacroGoals(db, pid);
    if (macros) Object.assign(updates, { protein_goal: macros.protein, carb_goal: macros.carbs, fat_goal: macros.fat });
    // A sync can push a whole new calorie goal from IronLog. That is as real a
    // goal change as typing one, so it goes in the history the same way.
    snapshotGoals(db, pid, todayLocal(tzFor(db, pid)));

    // profile_raw (IronLog's entire upstream payload) used to ride along here.
    // Nothing consumed it — /api/ironlog/raw already exists for inspection —
    // so it was upstream data echoed to the client for no reason.
    // `rejected` is normally empty. When it isn't, IronLog sent something this
    // app will not store, and saying so beats a sync that reports success while
    // one field never moves.
    // Report the push too. A silent best-effort write is the kind of thing that
    // quietly stops working, and Settings can say "sent your height" or show
    // why it could not.
    res.json({ synced: true, updates, ...(rejected.length ? { rejected } : {}), profile_push: pushed });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/ironlog/phase — change phase and recalculate calorie goal from stored TDEE
router.post('/phase', (req, res) => {
  try {
    const { phase } = req.body;
    if (!['cut', 'maintain', 'bulk'].includes(phase)) {
      return res.status(400).json({ error: 'phase must be cut, maintain, or bulk' });
    }

    const db = getDb();
    const pid = req.profileId;
    const getSetting = key => profileSetting(pid, key);
    const setSetting = (key, value) => {
      db.prepare('INSERT OR REPLACE INTO profile_settings (profile_id, key, value) VALUES ($pid, $key, $value)')
        .run({ pid, key, value: String(value) });
    };

    const tdee    = parseFloat(getSetting('tdee'))         || null;
    const deficit = parseFloat(getSetting('cut_deficit'))  || 500;
    const surplus = parseFloat(getSetting('bulk_surplus')) || 300;

    setSetting('phase', phase);

    let calorie_goal = null;
    if (tdee) {
      calorie_goal = phaseCalories(tdee, phase, deficit, surplus);
      setSetting('calorie_goal', calorie_goal);
    }
    // Carbs are the remainder of the calorie goal in g/kg mode, so a phase
    // change has to re-derive them.
    const macros = recalcMacroGoals(db, pid);
    snapshotGoals(db, pid, todayLocal(tzFor(db, pid)));   // a phase switch recomputes the calorie goal

    res.json({ phase, tdee, calorie_goal, ...(macros ? { macros } : {}) });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/ironlog/test — used by Settings page
router.get('/test', async (req, res) => {
  try {
    const data = await getProfile(req.profileId);
    res.json({ connected: true, data });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

module.exports = router;
// Exported for tests — see the comment on it.
module.exports.shouldRetryIron = shouldRetryIron;
// Exported for the ingestion tests: these two are where a remote server's JSON
// becomes a row in weight_log and a URL the server will actually fetch, which
// makes them the two functions worth pinning down.
module.exports.importBodyweight = importBodyweight;
module.exports.splitEstimated = splitEstimated;
module.exports.getBaseUrl = getBaseUrl;
module.exports.phaseCalories = phaseCalories;
