// Pull-to-refresh and auto refresh: the DECISIONS, kept pure (Pat's note 06/12/2026:
// "auto refresh and swipe down at top").
//
// Why it matters: meals often arrive from somewhere else (I.O. in Discord, the
// Ironlog link, another device), and an installed PWA stays open for days, so the
// screen goes stale. There was no way to reload short of tapping the active tab.
//
// Pure on purpose, like dragIntent.js: no DOM here, so a node test can import it.
// app.js does the touch listeners and drawing.
import { HOLD_MS, SLOP_PX } from './dragIntent.js';

// How far (in on-screen px, after the drag resistance) the circle must come down
// before letting go refreshes. ~60 is what phones use for their own pull.
export const PULL_TRIGGER = 60;
// The circle never travels further than this, however far the finger goes.
export const PULL_MAX = 100;

// Back after this long away (phone locked, other app) = reload on return.
export const RETURN_AFTER_MS = 60_000;
// While the app sits open and untouched, reload every this often...
export const TIMER_EVERY_MS = 5 * 60_000;
// ...but only if nobody has touched/scrolled/typed for this long, so it never
// reloads under a finger.
export const IDLE_FOR_MS = 2 * 60_000;

// Is this touch a pull-down at the top of the page?
//   startScrollTop: the page's scroll position when the finger went down
//   dx, dy: how far the finger has moved (dy > 0 = down)
//   elapsedMs: time since the finger went down
// The elapsedMs rule stops a pull fighting the food drag: a food is picked up
// by HOLDING still for HOLD_MS, so a finger that only starts moving after that
// may be carrying a food, not pulling.
export function isPullStart({ startScrollTop, dx, dy, elapsedMs }) {
  if (startScrollTop > 0) return false;          // not at the top: normal scroll
  if (dy <= SLOP_PX) return false;               // not moved down enough yet
  if (Math.abs(dy) < Math.abs(dx) * 1.5) return false; // mostly sideways
  return elapsedMs < HOLD_MS;
}

// How far the circle shows for a finger distance: half speed (feels "heavy",
// like the phone's own pull), capped.
export function pullOffset(dy) {
  if (dy <= 0) return 0;
  return Math.min(PULL_MAX, dy * 0.5);
}

// Should the app reload by itself right now?
//   reason: 'return' (just came back to the app) or 'timer' (periodic tick)
//   busy: a sheet is open, someone is typing, a food is being dragged, locked...
//   hiddenMs: how long the app was in the background (for 'return')
//   idleMs: time since the last touch/scroll/key (for 'timer')
export function shouldAutoRefresh({ reason, busy, hiddenMs = 0, idleMs = 0 }) {
  if (busy) return false;                        // never yank a half-typed meal away
  if (reason === 'return') return hiddenMs >= RETURN_AFTER_MS;
  if (reason === 'timer') return idleMs >= IDLE_FOR_MS;
  return false;
}
