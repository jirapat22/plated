import { api }                            from '../api.js';
import { showToast, accentInk, getProfile, showConfirm } from '../app.js';
import { openFoodEntry, openQuickLog, renderMealCard, lazySession, undoAteLight } from './log.js';
import { renderMacroBar }                  from '../components/macroBar.js';
import { fmtE, unitLabel } from '../utils/energy.js';
import { localDate, addDaysIso }           from '../utils/date.js';
import { classifyDay, isFlagged, LOG_STRONG } from '../utils/logCheck.js';
import { assert } from '../utils/bugReport.js';
import { trendWeightNow } from '../utils/stats.js';
import { weekBudget } from '../utils/weekBudget.js';
import { nextMealHint } from '../utils/nextMeal.js';
import { weightPace } from '../utils/weightPace.js';
import { carryOver, rollNumber, pulse } from '../utils/motion.js';
import { classifyIronlog } from '../utils/ironlogState.js';
import { openOnboarding } from '../components/onboarding.js';

const CIRC = 2 * Math.PI * 60;
const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

// ── Line icons (match the bottom-nav's hand-drawn stroke style) ───────────
// valign: only needed where the icon sits inline next to text in a non-flex
// container (label spans, ring-center divs) — flex parents already center
// their children and ignore vertical-align, so omit it there.
function icon(path, size = 16, valign = null) {
  const style = valign != null ? `vertical-align:${valign}px;flex-shrink:0` : 'flex-shrink:0';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" style="${style}">${path}</svg>`;
}
const ICON_SCALE       = '<rect x="3" y="9" width="18" height="12" rx="3" stroke="currentColor" stroke-width="1.7"/><path d="M8 9a4 4 0 0 1 8 0" stroke="currentColor" stroke-width="1.7"/><path d="M12 12v3.2M12 12l2.6 1.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>';
const ICON_BOLT        = '<path d="M13 2 5 14h6l-1 8 9-12h-6l1-8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>';
const ICON_FLAME       = '<path d="M12 2.5c1.2 3.6-3.4 5-3.4 8.7a3.4 3.4 0 0 0 6.8 0c0-1-.5-1.8-.5-1.8s.3 1.6-.8 2c.9-2.6-1.7-3.4-2.1-8.9Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>';
const ICON_CHART       = '<path d="M4 19V9M9.5 19V5M15 19v-7M20 19V3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>';
const ICON_TREND_DOWN  = '<path d="M5 6l14 14M19 13v7h-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
const ICON_TREND_UP    = '<path d="M5 18 19 4M12 4h7v7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';

