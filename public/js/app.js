import { api, setToken, setProfileId, onUnauthorized } from './api.js';
import { clearProfile } from './utils/offlineStore.js';
import { startQueue } from './utils/writeQueue.js';
import { setEnergyUnit } from './utils/energy.js';
import { installErrorCapture, submitReport } from './utils/bugReport.js';
import { renderToday }    from './views/today.js';
import { renderHistory }  from './views/history.js';
import { renderTrends }   from './views/trends.js';
import { renderFoods }    from './views/foods.js';
import { renderSettings } from './views/settings.js';
import { isPullStart, pullOffset, shouldAutoRefresh, PULL_TRIGGER, TIMER_EVERY_MS } from './utils/refresh.js';

// Capture uncaught errors / rejections and forward to Orbit (best-effort).
installErrorCapture();

// ─── State ─────────────────────────────────────────────────
let currentView = 'today';
let cleanupFn   = null;

// ─── Toast ─────────────────────────────────────────────────
// opts: { actionLabel, onAction, duration } — an action (e.g. Undo) keeps the
// toast up longer and runs onAction once when tapped.
export function showToast(msg, type = 'info', opts = {}) {
  const container = document.getElementById('toast-container');
  const icons = { success: '✓', error: '✕', info: 'ℹ' };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="toast-icon">${icons[type] || 'ℹ'}</span><span class="toast-msg"></span>`;
  el.querySelector('.toast-msg').textContent = msg;   // textContent = no HTML injection

  const dismiss = () => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 250);
  };
  let timer;

  if (opts.actionLabel && opts.onAction) {
    const btn = document.createElement('button');
    btn.textContent = opts.actionLabel;
    btn.style.cssText = 'margin-left:auto;flex-shrink:0;color:var(--accent);font-size:13px;font-weight:700;padding:2px 8px';
    let used = false;
    btn.addEventListener('click', () => {
      if (used) return;
      used = true;
      clearTimeout(timer);
      dismiss();
      opts.onAction();
    });
    el.appendChild(btn);
    el.style.pointerEvents = 'auto';   // container is pointer-events:none
  }

  container.appendChild(el);
  // 10s, not 6, when there is something to tap. Six is the usual default, but
  // this app's reader has to notice the toast, read it, and hit a small target
  // near the bottom edge — and the thing being undone is usually a delete.
  timer = setTimeout(dismiss, opts.duration || (opts.actionLabel ? 10000 : 3000));
}

// ─── Bottom Sheet ───────────────────────────────────────────
// hideSheet's teardown runs 300ms later, to let the slide-out finish. Nothing
// used to cancel it, so closing a sheet and opening another inside that window
// — two taps under 300ms apart, which is inside normal double-tap range — let
// the OLD timer fire against the NEW sheet: it re-added `hidden`, wiped
// #sheet-content, and left `hidden` and `open` both set. The sheet appeared and
// then silently vanished. Reproduced: content "Add Food / Recent / Favourites /
// Batches" at open, empty string 300ms later.
let sheetTeardown = null;

export function showSheet(renderFn) {
  const overlay = document.getElementById('sheet-overlay');
  const sheet   = document.getElementById('sheet');
  const content = document.getElementById('sheet-content');

  clearTimeout(sheetTeardown);
  sheetTeardown = null;

  content.innerHTML = '';
  renderFn(content);

  hideUpdateBanner();          // it would sit on top of this sheet's buttons
  overlay.classList.remove('hidden');
  sheet.classList.remove('hidden');
  // Force reflow
  sheet.getBoundingClientRect();
  overlay.classList.add('visible');
  sheet.classList.add('open');

  const close = () => hideSheet();
  overlay.addEventListener('click', close, { once: true });
}

export function hideSheet() {
  const overlay = document.getElementById('sheet-overlay');
  const sheet   = document.getElementById('sheet');
  overlay.classList.remove('visible');
  sheet.classList.remove('open');
  clearTimeout(sheetTeardown);
  sheetTeardown = setTimeout(() => {
    sheetTeardown = null;
    overlay.classList.add('hidden');
    sheet.classList.add('hidden');
    document.getElementById('sheet-content').innerHTML = '';
    renderUpdateBanner();      // deferred while the sheet was up
  }, 300);
}

// ─── Swipe a sheet down to close it ─────────────────────────
// One-thumb use (Pat, 25/12/2026). The only ways out of a sheet were its ✕ in
// the top corner and the dimmed strip above it, which are the two hardest
// spots to reach holding a phone in one hand. Every sheet already drew a grab
// handle; now it works. Dragging starts on the handle bar or the sheet's
// header row (never on a button or field in it), the sheet follows the
// finger, and a pull of 100px, or a quick flick, closes it through the normal
// hideSheet(). Anything shorter springs back.
// Listeners go on document, not the sheet, for the reason log.js's drag
// learned the hard way: a listener whose element can be replaced mid-gesture
// never sees the pointerup.
function setupSheetSwipe() {
  const sheet = document.getElementById('sheet');
  if (!sheet) return;
  sheet.addEventListener('pointerdown', down => {
    if (!sheet.classList.contains('open')) return;
    if (!down.target.closest('.sheet-handle-bar, .sheet-header')) return;
    if (down.target.closest('button, input, select, textarea, a, label')) return;
    if (down.pointerType === 'mouse' && down.button !== 0) return;
    const y0 = down.clientY, t0 = performance.now();
    let dy = 0;
    sheet.style.transition = 'none';
    const move = e => {
      if (e.pointerId !== down.pointerId) return;
      dy = Math.max(0, e.clientY - y0);          // down only: up does nothing
      sheet.style.transform = `translateY(${dy}px)`;
    };
    const up = e => {
      if (e.pointerId !== down.pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      const speed = dy / Math.max(1, performance.now() - t0);   // px per ms
      // Transition back on BEFORE the inline transform is dropped, so the
      // sheet glides from where the finger left it (to closed, or back up).
      sheet.style.transition = '';
      sheet.style.transform = '';
      if (dy > 100 || (dy > 30 && speed > 0.5)) hideSheet();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  });
}

// ─── Text prompt sheet ──────────────────────────────────────
// A themed stand-in for window.prompt(), which in an installed PWA renders as
// a bare system dialog dropped into an otherwise fully custom UI (and on iOS
// can be suppressed entirely). onSave(value) may return a promise — throwing
// shows the message and keeps the sheet open so the input isn't lost.
export function showPrompt({ title, label, value = '', placeholder = '', cta = 'Save', inputMode, maxLength }, onSave) {
  showSheet(content => {
    content.innerHTML = `
      <div class="sheet-header">
        <span class="sheet-title"></span>
        <button class="sheet-close" id="pr-close">✕</button>
      </div>
      <div style="padding:0 16px">
        <label class="form-label" id="pr-label"></label>
        <input class="input" id="pr-input" style="margin:6px 0 16px"/>
        <button class="btn btn-primary btn-full" id="pr-save"></button>
      </div>`;
    // textContent throughout — these strings can carry user-entered names.
    content.querySelector('.sheet-title').textContent = title;
    content.querySelector('#pr-label').textContent = label;
    const input = content.querySelector('#pr-input');
    input.value = value;
    input.placeholder = placeholder;
    if (inputMode) input.inputMode = inputMode;
    if (maxLength) input.maxLength = maxLength;
    const btn = content.querySelector('#pr-save');
    btn.textContent = cta;
    content.querySelector('#pr-close').addEventListener('click', hideSheet);

    const submit = async () => {
      btn.disabled = true;
      try { await onSave(input.value.trim()); hideSheet(); }
      catch (err) { showToast(err.message, 'error'); btn.disabled = false; }
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    setTimeout(() => { input.focus(); input.select(); }, 150);
  });
}

// ─── Confirm sheet ──────────────────────────────────────────
// The other half of showPrompt, and it exists for the same reason: in an
// installed PWA window.confirm renders as a bare system box dropped into an
// otherwise fully custom UI, and on iOS it can be suppressed entirely — in
// which case it returns FALSE and the guarded action silently becomes
// impossible, with no feedback at all. That argument was written down when
// prompt was replaced and then not applied to the fourteen confirms sitting
// beside them, including "Delete this meal and all its entries", which is the
// only way to delete a meal, and "Delete this profile".
//
// Resolves true/false, so a caller reads exactly like the old `if (!confirm())
// return`. `danger` paints the primary button as a destructive one. Multi-line
// bodies keep working: \n in `body` becomes a paragraph break.
export function showConfirm({ title, body = '', cta = 'Confirm', cancel = 'Cancel', danger = false }) {
  return new Promise(resolve => {
    let answered = false;
    const done = v => { if (!answered) { answered = true; resolve(v); } };
    showSheet(content => {
      content.innerHTML = `
        <div class="sheet-header">
          <span class="sheet-title"></span>
          <button class="sheet-close" id="cf-close">✕</button>
        </div>
        <div style="padding:0 16px">
          <div id="cf-body" style="font-size:13px;color:var(--text-muted);line-height:1.6;margin-bottom:18px"></div>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'} btn-full" id="cf-yes"></button>
          <button class="btn btn-secondary btn-full" id="cf-no" style="margin-top:8px"></button>
          <div style="height:14px"></div>
        </div>`;
      // textContent throughout — these strings carry meal and profile names.
      content.querySelector('.sheet-title').textContent = title;
      const bodyEl = content.querySelector('#cf-body');
      for (const para of String(body).split('\n').filter(Boolean)) {
        const p = document.createElement('p');
        p.style.margin = '0 0 8px';
        p.textContent = para;
        bodyEl.appendChild(p);
      }
      content.querySelector('#cf-yes').textContent = cta;
      content.querySelector('#cf-no').textContent = cancel;
      content.querySelector('#cf-yes').addEventListener('click', () => { hideSheet(); done(true); });
      content.querySelector('#cf-no').addEventListener('click',  () => { hideSheet(); done(false); });
      content.querySelector('#cf-close').addEventListener('click', () => { hideSheet(); done(false); });
    });
    // Dismissing by tapping the backdrop is a "no" as well. showSheet's overlay
    // handler closes the sheet without telling us, so settle on the next tick
    // after it could have fired.
    const overlay = document.getElementById('sheet-overlay');
    overlay.addEventListener('click', () => setTimeout(() => done(false), 0), { once: true });
  });
}

// ─── Navigation ─────────────────────────────────────────────
const views = { today: renderToday, history: renderHistory, trends: renderTrends, foods: renderFoods, settings: renderSettings };

// force=true re-renders even if you're already on the view. The wrapper div is
// appended synchronously, so children.length is always 1 after a navigation —
// meaning a view that loaded blank or errored could never be retried by tapping
// its own tab, and the only way out was switching tabs and back. Tapping the
// active tab now reloads it, which is the usual idiom anyway.
export function navigateTo(view, force = false) {
  if (!force && view === currentView && document.getElementById('view-container').children.length > 0) return;
  currentView = view;

  // Update nav
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  // Cleanup previous view
  if (cleanupFn) { cleanupFn(); cleanupFn = null; }

  // Render new view
  const container = document.getElementById('view-container');
  container.innerHTML = '';
  const wrapper = document.createElement('div');
  wrapper.className = 'view-enter';
  container.appendChild(wrapper);

  const cleanup = views[view]?.(wrapper);
  if (typeof cleanup === 'function') cleanupFn = cleanup;
}

// ─── Service Worker + update prompt ──────────────────────────
let updateAccepted = false; // set only when the user taps "Refresh"
if ('serviceWorker' in navigator) {
  // Reload once the new worker takes control — but ONLY after the user accepted
  // the update. First install also fires controllerchange, and reloading then
  // would bounce the page on the very first load.
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updateAccepted || reloading) return;
    reloading = true;
    window.location.reload();
  });

  navigator.serviceWorker.register('/sw.js').then(reg => {
    // A new version may already be waiting from a previous visit.
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        // "installed" while a controller already exists = an update (not the
        // first install). Prompt instead of swapping silently.
        if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBanner(nw);
      });
    });
    // Actively check for a new worker whenever the app is reopened — installed
    // PWAs (esp. iOS) stay warm and rarely check on their own.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(console.warn);
}

