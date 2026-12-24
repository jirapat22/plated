// Movement that shows what changed, in one place.
//
// Today rebuilds its whole screen with innerHTML on every load: opening the
// tab, logging a meal, a write-queue flush. The ring and macro bars already had
// CSS transitions (600ms on stroke-dasharray and width), but a transition only
// runs when a value CHANGES on a live element, and a fresh element has no old
// value. So the ring never moved: it just appeared at the new size, and a
// log "worked" with no visible sign of what it added.
//
// The fix is to remember the last value each animated element showed, paint
// the new element at that old value first, and then set the real one, so the
// existing CSS transition carries it across. Numbers roll the same way.
//
// Every helper here does nothing under the device's Reduce Motion setting:
// the new value simply lands. Speeds are named once, below, so the app's
// motion stays one family instead of a dozen hand-typed durations.

export const SPEED = {
  roll: 500,    // a number counting to its new value
  pulse: 300,   // the card's "that worked" nudge (CSS .logged-pulse)
};

export const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Carry each element's `prop` over from what it showed last time.
 * @param {Map<string,string>} memo  last value per key, owned by the caller
 * @param {Array<[string, HTMLElement]>} items  [key, element] pairs
 * @param {string} prop   a style property that has a CSS transition, e.g. 'width'
 * @param {string} from0  where an element with no memory starts (first load)
 */
export function carryOver(memo, items, prop, from0) {
  const moves = [];
  for (const [key, el] of items) {
    const target = el.style[prop];
    const prev = memo.has(key) ? memo.get(key) : from0;
    memo.set(key, target);
    if (reducedMotion() || prev == null || prev === target) continue;
    el.style.transition = 'none';    // paint the old value without animating to it
    el.style[prop] = prev;
    moves.push([el, target]);
  }
  if (!moves.length) return;
  // One forced layout for the whole batch, then hand back to the CSS transition.
  moves[0][0].getBoundingClientRect();
  for (const [el, target] of moves) {
    el.style.transition = '';
    el.style[prop] = target;
  }
}

/**
 * Count an element's text from one number to another.
 * @param {HTMLElement} el
 * @param {number} from
 * @param {number} to
 * @param {(n:number)=>string} fmt  how to print a value (keeps kJ users in kJ)
 * @param {string} suffix  text kept after the number, e.g. '+' for a partial total
 */
export function rollNumber(el, from, to, fmt, suffix = '') {
  if (!el || from == null || from === to || reducedMotion()) return;
  const t0 = performance.now();
  const step = now => {
    // The screen was rebuilt mid-roll: stop, the new element has its own value.
    if (!el.isConnected) return;
    const k = Math.min(1, (now - t0) / SPEED.roll);
    const eased = 1 - Math.pow(1 - k, 3);          // fast start, soft landing
    el.textContent = fmt(from + (to - from) * eased) + suffix;
    if (k < 1) requestAnimationFrame(step);
  };
  el.textContent = fmt(from) + suffix;
  requestAnimationFrame(step);
}

/** A short class-based nudge (see .logged-pulse in style.css). */
export function pulse(el, cls = 'logged-pulse') {
  if (!el || reducedMotion()) return;
  el.classList.remove(cls);
  void el.offsetWidth;                              // restart if already running
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), SPEED.pulse + 50);
}
