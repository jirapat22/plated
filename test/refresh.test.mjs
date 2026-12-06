// Pull-to-refresh / auto refresh decisions (public/js/utils/refresh.js).
// The two ways this goes wrong on a phone: the pull steals a food drag (or a
// normal scroll), or an auto refresh wipes a half-typed meal. Both are pinned here.
import { test } from 'node:test';
import assert from 'node:assert';
import { isPullStart, pullOffset, shouldAutoRefresh, PULL_MAX, RETURN_AFTER_MS, IDLE_FOR_MS } from '../public/js/utils/refresh.js';

test('a quick downward swipe at the top is a pull', () => {
  assert.equal(isPullStart({ startScrollTop: 0, dx: 2, dy: 30, elapsedMs: 80 }), true);
});

test('not at the top = a normal scroll, never a pull', () => {
  assert.equal(isPullStart({ startScrollTop: 120, dx: 0, dy: 60, elapsedMs: 80 }), false);
});

test('a finger held still first (picking up a food) is not a pull', () => {
  assert.equal(isPullStart({ startScrollTop: 0, dx: 0, dy: 40, elapsedMs: 450 }), false);
});

test('sideways swipes and tiny wobbles are not pulls', () => {
  assert.equal(isPullStart({ startScrollTop: 0, dx: 40, dy: 15, elapsedMs: 80 }), false);
  assert.equal(isPullStart({ startScrollTop: 0, dx: 0, dy: 5, elapsedMs: 80 }), false);
  assert.equal(isPullStart({ startScrollTop: 0, dx: 0, dy: -30, elapsedMs: 80 }), false);
});

test('the circle moves at half speed and stops at the cap', () => {
  assert.equal(pullOffset(-10), 0);
  assert.equal(pullOffset(80), 40);
  assert.equal(pullOffset(1000), PULL_MAX);
});

test('auto refresh never runs while busy (typing, sheet open, dragging)', () => {
  assert.equal(shouldAutoRefresh({ reason: 'return', busy: true, hiddenMs: RETURN_AFTER_MS * 10 }), false);
  assert.equal(shouldAutoRefresh({ reason: 'timer', busy: true, idleMs: IDLE_FOR_MS * 10 }), false);
});

test('coming back reloads only after a real absence', () => {
  assert.equal(shouldAutoRefresh({ reason: 'return', busy: false, hiddenMs: 5_000 }), false);
  assert.equal(shouldAutoRefresh({ reason: 'return', busy: false, hiddenMs: RETURN_AFTER_MS }), true);
});

test('the timer reloads only when nobody has touched it for a while', () => {
  assert.equal(shouldAutoRefresh({ reason: 'timer', busy: false, idleMs: 10_000 }), false);
  assert.equal(shouldAutoRefresh({ reason: 'timer', busy: false, idleMs: IDLE_FOR_MS }), true);
});