// The waiting worker, held from the moment one is found until the user either
// accepts it or reloads for some other reason.
let updateWorker = null;

function showUpdateBanner(worker) {
  updateWorker = worker;
  renderUpdateBanner();
}

// Never render over a bottom sheet. The banner is position:fixed at z-index
// 1100 and the sheet is 201, so it landed squarely on top of whatever button
// you were reaching for — mid Quick Log, that's the Log button. The only way
// past it was Refresh, which reloads the page and throws away everything you
// had typed, so you got to enter the meal twice. Held until the sheet closes.
function renderUpdateBanner() {
  if (!updateWorker || document.getElementById('update-banner')) return;
  if (!document.getElementById('sheet').classList.contains('hidden')) return;
  // Not over the lock screen either. The banner anchors itself above the bottom
  // nav — and there is no nav on the lock screen, so it floated ~76px up (108px
  // at 150%) directly over "+ New profile" and "Forgot your passcode?", the
  // second of which is the documented way back into an account nobody can get
  // into. Same collision the sheet check above already avoids; this door was
  // missed. Nothing is lost by waiting: updateWorker still holds it, and
  // renderUpdateBanner runs again on the next sheet close, and a lock screen is
  // not where anyone decides to update anyway.
  if (document.getElementById('app').classList.contains('hidden')) return;

  const banner = document.createElement('div');
  banner.id = 'update-banner';
  banner.className = 'update-banner';
  banner.innerHTML = `
    <span>A new version is available</span>
    <button id="update-refresh">Refresh</button>`;
  document.body.appendChild(banner);
  requestAnimationFrame(() => banner.classList.add('visible'));
  banner.querySelector('#update-refresh').onclick = () => {
    updateAccepted = true;
    updateWorker.postMessage({ type: 'skip-waiting' });
    banner.remove();
  };
}