// Graduation ticks around the ring track — a bezel detail (à la a kitchen
// scale's dial), drawn just outside the stroke band so they read as markings
// rather than competing with the progress arc.
function ringTicks(count = 12) {
  let marks = '';
  for (let i = 0; i < count; i++) {
    const a = (i / count) * 2 * Math.PI;
    const x1 = 70 + 66 * Math.cos(a), y1 = 70 + 66 * Math.sin(a);
    const x2 = 70 + 70 * Math.cos(a), y2 = 70 + 70 * Math.sin(a);
    marks += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="var(--border)" stroke-width="1.5" stroke-linecap="round"/>`;
  }
  return marks;
}

// Build one calorie ring SVG. variant: '' (goal, accent) | 'workout' | 'target'.
// overflowPct (0-100): the exceeded portion, drawn on top in that ring's own
// hue, darker and more saturated (--*-over), so only the slice past the goal
// changes rather than the whole ring.
// ticks: draw the dial-bezel graduations — reserved for the primary ring so
// the two side rings stay clean at their smaller physical size.
// track: an extra class on the unfilled ring. 'earned' paints the workout
// ring's track amber, which is what turns it from "how much have you eaten"
// into "here is the allowance, and here is how much of it is gone".
function calRingSvg(pct, variant = '', small = false, overflowPct = 0, ticks = false, track = '') {
  const base = (Math.min(pct, 100) / 100) * CIRC;
  const over = (Math.min(Math.max(overflowPct, 0), 100) / 100) * CIRC;
  return `
    <svg class="calorie-ring${small ? ' ring-sm' : ''}" viewBox="0 0 140 140">
      ${ticks ? ringTicks() : ''}
      <circle class="ring-bg ${track}" cx="70" cy="70" r="60"/>
      <circle class="ring-fill ${variant}" cx="70" cy="70" r="60"
        style="stroke-dasharray:${base} ${CIRC}"/>
      ${over > 0 ? `<circle class="ring-fill ${variant} ring-over" cx="70" cy="70" r="60"
        style="stroke-dasharray:${over} ${CIRC}"/>` : ''}
    </svg>`;
}

function timeAgo(iso) {
  if (!iso) return null;
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Three answers, not two: the payload, null (no IronLog here) or undefined
// (could not ask). classifyIronlog explains why that distinction is the whole
// bug; a thrown request is the same "could not ask".
async function fetchIronLog(dateStr) {
  try {
    return classifyIronlog(
      await api.get(`/api/ironlog/today?date=${dateStr}&tz=${new Date().getTimezoneOffset()}`));
  } catch { return undefined; }
}

// The last answer IronLog gave, so Today can draw the Eat Target ring on its
// FIRST frame instead of adding it a round trip later.
//
// Every load() painted with ironlog = null and then repainted with the real
// thing once the fetch landed. That is deliberate — waiting for IronLog before
// the first paint costs a second serialised round trip — but it meant the ring
// disappeared and came back on every single load: opening the tab, logging a
// meal, saving a weight, changing a setting. And the card does not just lose a
// ring, it goes from three columns to two, so the whole screen below it jumps.
//
// Module scope rather than a closure inside renderToday, because Today remounts
// on every tab switch and that was one of the flickers. Keyed by profile and
// date so a shared phone never shows one person's burn on another's screen,
// even for a frame.
let ironlogMemo = { key: null, data: null };

// What the ring, macro bars and big number showed last paint, so the next paint
// can move FROM there (utils/motion.js explains why a rebuilt screen otherwise
// never animates). Module scope for the same reason as ironlogMemo: Today
// remounts on every tab switch. Keyed by profile and date, so a new day or a
// different person starts from zero rather than from someone else's ring.
let motionMemo = { key: null, dash: new Map(), width: new Map(), eaten: null };

// ── Main render ──────────────────────────────────────────────
export function renderToday(container) {
  container.classList.add('today-view');
  // Today is always today. Other days live in History — no day-switching here,
  // which also kills the accidental swipe-to-change-day. viewDate is re-read
  // from localDate() on every load so it rolls over correctly past midnight.
  let viewDate      = localDate();
  const memoKey = () => `${getProfile()?.id ?? '?'}|${viewDate}`;
  let ironlogExpanded = false;
  let loadGen = 0;             // increments on each load; stale responses discarded
  let onboardingShown = false; // first-run sheet fires at most once per mount

  // Says the screen is a saved copy and how old it is. Never a silent fallback:
  // a stale calorie total looks exactly like a live one, and acting on it —
  // eating to a number that stopped updating an hour ago — is the whole risk
  // of caching a food log at all.
  function showStaleBanner(at) {
    const existing = container.querySelector('#stale-banner');
    if (!at) { existing?.remove(); return; }
    const mins = Math.max(1, Math.round((Date.now() - at) / 60000));
    const ago = mins < 60 ? `${mins} min ago`
      : mins < 1440 ? `${Math.round(mins / 60)}h ago`
      : `${Math.round(mins / 1440)}d ago`;
    const html = `<div id="stale-banner" style="margin:0 16px 10px;padding:8px 12px;border-radius:10px;
      background:var(--surface-2);border:1px solid var(--border);font-size:12px;color:var(--text-muted)">
      Offline: showing what was saved ${ago}. New meals won't appear until you're back on.</div>`;
    if (existing) existing.outerHTML = html;
    else container.insertAdjacentHTML('afterbegin', html);
  }

  async function load() {
    viewDate = localDate();
    const myGen = ++loadGen;
    try {
      // getCached, not get: with no signal these fall back to the last copy
      // this device saw instead of replacing the whole screen with an error
      // string. Today is the screen you open in a lift, a basement, or a
      // restaurant with one bar — "you ate 1,450 so far" from twenty minutes
      // ago is worth far more there than "can't load this right now".
      const [day, sett, todayW, histW, summ] = await Promise.all([
        api.getCached(`/api/meals/day/${viewDate}`),
        api.getCached('/api/settings'),
        api.getCached(`/api/weight/day/${viewDate}`, null),
        // 40, not 10: the pace line needs 28 days of weigh-ins, and someone
        // weighing daily has 10 of those in under a fortnight.
        api.getCached('/api/weight?limit=40', []),
        // Just enough history to judge YESTERDAY. Today can never flag itself —
        // the day isn't finished — so the under-logging nudge that lives in
        // this file could never appear, and the only place it was reachable was
        // Trends. See the banner block in render().
        api.getCached('/api/meals/summary?days=7', []),
      ]);
      if (myGen !== loadGen) return;            // a newer load() superseded us
      const mealData = day.data, settings = sett.data;
      const todayWeight = todayW.data, weightHistory = histW.data;
      const recentDays = summ.data || [];
      // Oldest timestamp across whatever came from the cache — the screen is
      // only as fresh as its stalest part.
      const staleAt = (day.stale || sett.stale)
        ? ([day, sett, todayW, histW, summ].filter(r => r.stale && r.at).map(r => r.at).sort((a, b) => a - b)[0] || null)
        : null;
      // Paint your own data now. Awaiting IronLog here made it a SECOND
      // sequential round trip from the phone — the four calls above finish, then
      // Today sits on its skeleton for another full trip before showing meals it
      // already holds. IronLog itself measures 20-94ms from Railway, so this
      // isn't about a slow service: it's the extra serialised leg over mobile
      // data, bounded only by the route's 6s timeout when the other end stalls.
      const remembered = ironlogMemo.key === memoKey() ? ironlogMemo.data : null;
      render(mealData, settings, remembered, todayWeight, weightHistory, recentDays);
      showStaleBanner(staleAt);   // after render — it owns container.innerHTML

      // Nothing below this line can work without a connection: IronLog is a
      // live fetch and onboarding writes settings. Stop here on the stale path
      // rather than falling into a fetch that will only fail.
      if (staleAt) return;

      // First run. Fired after the first paint so the app is visibly there
      // behind the sheet rather than a wizard over a blank screen. Once only —
      // the flow writes onboarded='1' whether it's completed or skipped.
      //
      // This MUST stay above the IronLog await. It used to sit below, after the
      // `!ironlog` guard — and fetchIronLog returns null whenever IronLog isn't
      // configured, which is true of every brand-new profile by definition. So
      // the guard returned first and the first-run flow never ran for a single
      // one of the users it exists for.
      if (settings.onboarded === '0' && !onboardingShown) {
        onboardingShown = true;
        openOnboarding(() => load());
      }

      const ironlog = await fetchIronLog(viewDate);   // always today — fetch fresh
      if (myGen !== loadGen) return;                  // superseded
      if (ironlog === undefined) {
        // Couldn't reach IronLog. What's already drawn is the last answer it
        // gave, which beats a fabricated zero — but it is no longer live, and
        // the panel says so rather than letting an old burn pass for today's.
        if (remembered && !remembered._stale) {
          ironlogMemo = { key: memoKey(), data: { ...remembered, _stale: true } };
          render(mealData, settings, ironlogMemo.data, todayWeight, weightHistory, recentDays);
        }
        return;
      }
      ironlogMemo = { key: memoKey(), data: ironlog };
      if (!ironlog && !remembered) return;            // nothing to add, nothing to take away
      // ponytail: a second full render rather than patching just the IronLog
      // panel — one extra paint on the slow path. Make it surgical if it ever
      // interrupts a scroll.
      render(mealData, settings, ironlog, todayWeight, weightHistory, recentDays);
    } catch (err) {
      if (myGen !== loadGen) return;
      container.innerHTML = `<div class="empty-state"><div class="empty-text">${esc(err.message)}</div></div>`;
    }
  }

  function render(mealData, settings, ironlog, todayWeight, weightHistory = [], recentDays = []) {
    // The tab can be switched while the fetch above is still out, and switchView
    // empties #view-container — which DETACHES this wrapper without emptying it.
    // innerHTML and container.querySelectorAll still work on a detached node, so
    // the render looks fine right up until a document.getElementById() below
    // returns null and the view dies. foods.js and history.js already bail this
    // way; the lesson never made it to the other three.
    if (!container.isConnected) return;
    const today  = localDate();
    const isToday = viewDate === today;
    const ul     = unitLabel();
    const goals  = {
      cal:    parseFloat(settings.calorie_goal)  || 2000,
      protein:parseFloat(settings.protein_goal)  || 150,
      proteinMin: parseFloat(settings.protein_min) || 0,   // floor; 0 = none
      carbs:  parseFloat(settings.carb_goal)      || 250,
      fat:    parseFloat(settings.fat_goal)        || 65,
      fiber:  parseFloat(settings.fiber_goal)      || 30,
    };
    const t         = mealData.totals;
    // Which of those totals are floors rather than measurements (an entry in the
    // day recorded no macros). Absent on a cached payload taken before the field
    // existed, so treat missing as "everything known" — the old behaviour.
    const partial   = mealData.totals_partial || null;

    // ── "Did you fully log YESTERDAY?" ──
    //
    // This used to ask about the day on screen, and the day on screen is always
    // today — Today has no day switching. classifyDay never flags today on
    // purpose (the day isn't finished), so `isFlagged` here was a constant
    // false and this entire banner, both its buttons and its CSS, could not be
    // reached. The comment beside it even said "never true for today/future"
    // and it stayed anyway.
    //
    // The effect was that the app's answer to "she forgot to log dinner" lived
    // only on Trends — a tab you have to go looking for. The nudge belongs on
    // the screen she actually opens, and the day it can honestly be asked about
    // is the one that has finished: yesterday.
    const mealCount = (mealData.sessions || []).filter(s => (s.entries?.length || 0) > 0).length;
    const yesterday = addDaysIso(today, -1);
    const yRow = recentDays.find(r => r.date === yesterday) || null;
    // No row at all means nothing was logged yesterday, which classifyDay calls
    // 'empty' and deliberately does not treat as a problem — a day off is a day
    // off, and nagging about it is the reminder behaviour this app has refused
    // from the start.
    const yStatus = yRow
      ? classifyDay(yRow, yRow.goal ?? goals.cal, today)
      : null;
    const showLogCheck = isFlagged(yStatus);

    // Foods logged without calorie data add 0 kcal — they make the total look
    // low even though you logged them. Estimate the missing kcal from macros.
    const noCalNames = [];
    let missingKcalEst = 0;
    for (const sess of (mealData.sessions || [])) {
      for (const e of (sess.entries || [])) {
        const macros = (e.protein || 0) + (e.carbs || 0) + (e.fat || 0);
        if ((e.calories || 0) === 0 && macros > 0) {
          noCalNames.push(e.food_name);
          missingKcalEst += Math.round(4 * (e.protein || 0) + 4 * (e.carbs || 0) + 9 * (e.fat || 0));
        }
      }
    }
    const showNoCal = noCalNames.length > 0;

    // ── Calorie rings ────────────────────────────────────────
    // Middle = base goal; right = workout earned; left = goal + workout.
    // Eaten fills the base goal first, then spills into the workout ring.
    const burned      = ironlog?.calories_burned ?? 0;
    const baseGoal    = goals.cal;                  // phase calorie goal (e.g. 2207)
    // Whether the TDEE this goal came from already assumed the training. True
    // at IronLog's moderate/very/athlete activity levels, where the BMR
    // multiplier bakes sessions into the baseline — adding the burn on top
    // there counts it twice and quietly hands back a few hundred kcal on every
    // training day. False at sedentary/light, where a session really is extra.
    const inTdee      = ironlog?.tdee_includes_workouts === true;
    // The part of the burn you may eat back. Zero when it is already counted,
    // and never negative: IronLog passes a burn straight through as
    // `Number(...) || 0`, so a bad reading can arrive below zero, and a
    // negative `eatable` makes `combined` smaller than `baseGoal` — an Eat
    // Target BELOW the Daily Goal, sitting right beside it. That is precisely
    // the two-numbers-that-don't-subtract bug, wearing a minus sign, and it
    // matters more now that the ring is always on screen rather than only when
    // there was a burn. Clamping here keeps the ring and its hint on one
    // budget: at worst Eat Target equals Daily Goal, never less.
    const eatable     = inTdee ? 0 : Math.max(0, burned);
    // How much of the burn IronLog guessed from duration rather than measured
    // (4 kcal/min when a session carries no figure). Only said out loud when it
    // is actually being eaten back — at moderate+ the burn is already inside
    // the goal, so a caveat about its accuracy would be noise about a number
    // that changes nothing on the plate.
    const estKcal     = inTdee ? 0 : Math.max(0, ironlog?.calories_estimated_kcal ?? 0);
    const estCount    = ironlog?.calories_estimated_count ?? 0;
    // Whether this profile is an IronLog profile at all — read from settings,
    // not from whether a burn happens to have arrived. Settings are loaded
    // before the first paint and cached offline, so the answer is the same on
    // every frame; deriving it from the payload would make the rings appear a
    // round trip late, which is the flicker the memo above exists to stop.
    //
    // This one flag decides BOTH side rings, and that is the point: the card is
    // three rings for an IronLog profile and one for everyone else, and it does
    // not change shape again after that.
    //
    // The Workout ring used to draw unconditionally, so someone who has never
    // touched IronLog got a third ring reading "0 rest day" every day forever.
    // The IronLog panel further down has always hidden itself this way, and
    // Settings hides the Admin section on the same principle: derive it, don't
    // ask.
    //
    // The Eat Target ring went the other way. It was drawn only when there was
    // a burn to eat back (eatable > 0) — correct arithmetic, and a screen that
    // would not sit still: a rest day, a sync that had not landed, or an
    // activity level that already counts training each took a ring away and
    // shuffled the other two. On those days Eat Target and Daily Goal carry the
    // same number, and that is not a duplicate to hide but the answer to the
    // question the ring asks: today, your target IS your goal. A repeated
    // figure reads better than a card that rearranges itself.
    const usesIronlog = !!String(settings.ironlog_api_url || '').trim();
    // Configured, but nothing has come back yet — the very first paint, or
    // IronLog unreachable. The burn is UNKNOWN, and 0 is not a synonym for it:
    // 0 draws a rest day, which is a claim about the day rather than about the
    // connection. Same rule as the Eat Target ring one line up.
    const burnKnown   = !!ironlog;
    const combined    = baseGoal + eatable;         // eat target
    const hasWorkout  = burned > 0;
    const eaten       = t.calories;
    const net         = eaten - burned;

    // Sanity invariants — surface "impossible state" data bugs (NaN totals,
    // bad IronLog values) that wouldn't otherwise throw.
    assert(Number.isFinite(eaten) && eaten >= 0, "today's calorie total isn't a valid number", { eaten });
    assert(Number.isFinite(burned) && burned >= 0, 'IronLog burned is not a valid number', { burned });

    const midPct   = Math.min(eaten / baseGoal, 1) * 100;            // middle: eaten vs goal
    // The workout ring fills only when the burn is an allowance you can spend.
    // When it is already inside the TDEE there is nothing to eat into, so the
    // ring shows the amber "earned" track alone — the work still happened and
    // is worth seeing, it just is not extra food.
    const rightFill= Math.max(0, Math.min(eaten - baseGoal, eatable)); // overflow into workout
    const rightPct = eatable > 0 ? (rightFill / eatable) * 100 : 0;   // right: overflow vs allowance
    const leftPct  = Math.min(eaten / combined, 1) * 100;            // left: eaten vs combined
    // Exceeded slices — only this portion of the ring is drawn dark.
    const midOver  = baseGoal > 0 ? Math.max(0, (eaten - baseGoal) / baseGoal) * 100 : 0;
    const leftOver = combined > 0 ? Math.max(0, (eaten - combined) / combined) * 100 : 0;

    // Every ring answers "how much of THIS one is left" about its own
    // denominator, so the three numbers in a ring always subtract.
    //
    // There was one hint before, measured against `combined` (the plan plus
    // what you burned) and therefore drawn inside the Eat Target ring, because
    // putting it in the Daily Goal ring read "1,450 / 2,207" with "1,207 left"
    // underneath — two numbers on one ring that don't subtract. That was right
    // about the arithmetic and wrong about where people look: the big ring is
    // the one you read, and it was the only one with no answer on it.
    //
    // So both rings carry one now. On a training day the Daily Goal ring says
    // what is left of the PLAN and the Eat Target ring says what is left once
    // the workout is added — two different questions with two different, and
    // individually correct, answers. On a rest day `combined` collapses to
    // `baseGoal` and the Eat Target ring isn't drawn at all, so there is
    // exactly one hint and no way to read it as two.
    //
    // Traffic light: the colour says where you stand before you've read the
    // digits. Green with room, amber once you're into the last quarter of the
    // budget, orange past it. Proportional rather than a fixed kcal threshold —
    // 400 left is a comfortable evening on 2,600 and almost nothing on 1,041,
    // and the app now has profiles at both ends.
    // "nothing yet" stays muted: it's a placeholder, not a number to act on,
    // and a bold green one next to a big 0 reads as praise for having eaten
    // nothing.
    const hintFor = budget => {
      const remaining = budget - eaten;
      const frac = budget > 0 ? remaining / budget : 0;
      return {
        text: eaten === 0 ? 'nothing yet'
            : remaining > 50  ? `${fmtE(remaining)} left`
            : remaining < -50 ? `+${fmtE(-remaining)} over`
            : '✓ goal hit',
        color: eaten === 0     ? 'var(--text-muted)'
             : remaining < -50 ? 'var(--over)'      // past the budget
             : remaining < 50  ? 'var(--success)'   // landed on it
             : frac <= 0.25    ? 'var(--warning)'   // last quarter
             : 'var(--success)',                    // room to spare
      };
    };
    const goalHint   = hintFor(baseGoal);   // what is left of the plan
    const targetHint = hintFor(combined);   // …and of the plan plus the workout

    // ── Concerns: one glanceable row of "what needs attention" ──
    // Protein is a floor you're trying to reach, not a ceiling to stay under —
    // flagging "Protein +12g" as a warning meant the row lit up on the days you
    // ate best, which trains you to ignore it. So: short on protein late in the
    // day is worth saying; over is not. Carbs/fat over the split is already
    // covered by the calorie chip — three more chips restating it is noise.
    const lateInDay = new Date().getHours() >= 19;
    // With a protein minimum set, the warning is about the MINIMUM: 130 g on a
    // 120 min / 145 aim day is a good day, not a "15g short" one.
    const proteinFloor = goals.proteinMin > 0 && goals.proteinMin < goals.protein ? goals.proteinMin : goals.protein;
    const proteinShort = Math.round(proteinFloor - t.protein);
    const concerns = [];
    if (showNoCal)        concerns.push({ t: `${noCalNames.length} food${noCalNames.length === 1 ? '' : 's'} no calories`, kind: 'bad' });
    // Past the same ±50 band the ring uses for "goal hit". At any amount over,
    // 14 kcal past the goal showed "+14 kcal over" in this chip directly above
    // a ring saying "✓ goal hit": two verdicts on one number.
    if (eaten - combined > 50) concerns.push({ t: `+${fmtE(eaten - combined)} ${ul} over`, kind: 'warn' });
    if (lateInDay && eaten > 0 && proteinShort >= 10) {
      concerns.push({ t: proteinFloor < goals.protein ? `Protein ${proteinShort}g to min` : `Protein ${proteinShort}g short`, kind: 'warn' });
    }
    // Only when there IS something. A green "Nothing to flag" chip on every
    // normal day was a badge that said nothing, sitting between the title and
    // the ring; silence is the all-clear. showNoCal still rides along, since it
    // lives in the same block.
    const showConcernRow = concerns.length > 0 || showNoCal;

    // IronLog summary for the collapsed row.
    // This used to recompute its own target as tdee − deficit, which put a
    // second, different calorie number on the same screen as the ring whenever
    // an IronLog sync had written calorie_goal directly (it doesn't go through
    // the phase math). One target now: calorie_goal, same as the ring and
    // everything downstream. Settings flags a divergence and offers the fix.
    const diff       = net - baseGoal;
    const onTrack    = Math.abs(diff) <= 150;
    const phaseLabel = eaten === 0
      ? (settings.phase || 'maintain').toUpperCase()
      : onTrack ? 'On track ✓' : diff > 0 ? `+${fmtE(diff)} ${ul} over` : `${fmtE(-diff)} ${ul} under`;

    // Trend weight — 7-day smoothed average as of today (same movingAvg used
    // on the Trends weight chart), an optional alternate to the raw logged
    // value. weight_display in Settings ('trend' is the default, 'raw' opts out) picks which
    // one leads on the collapsed card; the other is still one tap away.
    // Dedupe to one value per date (same approach as Trends) before averaging,
    // so a same-day re-log doesn't double-count that day in the window.
    const weightByDate = {};
    for (const w of weightHistory) weightByDate[w.date] = w.weight_kg;
    const weightPairs = Object.keys(weightByDate).sort().map(d => [d, weightByDate[d]]);
    const trendWeight = weightPairs.length >= 2
      ? trendWeightNow(weightPairs, { today: localDate() }) : null;
    // Direction, not just a number: the same 28-day pace Trends judges the cut
    // by (utils/weightPace.js), so this row and Trends never disagree.
    const pace = weightPace(weightPairs, localDate(), settings.phase || 'maintain');
    const nextMeal = nextMealHint({
      hour: new Date().getHours(), eaten, budget: combined,
      proteinEaten: t.protein, proteinGoal: goals.protein,
      fmt: fmtE, unit: ul,
    });
    // Trend leads by default now; 'raw' only when explicitly chosen. A single
    // weigh-in swings ~2kg on water — this user went 77.2 → 75.25 in two days —
    // and the headline number is what gets reacted to. The trend is the one
    // worth reacting to, so it's the one shown big.
    const weightDisplay = settings.weight_display === 'raw' || trendWeight == null ? 'raw' : 'trend';
    const rawToday = todayWeight?.weight_kg
      ?? (isToday && ironlog?.bodyweight?.is_today ? ironlog.bodyweight.weight_kg : null);
    const weightBigHtml = weightDisplay === 'trend'
      ? `${trendWeight.toFixed(1)} <span style="font-size:11px;color:var(--text-muted);font-weight:500">kg · 7d trend</span>`
      : todayWeight
        ? `${todayWeight.weight_kg} <span style="font-size:11px;color:var(--text-muted);font-weight:400">kg · today ✓</span>`
        : (isToday && ironlog?.bodyweight)
          ? `${ironlog.bodyweight.weight_kg} <span style="font-size:11px;color:var(--accent);font-weight:400">kg ${icon(ICON_BOLT, 10, -1)} ${ironlog.bodyweight.is_today ? 'today' : ironlog.bodyweight.date}</span>`
          : '';
    const weightToggleHtml = trendWeight != null ? `
      <div style="display:flex;gap:4px;margin-top:10px">
        <button class="eunit-btn wt-display-btn${weightDisplay !== 'trend' ? ' active' : ''}" data-display="raw" style="height:26px;padding:0 10px;font-size:10px">Raw</button>
        <button class="eunit-btn wt-display-btn${weightDisplay === 'trend' ? ' active' : ''}" data-display="trend" style="height:26px;padding:0 10px;font-size:10px">Trend (${trendWeight.toFixed(1)} kg)</button>
      </div>` : '';

    container.innerHTML = `
      <!-- Header -->
      <div class="today-header" style="padding-bottom:4px">
        <div>
          <div class="today-date">Today</div>
          <div class="today-day">${new Date(viewDate + 'T00:00:00').toLocaleDateString('en-NZ', { weekday: 'long', month: 'long', day: 'numeric' })}</div>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          ${phaseBadge(settings.phase)}
          <!-- Computer only (CSS shows it at 900px and up, where the floating
               button is hidden). A wide screen has no thumb to reach for, and a
               button floating in the corner of a page that barely scrolls sat
               permanently on top of the last meal's Quick Log. -->
          <button class="header-log" id="header-log" type="button">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="M7 1v12M1 7h12" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
            </svg>
            Log food
          </button>
        </div>
      </div>

      <!-- Concerns: at-a-glance "what to be aware of" -->
      ${showConcernRow ? `
      <div style="padding:0 16px 6px">
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
          ${concerns.map(c => `<span class="concern-chip ${c.kind}">${c.kind === 'bad' ? '⚠ ' : ''}${esc(c.t)}</span>`).join('')}
        </div>
        ${showNoCal ? `<div style="font-size:11px;color:var(--text-faint);margin-top:6px">${noCalNames.slice(0, 3).map(esc).join(', ')}${noCalNames.length > 3 ? ` +${noCalNames.length - 3}` : ''}: add calories in Foods (~${fmtE(missingKcalEst)} ${ul} uncounted).</div>` : ''}
      </div>` : ''}

      <!-- "Did you forget to log?" check -->
      ${showLogCheck ? `
      <div style="padding:0 16px 10px">
        <div class="logcheck-banner">
          <div class="logcheck-text">
            <div class="logcheck-title">${yStatus === LOG_STRONG ? '⚠️ Yesterday looks under-logged' : '🤔 Did you log everything yesterday?'}</div>
            <div class="logcheck-sub">Only ${yRow.meal_count} meal${yRow.meal_count === 1 ? '' : 's'} · ${fmtE(yRow.calories)} ${ul}: that's low for your goal. Forgot something, or just a light day?</div>
            <div style="font-size:11px;color:var(--text-faint);margin-top:4px;line-height:1.45">Leaving it alone is safe: an under-logged day stays out of your averages.</div>
          </div>
          <div class="logcheck-actions">
            <button class="btn btn-secondary logcheck-add">Add a meal</button>
            <button class="btn btn-ghost logcheck-light">Ate light</button>
          </div>
        </div>
      </div>` : ''}

      <!-- Desktop grid (20/11/2026): two plain wrappers. On a phone they are
           ordinary blocks and change nothing; at 900px+ style.css lays them
           side by side, the day's numbers on the left and the meals on the
           right, like the approved desktop mock. -->
      <div class="today-grid">
      <div class="today-col">
      <!-- Calorie ring(s). Calm redesign (20/11/2026, Pat's approved mock):
           thinner bands, no bezel ticks, and the ring names moved out of the
           rings into one legend row underneath. The hero card is a size
           container (see .hero-card in style.css) so the three rings wrap onto
           two rows when the card is narrow: before this, three rings at 150%
           text ran 40px off both sides of a 390px phone. -->
      <div class="calm-block">
        <div class="card hero-card" id="goal-card">
          <div class="tri-rings">
            ${usesIronlog ? `
            <div class="ring-col ring-col-sm" aria-label="Eat target">
              <div class="ring-wrap-relative">
                ${calRingSvg(leftPct, 'target', true, leftOver)}
                <div class="ring-center">
                  <div class="num ring-kcal-sm">${fmtE(eaten)}</div>
                  <div class="ring-goal-sm">/ ${fmtE(combined)}</div>
                  <div class="ring-hint ring-hint-sm" style="--hint:${targetHint.color}">${targetHint.text}</div>
                </div>
              </div>
            </div>` : ''}
            <div class="ring-col ring-col-lg" aria-label="Daily goal">
              <div class="ring-wrap-relative">
                ${calRingSvg(midPct, '', false, midOver)}
                <div class="ring-center">
                  <div class="num ring-kcal">${fmtE(eaten)}${partial?.calories ? '+' : ''}</div>
                  <div class="ring-goal">of ${fmtE(baseGoal)} ${ul}</div>
                  <div class="ring-hint ring-hint-chip" style="--hint:${goalHint.color}">${goalHint.text}</div>
                </div>
              </div>
            </div>
            ${usesIronlog ? `
            <div class="ring-col ring-col-sm" aria-label="Workout">
              <div class="ring-wrap-relative">
                ${calRingSvg(rightPct, 'workout', true, 0, false, hasWorkout ? 'earned' : '')}
                <div class="ring-center">
                  <div class="num ring-kcal-sm">${burnKnown ? `${fmtE(burned)} ${icon(ICON_FLAME, 12, -2)}` : '–'}</div>
                  <div class="ring-goal-sm">${!burnKnown ? 'not synced' : !hasWorkout ? 'rest day' : inTdee ? 'already counted' : 'burned'}</div>
                </div>
              </div>
            </div>` : ''}
          </div>
          <!-- Legend: same order as the rings, each dot in its ring's colour. -->
          <div class="ring-legend">
            ${usesIronlog ? '<span><i style="background:var(--ring-target)"></i>Eat target</span>' : ''}
            <span><i style="background:var(--ring-goal)"></i>Daily goal</span>
            ${usesIronlog ? '<span><i style="background:var(--ring-workout)"></i>Workout</span>' : ''}
          </div>
          ${inTdee && hasWorkout ? `
          <div style="margin-top:10px;font-size:11px;line-height:1.45;color:var(--text-muted);text-align:center">
            Your ${fmtE(burned)} ${ul} workout is already inside your goal, so your eat target is unchanged.
          </div>` : ''}
        </div>
      </div>

      ${nextMeal ? `
      <!-- Next meal: the ring's "left" turned into a plan for the next plate.
           Only once something is logged (see utils/nextMeal.js). -->
      <div class="calm-block">
        <div class="card next-meal" aria-live="polite">
          <span class="next-meal-label">Next meal</span>
          <span class="next-meal-text">${esc(nextMeal)}</span>
        </div>
      </div>` : ''}

      <!-- Macros: their own card now, not squeezed under the rings. The
           protein minimum moves up into the header note so the protein row
           itself can stay on one line at 390px. -->
      <div class="calm-head">
        <h2>Macros</h2>
        ${goals.proteinMin > 0 && goals.proteinMin < goals.protein
          ? `<span class="calm-note">protein min ${Math.round(goals.proteinMin)} · aim ${Math.round(goals.protein)}</span>` : ''}
      </div>
      <div class="calm-block">
        <div class="card" id="macro-bar-root"></div>
      </div>
      ${/* Weekly budget (Settings → Weekly calorie budget). Only for your
           own today: a past day or a connected profile has no "rest of
           the week" to plan. Its own card since the redesign: it used to
           sit under the macro bars inside the ring card, which is most of
           what made that card feel crowded. */
        settings.week_budget === '1' && isToday ? (() => {
        const wb = weekBudget(today, baseGoal, recentDays, t.calories || 0);
        const pct = Math.min(100, Math.max(0, wb.used / wb.budget * 100));
        const over = wb.left < 0;
        const last = wb.daysLeft === 1;
        return `
      <div class="calm-head">
        <h2>This week</h2>
        <span class="calm-note">Mon–Sun · day ${8 - wb.daysLeft} of 7</span>
      </div>
      <div class="calm-block">
        <div class="card week-card">
          <div class="week-top">
            <span class="num week-amt">${fmtE(wb.used)}<span> / ${fmtE(wb.budget)} ${ul}</span></span>
          </div>
          <div class="mb-track"><div class="mb-fill" style="width:${pct}%;--mb:${over ? 'var(--warning)' : 'var(--accent)'}"></div></div>
          <div class="week-cap">${over
            ? `<span style="color:var(--warning);font-weight:600">${fmtE(-wb.left)} ${ul} over</span> this week's budget`
            : `<strong>${fmtE(wb.left)} ${ul} left</strong> ${last ? 'today (last day of the week)' : `over ${wb.daysLeft} days`}`}${
            !last && !over ? ` · today's fair share ~${fmtE(wb.todayShare)}` : ''}${
            wb.banked > 150 ? ` · ${fmtE(wb.banked)} banked so far 👍` : ''}</div>
        </div>
      </div>`;
      })() : ''}

      <!-- Bodyweight — collapses to a slim row whenever there's a value to show
           (manual weigh-in, IronLog, or a computed trend); the logger and the
           raw/trend toggle sit behind the chevron. Full logger only when
           there's nothing to show at all. -->
      <div class="calm-block">
        ${weightBigHtml ? `
        <details class="card nl-details">
          <summary class="calm-slim">
            <span class="calm-ic">${icon(ICON_SCALE, 16)}</span>
            <span class="calm-slim-t">Bodyweight${pace ? `
              <span class="weight-pace${pace.good ? ' good' : ''}">${esc(pace.text)}</span>` : ''}</span>
            <span class="num calm-slim-n">${weightBigHtml}</span>
            <span class="nl-chev" style="font-size:9px;color:var(--text-faint)">▾</span>
          </summary>
          ${weightDisplay === 'trend' && rawToday != null
            ? `<div style="font-size:11px;color:var(--text-muted);margin-top:8px">Today's reading ${rawToday} kg${
                Math.abs(rawToday - trendWeight) >= 0.6
                  ? ` · <span style="color:var(--text-faint)">${(rawToday - trendWeight > 0 ? '+' : '')}${(rawToday - trendWeight).toFixed(1)} vs trend, mostly water</span>`
                  : ''}</div>`
            : ''}
          ${weightToggleHtml}
          <div style="display:flex;gap:6px;align-items:center;justify-content:flex-end;margin-top:12px">
            ${!todayWeight ? `<span style="font-size:11px;color:var(--warning);margin-right:auto;font-weight:600">Not weighed today: log it here</span>` : ''}
            <input id="wt-inline" type="text" inputmode="decimal" placeholder="kg"
              style="width:74px;height:40px;text-align:center;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;background:var(--surface-2);border:1.5px solid ${todayWeight ? 'var(--border)' : 'var(--accent)'};border-radius:var(--radius-sm);color:var(--text);outline:none"/>
            <button id="wt-inline-save" class="btn btn-primary" style="height:40px;padding:0 14px;font-size:13px">${todayWeight ? 'Update' : 'Log'}</button>
          </div>
        </details>` : `
        <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:12px">
          <div style="min-width:0">
            <div class="calm-slim-t" style="display:flex;align-items:center;gap:8px"><span class="calm-ic">${icon(ICON_SCALE, 16)}</span>Bodyweight</div>
            <div style="font-size:12px;color:var(--warning);margin-top:3px;font-weight:600">Not weighed today: log it here →</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-shrink:0">
            <input id="wt-inline" type="text" inputmode="decimal" placeholder="kg"
              style="width:74px;height:40px;text-align:center;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;background:var(--surface-2);border:1.5px solid var(--accent);border-radius:var(--radius-sm);color:var(--text);outline:none"/>
            <button id="wt-inline-save" class="btn btn-primary" style="height:40px;padding:0 14px;font-size:13px">Log</button>
          </div>
        </div>`}
      </div>

      <!-- IronLog (collapsible) -->
      ${ironlog ? `
      <div class="calm-block">
        <button id="ironlog-toggle" class="card" style="width:100%;display:flex;justify-content:space-between;align-items:center;cursor:pointer;gap:12px">
          <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:0">
            ${ironlog ? `<span style="color:var(--accent)">${icon(ICON_BOLT, 13)}</span>` : `<span style="color:var(--text-faint)">${icon(ICON_CHART, 13)}</span>`}
            <span style="font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
              ${burned > 0 ? `Burned ${fmtE(burned)} ${ul} · ` : ''}${phaseLabel}
            </span>
          </div>
          <span class="il-chevron" style="color:var(--text-faint);font-size:13px;flex-shrink:0">${ironlogExpanded ? '▲' : '▼'}</span>
        </button>
        <div id="ironlog-details" style="display:${ironlogExpanded ? 'block' : 'none'}">
          <div class="card ironlog-panel" style="margin-top:4px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
              <span class="label">${icon(ICON_BOLT, 13, -3)} IronLog</span>
              ${ironlog.last_synced ? `<span style="font-size:11px;color:var(--text-faint)">${ironlog._stale ? '⚠ cached · ' : ''}${timeAgo(ironlog.last_synced)}</span>` : ''}
            </div>
            <div class="ironlog-row">
              <span class="muted">Burned</span>
              <span class="num">${fmtE(burned)} ${ul}</span>
            </div>
            <div class="ironlog-row">
              <span class="muted">Net</span>
              <span class="num">${fmtE(net)} ${ul}</span>
            </div>
            ${hasWorkout ? `<div style="font-size:11px;color:var(--text-faint);margin-top:8px;line-height:1.5;border-top:1px solid var(--border);padding-top:8px">${inTdee
              ? `Your IronLog activity level already assumes regular training, so this burn is inside your ${fmtE(baseGoal)} ${ul} goal: it isn't added on top, or you'd be counting it twice.`
              : `Added on top of your goal: your IronLog activity level is a baseline without training, so today's session really is extra.${estKcal > 0
                  ? ` About ${fmtE(estKcal)} ${ul} of that is IronLog's estimate from how long ${estCount === 1 ? 'a session' : 'some sessions'} ran, not a measured figure: treat it as a rough number, and weigh it against how hard the session felt.`
                  : ''}`}</div>` : ''}
          </div>
        </div>
      </div>` : ''}

      </div>
      <div class="today-col">
      <!-- Meals -->
      <div class="calm-head">
        <h2>Meals</h2>
        ${mealCount > 0 ? `<span class="calm-note">${mealCount} logged · ${fmtE(eaten)} ${ul}</span>` : ''}
      </div>
      <div id="meals-list"></div>
      <div class="calm-add-row">
        <button class="new-meal-btn" id="new-meal-btn" style="margin:0;flex:1">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M7 1v12M1 7h12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
          New Meal
        </button>
        <button class="new-meal-btn" id="quick-log-standalone" style="margin:0;flex:1;color:var(--carbs);border-color:color-mix(in srgb, var(--carbs) 35%, transparent)">
          ${icon(ICON_BOLT, 14)} Quick Log
        </button>
      </div>
      </div>
      </div>

      <button class="fab-log" id="fab-log" aria-label="Log food">
        <svg width="15" height="15" viewBox="0 0 14 14" fill="none">
          <path d="M7 1v12M1 7h12" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
        </svg>
        <span class="fab-label">Log</span>
      </button>
    `;

    // Render macro bar
    renderMacroBar(document.getElementById('macro-bar-root'), t, goals, true, partial, { minInHeader: true });

    // ── Motion: show what changed ──
    // First paint of the day: the ring and bars fill from empty and the number
    // counts up, once. After that they only move when a value really changed,
    // so switching tabs is still, and logging a meal visibly adds to the ring.
    {
      const mk = memoKey();
      if (motionMemo.key !== mk) motionMemo = { key: mk, dash: new Map(), width: new Map(), eaten: null };
      const first = motionMemo.eaten == null;
      carryOver(motionMemo.dash,
        [...container.querySelectorAll('#goal-card .ring-fill')].map((el, i) => [`${i}|${el.getAttribute('class')}`, el]),
        'strokeDasharray', `0 ${CIRC}`);
      carryOver(motionMemo.width,
        [...container.querySelectorAll('#macro-bar-root .mb-fill')].map((el, i) => [String(i), el]),
        'width', '0%');
      rollNumber(container.querySelector('#goal-card .ring-kcal'),
        first ? 0 : motionMemo.eaten, eaten, n => fmtE(n), partial?.calories ? '+' : '');
      // The "that worked" nudge: only when the total went UP since the last
      // paint, which is what a log looks like from here.
      if (!first && eaten > motionMemo.eaten) pulse(container.querySelector('#goal-card'));
      motionMemo.eaten = eaten;
    }

    // Render sessions
    const mealsList = document.getElementById('meals-list');
    if (mealData.sessions.length === 0) {
      mealsList.innerHTML = '<div class="empty-state"><div class="empty-icon">🍽</div><div class="empty-text">No meals yet</div></div>';
    } else {
      mealData.sessions.forEach(session => {
        mealsList.appendChild(renderMealCard(session, viewDate, {
          showTime: true,
          showMoveToday: false,   // always today — nothing to "move to today"
          showQuickLog: true,
        }, () => load()));
      });
    }

    // Log-check banner: add the missing meal to YESTERDAY, or confirm it was
    // genuinely a light day. lazySession(yesterday), not viewDate — the whole
    // point is that the day being fixed is not the one on screen.
    document.querySelector('.logcheck-add')?.addEventListener('click', () =>
      openFoodEntry(lazySession(yesterday), () => load()));
    document.querySelector('.logcheck-light')?.addEventListener('click', async () => {
      // Asks first, the same way Trends does. It was the one button in the app
      // that could quietly make the numbers WORSE — confirming a day is what
      // pulls it back INTO the averages and the real-maintenance estimate —
      // and here it did it in one tap with no question and no way back.
      if (!await showConfirm({
        title: 'Count yesterday as a light day?',
        body: `Its ${fmtE(yRow.calories)} ${ul} will then count toward your averages and your real maintenance estimate.\nIf a meal is just missing, cancel and use "Add a meal" instead, or leave it alone, which already keeps it out of those figures.`,
        cta: 'Yes, I ate light',
      })) return;
      try {
        await api.post('/api/meals/log-status', { date: yesterday, status: 'confirmed' });
        // And it is reversible now. The route has always accepted a null status
        // to clear the override; nothing in the app ever sent one, so a mis-tap
        // was permanent — and once confirmed the day stops being flagged, so it
        // also stops appearing anywhere you could go looking for it.
        showToast('Counted as a light day', 'success', {
          actionLabel: 'Undo',
          onAction: () => undoAteLight(yesterday, () => load()),
        });
        load();
      } catch (err) { showToast(err.message, 'error'); }
    });

    // IronLog toggle
    document.getElementById('ironlog-toggle')?.addEventListener('click', () => {
      ironlogExpanded = !ironlogExpanded;
      const det = document.getElementById('ironlog-details');
      const chev = document.getElementById('ironlog-toggle').querySelector('.il-chevron');
      if (det) det.style.display = ironlogExpanded ? 'block' : 'none';
      if (chev) chev.textContent = ironlogExpanded ? '▲' : '▼';
    });

    // Weight — inline save (Enter or tap). Always logs to today's local date.
    // If today already has an entry, PATCH it instead of POSTing a new one —
    // POST always inserts (no unique constraint on date), so re-tapping
    // "Update" used to create a second row for the same day, which then
    // showed as a phantom duplicate in Trends' weigh-ins list and made the
    // trend/verdict math read from whichever duplicate SQLite happened to
    // return first (undefined for same-date ties).
    const wtInput = document.getElementById('wt-inline');
    const saveWeight = async () => {
      const weight_kg = parseFloat(wtInput.value);
      if (!weight_kg || weight_kg <= 0) { showToast('Enter a valid weight', 'error'); wtInput.focus(); return; }
      const btn = document.getElementById('wt-inline-save');
      btn.disabled = true; btn.textContent = '…';
      try {
        if (todayWeight) await api.patch(`/api/weight/${todayWeight.id}`, { weight_kg });
        else             await api.post('/api/weight', { weight_kg, date: viewDate });
        showToast('Weight logged', 'success');
        load();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false; btn.textContent = todayWeight ? 'Update' : 'Log';
      }
    };
    document.getElementById('wt-inline-save').addEventListener('click', saveWeight);
    wtInput.addEventListener('keydown', e => { if (e.key === 'Enter') saveWeight(); });

    // Raw / trend display toggle — a per-profile preference, not a one-off UI
    // flip, so it stays put across visits and other views could read it too.
    document.querySelectorAll('.wt-display-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api.patch('/api/settings', { weight_display: btn.dataset.display });
          load();
        } catch (err) { showToast(err.message, 'error'); }
      });
    });

    // The floating button and Quick Log defer creating the meal until something
    // actually goes into it (see lazySession), so dismissing leaves nothing.
    for (const id of ['fab-log', 'header-log']) {
      document.getElementById(id)?.addEventListener('click', () =>
        openFoodEntry(lazySession(viewDate), () => load()));
    }
    document.getElementById('quick-log-standalone').addEventListener('click', () =>
      openQuickLog(lazySession(viewDate), () => load()));

    // "New Meal" used to create the meal eagerly, on the reasoning that making
    // the meal IS its job. But it opens straight into food search, so backing
    // out is an ordinary thing to do — wrong food, changed your mind, a mis-tap
    // — and it left an empty "Meal 2 · 0 kcal" on the day that nothing cleans
    // up. Measured: tapping the button and closing the sheet was enough.
    // It ends in the same place either way, and it sits in the same row as the
    // FAB, which has always been lazy — so one of two adjacent buttons opening
    // the same sheet left litter and the other didn't.
    document.getElementById('new-meal-btn').addEventListener('click', () =>
      openFoodEntry(lazySession(viewDate), () => load()));

    // The FAB is fixed in the bottom-right corner, so whatever sits under that
    // corner is hidden with nothing to say so. Two cases need it out of the way.
    //
    // The New Meal / Quick Log row is the last thing on the page, so scrolling
    // to the bottom parked "+ Log" on top of "Quick Log" — a button covering a
    // button that does nearly the same thing. The FAB earns its place while
    // you're scrolled up; down here that row already is the answer.
    //
    // The Daily Goal card is the one that was still wrong. At Largest text it
    // grows tall enough that its last macro row lands in the FAB's band on first
    // paint, and the fiber row read "Fiber 9 / 3" — goal and remaining grams
    // behind the button, on the screen the app opens on, for exactly the reader
    // the text-size setting exists for. Nothing marks a number as hidden, so
    // scrolling is not a fix anyone would think to try.
    //
    // Deliberately NOT tucking for an entry's own buttons mid-list: those move
    // as you scroll, which is ordinary for a floating button, and reacting to
    // every row would flicker it down the length of the page.
    fabObserver?.disconnect();
    fabDetach?.();
    const row = document.getElementById('new-meal-btn')?.parentElement;
    const fab = document.getElementById('fab-log');
    if (fab) {
      // Icon only from 130% up. The label is what makes this button 116px wide,
      // and 116px in the corner is what covered the goal card's fiber row on
      // first paint. Hiding the button instead — which is what tucking does,
      // opacity 0 and pointer-events none — took the app's primary action off
      // the screen it opens on, at the one setting a low-vision reader picks.
      // aria-label carries the name, so nothing is lost to a screen reader.
      const scale = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
      fab.classList.toggle('compact', scale >= 1.3);
      let rowVisible = false;
      // Measured from the CENTRE outwards using offsetWidth/offsetHeight, which
      // ignore transforms. The tucked state scales the FAB down, so reading its
      // live rect would shrink the band, untuck it, grow the band and tuck it
      // again — a loop. scale() leaves the centre where it is, so this is the
      // untucked footprint whatever state it is in.
      const applyTuck = () => fab.classList.toggle('tucked', rowVisible);
      let queued = false;
      const onScroll = () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; applyTuck(); });
      };
      const vc = document.getElementById('view-container');
      vc?.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('resize', onScroll);
      fabDetach = () => {
        vc?.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onScroll);
        fabDetach = null;
      };
      if (row && 'IntersectionObserver' in window) {
        // rootMargin trims the nav's height off the bottom of the root, so a
        // row is only "on screen" when it is above the bar rather than behind
        // it. Without it, on a day with one meal the New Meal row sat at
        // y 819-868 with the nav starting at 780: 25px inside the viewport, 0px
        // actually visible — and the FAB hid itself for a row you could not
        // see. Neither way to add food was on screen when the app opened.
        const navH = document.querySelector('.bottom-nav')?.offsetHeight || 64;
        fabObserver = new IntersectionObserver(
          ([e]) => { rowVisible = e.isIntersecting; applyTuck(); },
          { root: vc, threshold: 0.15, rootMargin: `0px 0px -${navH}px 0px` },
        );
        fabObserver.observe(row);
      }
      applyTuck();
    }
  }

  let fabObserver = null;
  let fabDetach = null;
  const onSettingsChanged = () => load();
  window.addEventListener('plated:settings-changed', onSettingsChanged);
  container.innerHTML = buildSkeleton();
  load();

  return () => {
    window.removeEventListener('plated:settings-changed', onSettingsChanged);
    fabObserver?.disconnect();   // it holds a node from a view that's being torn down
    fabDetach?.();               // and the scroll/resize listeners hold the same
  };
}

