// "What should my next meal look like?" in one plain line, for Today.
//
// Added 25/12/2026 from the redesign interview: Pat opens Plated mostly right
// after eating, and the decision that moment feeds is the NEXT meal, not the
// day's statistics. The ring already says how much is left; this turns that
// number into an answer ("Dinner: about 500 kcal fits. Lean on protein, 20g to
// go.") so nobody has to do the sum in their head.
//
// Pure on purpose: no DOM, no fetch, no clock. The caller passes the hour and
// a formatter, so the tests can pin every branch without faking Date or kJ.
//
// ponytail: the meal slot comes from the clock alone (before 11 = lunch next,
// before 21 = dinner next). It does not look at which meals are already
// logged, so someone who skips breakfast and logs a 10am brunch is told about
// lunch. Upgrade path: pass the logged meal names and skip slots already eaten.

// Round to the nearest 50 for "about": "about 487 kcal" claims a precision a
// meal never has, and the number has to be one you could plan a plate around.
const about = n => Math.max(50, Math.round(n / 50) * 50);

/**
 * @param {object} p
 * @param {number} p.hour          local hour, 0-23
 * @param {number} p.eaten         kcal logged today
 * @param {number} p.budget        kcal target for today (goal plus any eatable workout)
 * @param {number} p.proteinEaten  g logged today
 * @param {number} p.proteinGoal   g target, 0 or missing when none is set
 * @param {(kcal:number)=>string} p.fmt  formats kcal in the user's unit (kcal or kJ), no unit label
 * @param {string} p.unit          the unit label to print after fmt(), e.g. 'kcal'
 * @returns {string|null}  one sentence, or null when there is nothing useful to say
 */
export function nextMealHint({ hour, eaten, budget, proteinEaten, proteinGoal, fmt, unit }) {
  // Nothing logged yet: the ring's "nothing yet" already covers it, and a tip
  // before the first bite is the nagging this app has always refused.
  if (!(eaten > 0) || !(budget > 0)) return null;

  const left = budget - eaten;
  const e = n => `${fmt(n)} ${unit}`;
  // "About" figures round in the unit on SCREEN, not in kcal: 500 kcal is
  // 2,092 kJ, and "about 2092 kJ" claims the precision the rounding was there
  // to remove. Exact figures (the "over by") stay exact.
  const eAbout = n => {
    const shown = Number(fmt(about(n)));
    return Number.isFinite(shown) ? `${Math.max(50, Math.round(shown / 50) * 50)} ${unit}` : e(about(n));
  };

  // Calories first. Within 50 either way counts as landed, the same band the
  // ring's "goal hit" hint uses, so the two never disagree.
  let kcalPart;
  if (left < -50) {
    // Says what happened and what is sensible, never "bad" or "warning".
    kcalPart = `Over by ${e(Math.round(-left))}. If you're still hungry, keep it light.`;
  } else if (left <= 50) {
    kcalPart = 'On target. Nothing more needed today.';
  } else if (left <= 200) {
    kcalPart = `About ${eAbout(left)} left: a small snack at most.`;
  } else if (hour < 11) {
    // Morning: the rest of the budget has lunch AND dinner in it, so lunch
    // gets a share, not the lot. 45% leaves dinner the bigger half, which is
    // how most days are actually eaten.
    kcalPart = `Lunch: around ${eAbout(left * 0.45)} leaves room for dinner.`;
  } else if (hour < 15) {
    kcalPart = `Snacks and dinner: about ${eAbout(left)} left.`;
  } else if (hour < 21) {
    kcalPart = `Dinner: about ${eAbout(left)} fits.`;
  } else {
    kcalPart = `About ${eAbout(left)} left tonight.`;
  }

  // Protein second, and only when there is a goal to measure against. It is
  // the one macro worth steering a meal by on a cut: carbs and fat follow the
  // calories anyway.
  let proteinPart = '';
  if (proteinGoal > 0 && left > 50) {
    const pLeft = Math.round(proteinGoal - (proteinEaten || 0));
    if (pLeft <= 0) proteinPart = ' Protein done.';
    else if (pLeft >= 15) proteinPart = ` Lean on protein: ${pLeft}g to go.`;
    else proteinPart = ` ${pLeft}g protein to go.`;
  }

  return kcalPart + proteinPart;
}