// The other order of the same collision: banner already up, then you open a
// sheet. Pulled off screen, not forgotten — updateWorker still holds it, so it
// comes back when the sheet closes.
function hideUpdateBanner() {
  document.getElementById('update-banner')?.remove();
}

// ─── Offline indicator ───────────────────────────────────────
let offlineBanner = null;
function ensureOfflineBanner() {
  if (!offlineBanner) {
    offlineBanner = document.createElement('div');
    offlineBanner.className = 'offline-banner';
    offlineBanner.textContent = 'You are offline: some features unavailable';
    document.body.prepend(offlineBanner);
  }
}
window.addEventListener('offline', () => {
  ensureOfflineBanner();
  offlineBanner.classList.add('visible');
});
window.addEventListener('online', () => {
  offlineBanner?.classList.remove('visible');
});

// Send anything logged while offline, as soon as there is a connection and
// again whenever the app comes back to the foreground — a phone regaining
// signal in a pocket never fires 'online'. Every queued write carries a
// client_id the server recognises, so firing this more often than necessary
// costs a wasted request and never a duplicate meal.
const runQueue = startQueue(() => currentProfile?.id ?? null, ({ sent, failed }) => {
  if (sent) {
    showToast(sent === 1 ? 'Synced the meal you logged offline' : `Synced ${sent} offline entries`, 'success');
    if (currentView) navigateTo(currentView, true);
  }
  // Said out loud rather than swallowed. A write that can never succeed —
  // the food was deleted, the day was rejected — has to be visible, or the
  // queue becomes a place meals quietly go missing.
  if (failed) {
    showToast(failed === 1 ? "One offline entry couldn't be saved" : `${failed} offline entries couldn't be saved`, 'error');
  }
});

