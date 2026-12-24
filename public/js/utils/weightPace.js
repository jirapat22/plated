// Weekly weight pace, shared by Today's bodyweight row and Trends' verdict.
//
// Today only showed "81.1 kg, 7d trend": a number with no direction. Pat asked
// (redesign interview, 25/12/2026) to see progress without opening Trends, so
// the row now says "down 0.42 kg a week, on pace" too. The rules here are the
// SAME ones Trends' "Is your cut working?" verdict uses (28-day least-squares
// slope, at least 4 weigh-ins over at least 10 days, the same per-phase
// thresholds), because two screens giving two answers to "is it working?" is
// worse than either screen alone.
//
// Pure: no DOM, no clock. Dates are local YYYY-MM-DD strings.

// Least-squares slope of ys against xs. null when it cannot be fitted (fewer
// than two points, or every x the same).
export function linFit(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const sx = xs.reduce((a, b) => a + b, 0);
  const sy = ys.reduce((a, b) => a + b, 0);
  const sxx = xs.reduce((a, b) => a + b * b, 0);
  const sxy = xs.reduce((a, b, i) => a + b * ys[i], 0);
  const denom = n * sxx - sx * sx;
  return denom === 0 ? null : (n * sxy - sx * sy) / denom;
}

const dayNum = d => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);

/**
 * @param {Array<[string, number]>} pairs  [date, kg], one per date, any order
 * @param {string} today                   local YYYY-MM-DD
 * @param {string} phase                   'cut' | 'maintain' | 'bulk'
 * @returns {{ weeklyRate:number, good:boolean, text:string } | null}
 *          null when there are too few weigh-ins to say anything honest
 */
export function weightPace(pairs, today, phase = 'maintain') {
  // Same cut-off as Trends' win28 (today minus 28 days, inclusive), so the two
  // screens fit the line to exactly the same weigh-ins.
  const from = dayNum(today) - 28;
  const win = (pairs || [])
    .filter(([d, kg]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(kg) && dayNum(d) >= from)
    .sort((a, b) => a[0].localeCompare(b[0]));
  if (win.length < 4) return null;
  const x0 = dayNum(win[0][0]);
  const xs = win.map(([d]) => dayNum(d) - x0);
  if (xs[xs.length - 1] < 10) return null;               // 4 weigh-ins in 3 days is noise, not a pace
  const slope = linFit(xs, win.map(([, kg]) => kg));
  if (slope == null) return null;

  const weeklyRate = slope * 7;
  const kg = Math.abs(weeklyRate).toFixed(2);
  const dir = weeklyRate > 0 ? 'up' : 'down';
  let good, text;
  if (phase === 'cut') {
    good = weeklyRate <= -0.05;
    text = good ? `down ${kg} kg a week, on pace` : `not dropping yet (${dir} ${kg} kg a week)`;
  } else if (phase === 'bulk') {
    good = weeklyRate >= 0.05;
    text = good ? `up ${kg} kg a week, on pace` : `not gaining yet (${dir} ${kg} kg a week)`;
  } else {
    good = Math.abs(weeklyRate) <= 0.15;
    text = good ? 'holding steady' : `drifting ${dir} ${kg} kg a week`;
  }
  return { weeklyRate, good, text };
}