function phaseBadge(phase) {
  const map = {
    cut:      { glyph: ICON_TREND_DOWN, color: '#ff6b6b' },
    maintain: { glyph: ICON_SCALE,      color: '#5dca8a' },
    bulk:     { glyph: ICON_TREND_UP,   color: '#c8b8ff' },
  };
  const { glyph, color } = map[phase] || map.maintain;
  // Tint and border stay at the raw hex (washes work on either ground); only the
  // text runs through accentInk so it darkens in light mode.
  //
  // Sizes and alphas raised after a screenshot of the real phone: 11px on a 9%
  // wash with a 27% border reads as a smudge at arm's length, which is what
  // "the cut banner is blurry" meant — the chip was never a shape, just tinted
  // text. 12px, a 15% fill and a 50% border make it an object you can find
  // before you read it. Text contrast is still 5.8:1 on the page (it was 6.3
  // — a stronger fill costs a little, and a chip you cannot locate costs more).
  return `<span style="font-size:12px;font-weight:700;color:${accentInk(color)};background:${color}26;padding:4px 11px;border-radius:999px;border:1px solid ${color}80;display:inline-flex;align-items:center;gap:4px">${icon(glyph, 12)} ${(phase||'maintain').toUpperCase()}</span>`;
}

// phaseProgressCard lived here: net-vs-target with its own progress bar. It was
// the same comparison the "Eat Target" ring already draws (eaten vs goal+burned
// ≡ net vs goal), against a target it recomputed itself — so the two could and
// did disagree. Deleted rather than reconciled; one ring says it once.

function buildSkeleton() {
  return `
    <div style="padding:20px 16px 8px"><div class="skeleton skel-line" style="width:160px;height:24px"></div></div>
    <div style="padding:0 16px 8px"><div class="card">
      <div class="skeleton" style="width:140px;height:140px;border-radius:50%;margin:0 auto 16px"></div>
      <div class="skeleton skel-line"></div><div class="skeleton skel-line" style="width:70%;margin-top:6px"></div>
    </div></div>`;
}