// ─── Theme ───────────────────────────────────────────────────
// The <head> script in index.html already applied the stored theme before
// paint; these two only exist so Settings can read and change it. Everything
// visual hangs off the token block in style.css, so flipping one attribute is
// the whole switch — no re-render, no reload.
const THEME_KEY = 'plated_theme';
export function getTheme() {
  try { return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
}
export function setTheme(mode) {
  const light = mode === 'light';
  document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f6f5f9' : '#0d0d0f');
  try { localStorage.setItem(THEME_KEY, light ? 'light' : 'dark'); } catch {}
}

// ─── Accessibility (text size, weight, contrast, tap targets) ─
// Per profile, not per device: on a shared phone one person can run everything
// at 150% while the other stays at 100%. The scale is ALSO mirrored to
// localStorage — not as a second setting, but so the first paint after launch
// is already the right size instead of snapping from 100% a moment later. That
// flash is worst for exactly the person who needs the scale. Cleared on logout
// so the next person at the lock screen doesn't inherit it.
const SCALE_CACHE = 'plated_ui_scale';
const SCALES = ['100', '115', '130', '150'];

export function applyA11y(s = {}) {
  const r = document.documentElement;
  const scale = SCALES.includes(String(s.ui_scale)) ? String(s.ui_scale) : '100';
  r.style.setProperty('--ui-scale', String(Number(scale) / 100));
  r.setAttribute('data-bold',     s.bold_text     === '1' ? '1' : '0');
  r.setAttribute('data-contrast', s.high_contrast === '1' ? '1' : '0');
  r.setAttribute('data-targets',  s.big_targets   === '1' ? '1' : '0');
  try { localStorage.setItem(SCALE_CACHE, scale); } catch {}
}

function clearA11y() {
  const r = document.documentElement;
  r.style.removeProperty('--ui-scale');
  for (const a of ['data-bold', 'data-contrast', 'data-targets']) r.setAttribute(a, '0');
  try { localStorage.removeItem(SCALE_CACHE); } catch {}
}

// ─── Profiles / Auth ─────────────────────────────────────────
const TOKEN_KEY = 'plated_token';
// Who was last signed in on this device: id, name, accent. Enough to open the
// app while offline, when /api/auth/me cannot be reached to ask. localStorage
// rather than the IndexedDB cache because it has to be readable synchronously
// at boot, before we know whose cache to open — and it holds nothing the token
// sitting beside it doesn't already imply.
const LAST_PROFILE_KEY = 'plated_last_profile';
function saveLastProfile(p) {
  try {
    if (p) localStorage.setItem(LAST_PROFILE_KEY, JSON.stringify({ id: p.id, name: p.name, accent_color: p.accent_color, is_admin: p.is_admin }));
    else localStorage.removeItem(LAST_PROFILE_KEY);
  } catch { /* private mode */ }
}
function readLastProfile() {
  try { return JSON.parse(localStorage.getItem(LAST_PROFILE_KEY) || 'null'); } catch { return null; }
}
const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

export const ACCENTS = ['#c8b8ff', '#7ee7c7', '#ffb8d2', '#ffd98e', '#8ec5ff', '#ff9e7a'];

// Every accent above is picked to glow on near-black, so used as TEXT on a
// light background they're all but invisible. Wrapping them in color-mix with
// the --ink-mix token darkens them only in light mode (100% = unchanged in
// dark), which beats storing a second accent per profile.
// ponytail: if a profile ever wants a genuinely different colour per theme,
// that's a second column — this covers the case where it's the same hue.
export const accentInk = c => `color-mix(in srgb, ${c} var(--ink-mix), #000)`;

let currentProfile = null;
export function getProfile() { return currentProfile; }

// Keep api.js's notion of "who is this" in step with ours. The offline cache is
// keyed on it, so getting this wrong would mean one profile reading another's
// cached day on a shared phone — the whole reason that cache lives in the page
// and not in the service worker.
function setCurrentProfile(p) {
  currentProfile = p;
  setProfileId(p?.id ?? null);
  if (p) saveLastProfile(p);
}

function saveToken(t) {
  setToken(t);
  try { localStorage.setItem(TOKEN_KEY, t); } catch { /* private mode */ }
}
function clearToken() {
  setToken(null);
  // The accessibility settings go with the token, not just with a deliberate
  // logout. clearA11y used to be called only from logoutToLock, so a session
  // expiring — or another device signing this one out — dropped you at a lock
  // screen still wearing the previous profile's text scale, contrast and bold,
  // with the scale still mirrored in localStorage for the next cold launch. On
  // a shared phone that is the leak the comment on SCALE_CACHE set out to
  // close, and it said "cleared on logout" while meaning "cleared on one of
  // the three ways out".
  clearA11y();
  // The remembered profile goes with the token. Leaving it behind would let the
  // offline-boot path above walk straight back into an account that had just
  // been signed out of, on a phone the family shares.
  saveLastProfile(null);
  try { localStorage.removeItem(TOKEN_KEY); } catch {}
}

// Profile name pill at the top of every screen
export function renderProfileBar() {
  const bar = document.getElementById('profile-bar');
  if (!bar) return;
  if (!currentProfile) { bar.innerHTML = ''; return; }
  const c = currentProfile.accent_color || '#c8b8ff';
  // 1f/66 was a 12% fill behind a 40% border — on a phone, under the Dynamic
  // Island's black mass, the whole chip read as absent ("the name tag is kinda
  // gone"). It sits in the hardest place on the screen to see anything, so it
  // gets a fill you can actually find: 20% behind a 60% border.
  bar.innerHTML = `<span class="profile-pill" style="background:${c}33;color:${accentInk(c)};border-color:${c}99">${esc(currentProfile.name)}</span>`;
}

// Called by Settings after rename / colour change so the pill stays in sync
export function applyProfile(profile) {
  setCurrentProfile({ ...currentProfile, ...profile });
  renderProfileBar();
}

function showScreen(which) {
  // Close any open sheet before leaving the app. #sheet and #sheet-overlay are
  // siblings of #app, not children, so hiding #app does not hide them — and
  // since the lock screen dropped to z-index 150 (so it stops burying the
  // toasts and the passcode-recovery sheet) the sheet at 201 now paints OVER
  // it. Without this, a session that expires while a sheet is open — or
  // another device signing this one out — leaves the previous profile's meal
  // data sitting on top of a locked screen, with the numpad unreachable behind
  // the overlay. The lock screen is the one place where "still mounted" and
  // "still visible" stopped being the same thing.
  if (which !== 'app') hideSheet();
  document.getElementById('lock-screen').classList.toggle('hidden', which !== 'lock');
  document.getElementById('create-screen').classList.toggle('hidden', which !== 'create');
  document.getElementById('app').classList.toggle('hidden', which !== 'app');
}

async function enterApp(profile) {
  setCurrentProfile(profile);
  renderProfileBar();
  showScreen('app');
  renderUpdateBanner();          // held back while the lock screen was up
  await reloadProfilePrefs();
  currentView = null;
  navigateTo('today');
  runQueue();          // anything held from a previous session goes now
}

// Exported for Settings: end session / after deleting profile → back to lock
export function logoutToLock() {
  // Wipe this profile's cached reads and queued writes before forgetting who
  // they were. Logging out on a shared phone has to leave nothing readable
  // behind, and a queued write has no one to flush it under any more.
  const leaving = currentProfile?.id ?? null;
  if (leaving != null) clearProfile(leaving);
  clearToken();                 // which now clears the a11y settings too
  setCurrentProfile(null);
  renderProfileBar();
  showLock();
}

// ─── Lock screen (numpad login) ──────────────────────────────
let passcode = '';

function setDots(len, state = 'normal') {
  document.querySelectorAll('#lock-dots .dot').forEach((d, i) => {
    d.classList.remove('filled', 'error');
    if (i < len) d.classList.add(state === 'error' ? 'error' : 'filled');
  });
}
function shakeDots() {
  const dots = document.getElementById('lock-dots');
  dots.style.animation = 'none';
  dots.getBoundingClientRect();
  dots.style.animation = 'shake 300ms ease';
  setTimeout(() => { dots.style.animation = ''; }, 350);
}

function showLock() {
  passcode = '';
  setDots(0);
  document.getElementById('lock-subtitle').textContent = 'Enter your passcode';
  showScreen('lock');
}

// A forgotten 4-digit code used to mean the data was gone: nothing could reach
// pass_hash without already being logged in. This raises a reset request on the
// admin's Orbit dashboard, which is the same pipeline bug reports already use —
// public (it has to work from the lock screen), rate limited, and it queues
// offline. Deliberately does NOT confirm whether the name exists: an unlocked
// lock screen should not become a way to enumerate who has an account.
function openForgotPasscode() {
  showPrompt({
    title: 'Request a reset',
    label: 'Your profile name, and anything that identifies you',
    placeholder: 'e.g. Sam, the account I set up last Tuesday',
    cta: 'Send request',
    maxLength: 300,
  }, async text => {
    const detail = String(text || '').trim();
    if (!detail) return;
    try {
      await submitReport({
        type: 'passcode_reset',
        message: `Passcode reset requested: ${detail}`,
        context: { kind: 'passcode_reset', stated_name: detail, requested_at: new Date().toISOString() },
      });
      showToast("Sent. The admin will get in touch and can reset it for you.", 'success', { duration: 6000 });
    } catch {
      showToast("Saved: it'll send once you're back online.", 'info', { duration: 6000 });
    }
  });
}

async function submitLogin() {
  const code = passcode;
  try {
    const { token, profile } = await api.post('/api/auth/login', { passcode: code });
    saveToken(token);
    enterApp(profile);
  } catch (err) {
    // An unrecognised code used to drop you straight onto the "New profile"
    // screen with your typo already filled in. That reads as "your account is
    // gone, make another" — and tapping through it hands you a second, empty
    // profile while your real data sits behind the code you fat-fingered.
    // Wrong code now says so, and creating a profile stays a deliberate act via
    // the "+ New profile" button that is already right there on this screen.
    const sub = document.getElementById('lock-subtitle');
    // A lockout (429) looks identical to a wrong code otherwise — same shake,
    // no explanation — so say what happened rather than letting someone keep
    // retrying a code that's actually correct.
    sub.textContent = err.status === 429
      ? err.message
      : String(err.message).toLowerCase().includes('no profile')
        ? "That code isn't recognised: try again"
        : err.message;
    setDots(code.length, 'error');
    shakeDots();
    setTimeout(() => { passcode = ''; setDots(0); }, 500);
  }
}

function pushDigit(d) {
  if (passcode.length >= 4) return;
  passcode += d;
  setDots(passcode.length);
  if (passcode.length === 4) submitLogin();
}

function setupNumpad() {
  document.querySelectorAll('.numpad-key[data-digit]').forEach(btn =>
    btn.addEventListener('click', () => pushDigit(btn.dataset.digit)));
  document.getElementById('numpad-back').addEventListener('click', () => {
    passcode = passcode.slice(0, -1);
    setDots(passcode.length);
  });
  document.getElementById('lock-create-link').addEventListener('click', () => showCreate());
  document.getElementById('lock-forgot-link').addEventListener('click', openForgotPasscode);

  window.addEventListener('keydown', e => {
    if (document.getElementById('lock-screen').classList.contains('hidden')) return;
    if (/^\d$/.test(e.key)) pushDigit(e.key);
    else if (e.key === 'Backspace') { passcode = passcode.slice(0, -1); setDots(passcode.length); }
  });
}

// ─── Create-profile screen ───────────────────────────────────
let chosenAccent = ACCENTS[0];

function renderAccentPicker() {
  const row = document.getElementById('create-accents');
  row.innerHTML = ACCENTS.map(c =>
    `<button type="button" class="accent-swatch${c === chosenAccent ? ' selected' : ''}" data-color="${c}" style="background:${c}"></button>`
  ).join('');
  row.querySelectorAll('.accent-swatch').forEach(b =>
    b.addEventListener('click', () => { chosenAccent = b.dataset.color; renderAccentPicker(); }));
}

// No prefill parameter any more: its only caller was the failed-login handler,
// which used to seed this screen with the code you just got wrong.
function showCreate() {
  chosenAccent = ACCENTS[0];
  showScreen('create');
  document.getElementById('create-name').value = '';
  document.getElementById('create-code').value = '';
  renderAccentPicker();
  setTimeout(() => document.getElementById('create-name').focus(), 150);
}

function setupCreate() {
  document.getElementById('create-cancel').addEventListener('click', showLock);
  document.getElementById('create-submit').addEventListener('click', async () => {
    const name = document.getElementById('create-name').value.trim();
    const code = document.getElementById('create-code').value.trim();
    if (!name) { showToast('Enter a name', 'error'); return; }
    if (!/^\d{4}$/.test(code)) { showToast('Passcode must be 4 digits', 'error'); return; }
    const btn = document.getElementById('create-submit');
    btn.disabled = true; btn.textContent = 'Creating…';
    try {
      const { token, profile } = await api.post('/api/auth/profiles', { name, passcode: code, accent_color: chosenAccent });
      saveToken(token);
      enterApp(profile);
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = 'Create profile';
    }
  });
}

// ─── Init ────────────────────────────────────────────────────
onUnauthorized(() => { clearToken(); setCurrentProfile(null); renderProfileBar(); showLock(); });

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => navigateTo(btn.dataset.view, true));
});
setupNumpad();
setupCreate();
setupRefresh();
setupSheetSwipe();

