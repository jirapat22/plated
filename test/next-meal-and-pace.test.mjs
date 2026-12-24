// Today's two new lines (25/12/2026): the next-meal hint and the weight pace.
// Both are pure functions, so every branch is pinned here without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextMealHint } from '../public/js/utils/nextMeal.js';
import { weightPace, linFit } from '../public/js/utils/weightPace.js';

const base = { budget: 2100, proteinGoal: 150, fmt: n => String(Math.round(n)), unit: 'kcal' };

test('next meal: says nothing before the first log', () => {
  assert.equal(nextMealHint({ ...base, hour: 9, eaten: 0, proteinEaten: 0 }), null);
});

test('next meal: says nothing without a calorie goal', () => {
  assert.equal(nextMealHint({ ...base, budget: 0, hour: 9, eaten: 400, proteinEaten: 20 }), null);
});

test('next meal: evening with room gives a dinner size and protein to go', () => {
  // 1,598 eaten of 2,100 is 502 left, rounded to "about 500"; 130 of 150 g protein.
  assert.equal(nextMealHint({ ...base, hour: 18, eaten: 1598, proteinEaten: 130 }),
    'Dinner: about 500 kcal fits. Lean on protein: 20g to go.');
});

test('next meal: morning gives lunch a share, not the whole budget', () => {
  // 1,660 left; 45% is 747, rounded to 750.
  const s = nextMealHint({ ...base, hour: 9, eaten: 440, proteinEaten: 20 });
  assert.match(s, /^Lunch: around 750 kcal leaves room for dinner\./);
});

test('next meal: early afternoon covers snacks and dinner together', () => {
  assert.match(nextMealHint({ ...base, hour: 13, eaten: 1000, proteinEaten: 60 }), /^Snacks and dinner: about 1100 kcal left\./);
});

test('next meal: late night is just what is left', () => {
  assert.match(nextMealHint({ ...base, hour: 22, eaten: 1700, proteinEaten: 150 }), /^About 400 kcal left tonight\. Protein done\.$/);
});

test('next meal: a small remainder is a snack at most', () => {
  assert.match(nextMealHint({ ...base, hour: 18, eaten: 1950, proteinEaten: 145 }), /^About 150 kcal left: a small snack at most\. 5g protein to go\.$/);
});

test('next meal: within 50 either way is on target, with no protein nudge', () => {
  assert.equal(nextMealHint({ ...base, hour: 20, eaten: 2130, proteinEaten: 100 }), 'On target. Nothing more needed today.');
  assert.equal(nextMealHint({ ...base, hour: 20, eaten: 2060, proteinEaten: 100 }), 'On target. Nothing more needed today.');
});

test('next meal: over budget is stated plainly, no protein nudge', () => {
  assert.equal(nextMealHint({ ...base, hour: 20, eaten: 2300, proteinEaten: 100 }),
    "Over by 200 kcal. If you're still hungry, keep it light.");
});

test('next meal: no protein goal means no protein sentence', () => {
  assert.equal(nextMealHint({ ...base, proteinGoal: 0, hour: 18, eaten: 1598, proteinEaten: 130 }),
    'Dinner: about 500 kcal fits.');
});

test('next meal: never writes an em dash', () => {
  for (const hour of [8, 13, 18, 23]) for (const eaten of [300, 1598, 2000, 2090, 2500]) {
    const s = nextMealHint({ ...base, hour, eaten, proteinEaten: 100 }) || '';
    assert.ok(!s.includes('—'), s);
  }
});

test('next meal: kJ users get a round kJ figure, not a converted kcal one', () => {
  const kj = { ...base, fmt: n => String(Math.round(n * 4.184)), unit: 'kJ' };
  // 502 kcal left rounds to 500 kcal = 2092 kJ, shown as about 2100 kJ.
  assert.match(nextMealHint({ ...kj, hour: 18, eaten: 1598, proteinEaten: 130 }), /^Dinner: about 2100 kJ fits\./);
});

// ── weight pace ──
const today = '2026-12-25';
const series = (days, start, perDay) => days.map(d => {
  const dt = new Date(Date.UTC(2026, 11, 25 - d));
  return [dt.toISOString().slice(0, 10), +(start + perDay * (days[0] - d)).toFixed(2)];
});

test('pace: linFit recovers a straight line and refuses a vertical one', () => {
  assert.equal(linFit([0, 1, 2], [1, 3, 5]), 2);
  assert.equal(linFit([4, 4], [1, 2]), null);
  assert.equal(linFit([1], [1]), null);
});

test('pace: too few weigh-ins, or too short a span, says nothing', () => {
  assert.equal(weightPace(series([20, 10, 0], 82, -0.05), today, 'cut'), null);       // 3 weigh-ins
  assert.equal(weightPace(series([6, 4, 2, 0], 82, -0.05), today, 'cut'), null);      // 6-day span
});

test('pace: a cut losing 0.4 kg a week is on pace', () => {
  const p = weightPace(series([20, 16, 12, 8, 4, 0], 82, -0.4 / 7), today, 'cut');
  assert.equal(p.good, true);
  assert.equal(p.text, 'down 0.40 kg a week, on pace');
});

test('pace: a cut that is gaining is not on pace, and says which way', () => {
  const p = weightPace(series([20, 15, 10, 5, 0], 80, 0.2 / 7), today, 'cut');
  assert.equal(p.good, false);
  assert.equal(p.text, 'not dropping yet (up 0.20 kg a week)');
});

test('pace: maintenance within 0.15 kg a week is holding steady', () => {
  const p = weightPace(series([20, 15, 10, 5, 0], 80, 0.1 / 7), today, 'maintain');
  assert.deepEqual([p.good, p.text], [true, 'holding steady']);
});

test('pace: weigh-ins older than the 28-day window are ignored', () => {
  // Four old readings plunging fast, then a flat recent month: only the recent ones count.
  const old = series([60, 55, 50, 45], 90, -0.5);
  const recent = series([20, 15, 10, 5, 0], 80, 0);
  const p = weightPace([...old, ...recent], today, 'maintain');
  assert.equal(p.text, 'holding steady');
});