// ─── Pull-to-refresh + auto refresh (Pat's note 06/12/2026) ──────────
// Meals land from elsewhere (I.O., Ironlog, another device) and the installed
// app stays open for days, so the screen went stale with no way to reload short
// of tapping the active tab. Two fixes, both just re-run navigateTo(view, true),
// the same re-render the offline queue already uses after a sync:
//   1. swipe down at the very top of a page, past the circle's line, let go
//   2. automatically: on coming back after a minute away, and every 5 minutes
//      while the app sits open untouched
// The rules (what counts as a pull, when auto is allowed) live in
// utils/refresh.js so they can be tested without a browser.

// Anything that a re-render would destroy or interrupt: a sheet mid-entry, a
// box being typed in, the lock screen, a food being dragged (log.js adds the
// ghost to <body> with the class entry-ghost while a food is in the air).
function refreshBusy() {
  if (!currentView) return true;                                         // locked
  if (document.getElementById('app').classList.contains('hidden')) return true;
  if (!document.getElementById('sheet').classList.contains('hidden')) return true;
  const a = document.activeElement;
  if (a && a.matches?.('input, textarea, select, [contenteditable]')) return true;
  if (document.querySelector('.entry-ghost')) return true;
  return false;
}

function refreshView() {
  runQueue();                         // send anything waiting first, harmless if empty
  navigateTo(currentView, true);
}

function setupRefresh() {
  const container = document.getElementById('view-container');

  // The circle. Fixed on <body> (outside the zoomed container), so it scales by
  // hand with --ui-scale like the other fixed elements (see CLAUDE.md).
  const ring = document.createElement('div');
  ring.className = 'pull-ring';
  ring.setAttribute('aria-hidden', 'true');
  ring.innerHTML = '<svg viewBox="0 0 24 24" fill="none"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  document.body.appendChild(ring);

  let start = null;      // { x, y, t, scrollTop } for the current finger
  let pulling = false;   // latched once the touch is decided to be a pull
  let offset = 0;

  const draw = () => {
    const top = container.getBoundingClientRect().top;
    ring.style.top = `${top}px`;
    ring.style.transform = `translate(-50%, ${offset - 44}px) rotate(${offset * 3}deg)`;
    ring.style.opacity = String(Math.min(1, offset / PULL_TRIGGER));
    ring.classList.toggle('ready', offset >= PULL_TRIGGER);
  };
  const reset = () => {
    pulling = false; offset = 0;
    ring.classList.remove('ready', 'spin', 'dragging');
    ring.style.opacity = '0';
    ring.style.transform = 'translate(-50%, -44px)';
  };

  container.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || refreshBusy()) { start = null; return; }
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, t: Date.now(), scrollTop: container.scrollTop };
    pulling = false;
  }, { passive: true });

  container.addEventListener('touchmove', e => {
    if (!start) return;
    const t = e.touches[0];
    const dx = t.clientX - start.x, dy = t.clientY - start.y;
    if (!pulling) {
      // Decide once. Anything that isn't a pull (a scroll, a held food) stops
      // asking for the rest of this touch.
      if (isPullStart({ startScrollTop: start.scrollTop, dx, dy, elapsedMs: Date.now() - start.t })) {
        pulling = true;
        ring.classList.add('dragging');
      } else if (Math.abs(dx) > 10 || Math.abs(dy) > 10 || Date.now() - start.t >= 200) {
        start = null; return;
      } else return;
    }
    offset = pullOffset(dy);
    draw();
  }, { passive: true });

  const end = () => {
    if (pulling && offset >= PULL_TRIGGER && !refreshBusy()) {
      ring.classList.remove('dragging');
      ring.classList.add('spin');
      offset = PULL_TRIGGER; draw();
      refreshView();
      setTimeout(reset, 700);          // long enough to see it happen
    } else if (pulling) {
      reset();
    }
    start = null;
  };
  container.addEventListener('touchend', end, { passive: true });
  container.addEventListener('touchcancel', () => { reset(); start = null; }, { passive: true });
  reset();

  // Auto refresh. "Idle" = no touch, scroll, key or click for IDLE_FOR_MS.
  let lastActive = Date.now();
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    document.addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true, capture: true });
  }
  container.addEventListener('scroll', () => { lastActive = Date.now(); }, { passive: true });

  let hiddenAt = null;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    const hiddenMs = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    if (shouldAutoRefresh({ reason: 'return', busy: refreshBusy(), hiddenMs })) refreshView();
  });

  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!shouldAutoRefresh({ reason: 'timer', busy: refreshBusy(), idleMs: Date.now() - lastActive })) return;
    // Keep the reader's place: the view re-renders from scratch, and its data
    // arrives a moment later, so put the scroll back twice.
    const y = container.scrollTop;
    refreshView();
    lastActive = Date.now();           // count the reload itself as activity
    if (y > 0) for (const ms of [300, 900]) setTimeout(() => { container.scrollTop = y; }, ms);
  }, TIMER_EVERY_MS);
}

// Boot: resume an existing session, else show the lock screen
(async () => {
  try {
    const stored = localStorage.getItem(TOKEN_KEY);
    if (stored) {
      setToken(stored);
      const profile = await api.get('/api/auth/me');  // throws on expired/invalid
      await enterApp(profile);
      return;
    }
  } catch (err) {
    // Only wipe the stored token on an actual auth rejection (api.js throws
    // this exact message on a 401). A network failure here just means
    // "offline right now" — clearing the token on that would force someone
    // who opens the app with no signal to re-enter their passcode once back
    // online, even though their session was never actually invalid.
    if (err.message === 'Session expired') clearToken();
    // ...and if we ARE just offline, go in anyway. Keeping the token but still
    // showing the lock screen was the worst of both: a day's meals sitting
    // cached on the device, a valid session in hand, and a passcode prompt that
    // could not be satisfied because checking it needs the server. Offline
    // reads exist precisely for this moment and were unreachable.
    //
    // Optimistic, not a bypass: nothing here trusts the client. The token is
    // still sent on every request and still rejected server-side if it is bad —
    // onUnauthorized bounces straight back to lock the moment a real reply
    // says so. The passcode was never the thing being verified offline; the
    // stored session token is, and only the server can do that.
    // .unreachable as well as .offline. unreachableError (api.js) is what a
    // proxy 502/503/504 becomes — i.e. a Railway redeploy — and this was the
    // ONE place in the app that didn't treat the two the same way (api.js,
    // writeQueue.js and log.js all check both). So opening the app during a
    // deploy fell through to the lock screen with a perfectly valid token and
    // a full day cached on the device, and the passcode could not be checked
    // because checking it needs the server. Locked out for the length of the
    // deploy, which is exactly the window this offline path was built for.
    else if ((err.offline || err.unreachable) && localStorage.getItem(TOKEN_KEY)) {
      const last = readLastProfile();
      if (last) { await enterApp(last); return; }
    }
  }

  try {
    const { hasProfiles } = await api.get('/api/auth/status');
    if (hasProfiles) showLock();
    else showCreate();            // first run — go straight to create
  } catch {
    showLock();
  }
})();

// Load energy unit preference once logged in (called by settings view on save too)
// One settings fetch at login, feeding both the energy unit and the
// accessibility attributes. Settings re-applies these itself on change, so this
// only has to be right at entry.
export async function reloadProfilePrefs() {
  try {
    // getCached, so an offline launch keeps the unit and the accessibility
    // settings it had. Falling back to defaults would silently flip a kJ user
    // to kcal and drop the text scale and contrast — for the person those
    // settings exist for, at the exact moment they can least afford it.
    const { data: s } = await api.getCached('/api/settings');
    setEnergyUnit(s.energy_unit || 'kcal');
    applyA11y(s);
    syncTimezone(s.timezone);
  } catch { /* no cached copy either — use defaults */ }
}

// The server derives "today" for a few things it can't get from the client:
// the Trends window anchor, the IronLog import's calendar day. That used to be
// one hardcoded zone for everybody, which is fine until the second person lives
// somewhere else — then their day rolls over hours early or late, and IronLog
// weigh-ins land on the wrong date. This tells the server where this profile
// actually is. Fire-and-forget: a failure just means the server keeps using the
// zone it already had.
function syncTimezone(stored) {
  let tz;
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return; }
  if (!tz || tz === stored) return;
  api.patch('/api/settings', { timezone: tz }).catch(() => {});
}

// Shake animation for the passcode dots
const _shakeStyle = document.createElement('style');
_shakeStyle.textContent = `@keyframes shake {0%,100%{transform:translateX(0)}20%{transform:translateX(-8px)}40%{transform:translateX(8px)}60%{transform:translateX(-6px)}80%{transform:translateX(6px)}}`;
document.head.appendChild(_shakeStyle);
