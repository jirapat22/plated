import { api }                        from '../api.js';
import { showToast, showSheet, hideSheet, showPrompt, showConfirm, getProfile, applyProfile, logoutToLock, ACCENTS, getTheme, setTheme, applyA11y } from '../app.js';
import { setEnergyUnit, fmtE, unitLabel, toKcal } from '../utils/energy.js';
import { submitReport }              from '../utils/bugReport.js';
import { parsePhaseSettings, phaseCalorieGoal } from '../utils/phase.js';
import { localDate }                 from '../utils/date.js';
import { estimateTdee, ACTIVITY, outOfRange } from '../utils/stats.js';

const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

// Every energy value is STORED in kcal, whatever unit is on display. This whole
// section used to hardcode "kcal" on its labels — including the boxes directly
// under the kcal/kJ toggle — so a kJ user read kJ everywhere else in the app and
// then had to type kcal here. These convert on the way in and back out, so the
// toggle governs the inputs too.
const ENERGY_KEYS = new Set(['calorie_goal', 'tdee', 'cut_deficit', 'bulk_surplus']);
const eIn  = v => (v == null || v === '' ? '' : fmtE(v));
const eOut = v => { const n = parseFloat(v); return Number.isFinite(n) ? String(toKcal(n)) : ''; };
// Reads an energy input's current value back as kcal.
const eRead = el => (el ? parseFloat(eOut(el.value)) : NaN);

// Which way round this profile's workouts count, in words.
//
// tdee_includes_workouts decides whether a training day raises what you may
// eat, and it is worth several hundred kcal a day — but it is not set in
// Plated. It arrives from IronLog's own profile on sync, and until now it
// appeared nowhere on this screen at all: the only trace of it was one word on
// Today's Workout ring ("burned" vs "already counted"), on days you trained.
// A number that size deciding itself out of sight is how someone eats 300 over
// every training day for a month with the app agreeing the whole time.
//
// Read-only on purpose. The value syncs FROM IronLog, so a switch here would be
// overwritten on the next sync unless "manual wins" were built too — two
// sources of truth for a figure that changes what you eat. Fix it at the
// source: the activity level in IronLog.
function ironlogModeNote(s) {
  if (!String(s.ironlog_api_url || '').trim()) return '';   // nothing connected yet
  const flag = s.tdee_includes_workouts;
  const [tone, body] = flag === '1'
    ? ['var(--text-muted)', `Your IronLog activity level <strong>already includes training</strong>, so a
       workout is shown but not added: your eat target stays at your daily goal. To have sessions earn
       food back, set a baseline activity level in IronLog (what you burn on a non-training day).`]
    : flag === '0'
      ? ['var(--text-muted)', `Your IronLog activity level is a <strong>baseline without training</strong>,
         so each workout is added on top of your goal and raises your eat target for the day.`]
      : ['var(--text-faint)', `Not synced yet: once IronLog answers, this says whether your workouts add to
         your daily target or are already inside it.`];
  return `<div style="margin-top:10px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--surface-2);
    border:1px solid var(--border);font-size:11px;line-height:1.5;color:${tone}">${body}</div>`;
}

export function renderSettings(container) {
  // Scope for the calm redesign's Settings rules in style.css.
  container.classList.add('settings-view');
  container.innerHTML = `
    <div class="today-header"><div class="today-date">Settings</div></div>
    <div id="settings-body" style="padding:0 16px">
      <div class="skeleton skel-line" style="height:200px;border-radius:14px"></div>
    </div>
  `;

  async function load() {
    try {
      const settings = await api.get('/api/settings');
      render(settings);
    } catch (err) {
      const el = document.getElementById('settings-body');   // may be gone if tab switched
      if (el) el.innerHTML =
        `<div class="empty-state"><div class="empty-text">${esc(err.message)}</div></div>`;
    }
  }

  function render(s) {
    const body = document.getElementById('settings-body');
    if (!body) return;   // view torn down before render

    const prof = getProfile() || { name: '', accent_color: ACCENTS[0] };
    // Calm redesign (20/11/2026): the ten sections are grouped under three
    // small headers (You / Goals / App) so the list scans in chunks, and each
    // section's emoji sits in an icon tile. Sections and their contents are
    // unchanged.
    body.innerHTML = `
      <div class="calm-head"><h2>You</h2></div>
      <!-- Profile — collapsed like every other section. Settings opens as a
           list of headings you scan, not a wall you scroll past. -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="8" r="4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Profile</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <label class="form-label">Display name</label>
          <input class="input" id="pf-name" value="${esc(prof.name)}" maxlength="24" style="margin-bottom:12px"/>
          <label class="form-label">Accent colour</label>
          <div class="accent-row" id="pf-accents" style="margin-bottom:14px">
            ${ACCENTS.map(c => `<button type="button" class="accent-swatch${c === prof.accent_color ? ' selected' : ''}" data-color="${c}" style="background:${c}"></button>`).join('')}
          </div>
          <button class="btn btn-primary btn-full" id="pf-save" style="margin-bottom:8px">Save profile</button>
          <div style="display:flex;gap:8px">
            <button class="btn btn-secondary" id="pf-passcode" style="flex:1">Change passcode</button>
            <button class="btn btn-secondary" id="pf-logout" style="flex:1">Log out</button>
          </div>
          <button class="btn btn-secondary btn-full" id="pf-logout-others" style="margin-top:8px;font-size:13px">Sign out other devices</button>
          <div style="font-size:11px;color:var(--text-faint);margin-top:6px;line-height:1.5">
            A login lasts 30 days. If someone learned your code, changing it now also
            ends every other session, or use this to drop them without changing it.
          </div>
          <div class="label" style="margin-top:14px">Signed in on</div>
          <div id="pf-sessions" style="margin-top:6px"></div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:8px;line-height:1.5">
            Your days start and end in <strong>${esc(s.timezone || 'Pacific/Auckland')}</strong>,
            detected from this device. Shown because a wrong zone here is invisible
            until a meal lands on the wrong date.
          </div>
          <button class="btn btn-danger btn-full" id="pf-delete" style="margin-top:8px;font-size:13px">Delete this profile</button>
        </div>
      </div>

      <!-- Appearance. Theme is device-local and never saved to the profile;
           size and the three switches below are per profile, so a shared phone
           can be large for one person and normal for the other. -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/></svg></span>Appearance</span><span class="sec-chevron">▾</span></div>
        <div class="settings-row">
          <span class="settings-row-label">Theme</span>
          <div style="display:flex;gap:6px" id="theme-switch">
            ${themeBtn('dark',  '🌙 Dark')}
            ${themeBtn('light', '☀️ Light')}
          </div>
        </div>
        <div style="padding:0 16px 12px;font-size:11px;color:var(--text-faint);line-height:1.5">
          Theme is saved on this device and survives logging out. Everything below
          follows your profile instead.
        </div>

        <div style="padding:0 16px 14px">
          <label class="form-label">Text &amp; button size</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center" id="scale-switch">
            ${scaleBtn('100', 'Normal',  s)}
            ${scaleBtn('115', 'Large',   s)}
            ${scaleBtn('130', 'Larger',  s)}
            ${scaleBtn('150', 'Largest', s)}
          </div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:8px;line-height:1.5">
            Grows text, buttons and rows together, so nothing crowds or clips.
            Bigger sizes fit less on screen: you'll scroll more.
          </div>
        </div>

        ${a11yRow('bold_text',     'Bolder text',        'Thickens the lighter text.', s)}
        ${a11yRow('high_contrast', 'Stronger contrast',  'Brightens the dimmed grey text.', s)}
        ${a11yRow('big_targets',   'Bigger tap targets', 'Pads small buttons out to a fingertip. Helps unsteady hands too.', s)}
      </div>

      <!-- Connections -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Connections</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.5">
            Connect with someone to view their Today and History from the History tab. Weight and Trends stay private either way. Share your code with them, or enter theirs below.
          </div>
          <label class="form-label">Your code</label>
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:14px">
            <div id="conn-my-code" class="input" style="flex:1;font-weight:700;letter-spacing:.1em;text-align:center;display:flex;align-items:center;justify-content:center">…</div>
            <button class="btn btn-secondary" id="conn-regen" title="Get a new code" style="height:40px;padding:0 12px">⟳</button>
          </div>
          <label class="form-label">Enter someone's code</label>
          <div style="display:flex;gap:8px;margin-bottom:16px">
            <input class="input" id="conn-code-input" placeholder="e.g. K7M3QX9P" maxlength="8" style="flex:1;text-transform:uppercase" />
            <button class="btn btn-primary" id="conn-connect-btn" style="height:40px;padding:0 16px;white-space:nowrap">Connect</button>
          </div>
          <div id="conn-list"><div style="font-size:12px;color:var(--text-faint)">Loading…</div></div>
        </div>
      </div>

      ${prof.is_admin ? `
      <!-- Admin -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6l7-3Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Admin · Profiles</span><span class="sec-chevron">▾</span></div>
        <div style="padding:8px 16px 14px" id="admin-list">
          <div class="skeleton skel-line" style="margin:8px 0"></div>
        </div>
      </div>` : ''}

      <div class="calm-head"><h2>Goals</h2></div>
      <!-- Phase Selector -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/></svg></span>Goal Phase</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <!-- 1. Maintenance / TDEE — the basis everything is derived from -->
          <label class="form-label">① Maintenance (TDEE)</label>
          <div style="font-size:11px;color:var(--text-faint);margin:2px 0 6px">Energy you burn per day. Synced from IronLog, or set it manually.</div>
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
            <input class="input settings-row-input" type="text" inputmode="decimal" value="${eIn(s.tdee)}"
              data-key="tdee" placeholder="${unitLabel() === 'kJ' ? 'e.g. 11300' : 'e.g. 2700'}" style="height:40px;flex:1 1 0;width:auto;min-width:0" />
            <span style="font-size:12px;color:var(--text-muted)">${unitLabel()}</span>
            <button class="btn btn-secondary" id="manual-tdee-apply" style="height:40px;padding:0 14px;font-size:13px">Apply</button>
          </div>
          ${(() => {
            const held = daysHoldingTdee(s);
            if (held == null) return '';
            const thin = held < 28;
            // "N days of data behind this figure" read as "you have no data",
            // which isn't the claim — the weight history can be years deep. What
            // is thin is how much of Trends' 28-day window was spent eating at
            // THIS goal. Say that instead.
            return `<div style="font-size:11px;margin:-2px 0 8px;color:${thin ? 'var(--warning)' : 'var(--text-faint)'}">
              Set ${held === 0 ? 'today' : `${held} day${held === 1 ? '' : 's'} ago`}${thin ? `: Trends' 28-day window is still mostly your previous goal` : ''}
            </div>`;
          })()}
          <div style="display:flex;gap:8px;margin-bottom:4px">
            <button class="btn btn-secondary" id="tdee-estimate" style="height:auto;min-height:36px;padding-top:6px;padding-bottom:6px;line-height:1.2;font-size:12px;flex:1">🧮 Not sure? Estimate it</button>
            <button class="btn btn-secondary" id="ironlog-sync" style="height:auto;min-height:36px;padding-top:6px;padding-bottom:6px;line-height:1.2;font-size:12px;flex:1">⟳ Sync from IronLog</button>
          </div>
          <div id="tdee-sync-status" style="font-size:11px;color:var(--text-muted);margin-bottom:16px"></div>

          <!-- 2. Phase -->
          <label class="form-label">② Phase</label>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:6px 0 16px">
            ${phaseBtn('cut',      '🔻 Cut',      s.phase)}
            ${phaseBtn('maintain', '⚖️ Maintain', s.phase)}
            ${phaseBtn('bulk',     '📈 Bulk',     s.phase)}
          </div>

          <!-- 3. Adjustment -->
          <label class="form-label">③ Adjustment</label>
          <div class="form-row" style="margin:6px 0 8px">
            ${goalRow('cut_deficit',  'Cut deficit',   eIn(s.cut_deficit),  unitLabel(), true)}
            ${goalRow('bulk_surplus', 'Bulk surplus',  eIn(s.bulk_surplus), unitLabel(), true)}
          </div>
          <div id="rate-row" style="margin-bottom:16px"></div>

          <!-- 4. Resulting daily calorie goal -->
          <div id="phase-goal" class="phase-goal">${goalResult(s)}</div>

          <!-- 5. Target weight — powers the Trends verdict ETA -->
          <label class="form-label" style="margin-top:16px;display:block">④ Target weight <span style="font-weight:400;color:var(--text-faint)">(optional)</span></label>
          <div style="display:flex;gap:8px;align-items:center;margin-top:6px">
            <input class="input settings-row-input" type="text" inputmode="decimal" value="${s.target_weight_kg || ''}"
              data-key="target_weight_kg" placeholder="e.g. 75" style="height:40px;flex:1;width:auto" />
            <span style="font-size:12px;color:var(--text-muted)">kg</span>
          </div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:4px">Used on Trends to project when you'll get there.</div>
        </div>
      </div>

      <!-- Goals -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M4 7h9M17 7h3M4 17h3M11 17h9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="15" cy="7" r="2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="9" cy="17" r="2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Daily Goals</span><span class="sec-chevron">▾</span></div>
        <div class="settings-row">
          <span class="settings-row-label">Energy unit</span>
          <div style="display:flex;gap:6px">
            <button class="unit-btn${s.energy_unit !== 'kj' ? ' active' : ''}" data-unit="kcal"
              style="height:34px;padding:0 14px;border-radius:var(--radius-full);font-size:13px;font-weight:700;border:1.5px solid ${s.energy_unit !== 'kj' ? 'var(--accent)' : 'var(--border)'};background:${s.energy_unit !== 'kj' ? 'var(--accent-dim)' : 'var(--surface-2)'};color:${s.energy_unit !== 'kj' ? 'var(--accent)' : 'var(--text-muted)'}">
              kcal
            </button>
            <button class="unit-btn${s.energy_unit === 'kj' ? ' active' : ''}" data-unit="kj"
              style="height:34px;padding:0 14px;border-radius:var(--radius-full);font-size:13px;font-weight:700;border:1.5px solid ${s.energy_unit === 'kj' ? 'var(--accent)' : 'var(--border)'};background:${s.energy_unit === 'kj' ? 'var(--accent-dim)' : 'var(--surface-2)'};color:${s.energy_unit === 'kj' ? 'var(--accent)' : 'var(--text-muted)'}">
              kJ
            </button>
          </div>
        </div>
        ${(() => {
          // Two controls used to own calorie_goal: this field, and refreshGoal()
          // in Goal Phase, which recomputes from TDEE + phase and PATCHes over
          // whatever you typed here on the next deficit or phase change. Type
          // 1800, nudge the deficit, watch it silently become 2176.
          // Locked only when the phase math can actually produce a number —
          // without a TDEE, phaseCalorieGoal returns null, refreshGoal is a
          // no-op, and typing a goal straight in is the only way to set one.
          const { tdee, phase, deficit, surplus } = parsePhaseSettings(s);
          const owned = phaseCalorieGoal(tdee, phase, deficit, surplus) != null;
          return goalRow('calorie_goal', 'Energy', eIn(s.calorie_goal), unitLabel(), false, owned);
        })()}
        <div id="msplit-box"></div>
        ${goalRow('protein_goal',      'Protein',       s.protein_goal,      'g', false, s.macro_mode === 'gkg')}
        ${/* The floor under the protein aim: always typed, even in g/kg mode,
             because it's a line you choose rather than a formula. Blank = none. */
          goalRow('protein_min', 'Protein minimum', s.protein_min, 'g')}
        ${goalRow('carb_goal',         'Carbs',         s.carb_goal,         'g', false, s.macro_mode === 'gkg')}
        ${goalRow('fat_goal',          'Fat',           s.fat_goal,          'g', false, s.macro_mode === 'gkg')}
        ${goalRow('fiber_goal',        'Fiber',         s.fiber_goal,        'g')}
        <div class="settings-row" style="align-items:flex-start;gap:12px">
          <span class="settings-row-label" style="display:block">Weekly calorie budget
            <span style="display:block;font-size:11px;font-weight:400;color:var(--text-faint);margin-top:2px;line-height:1.4">Shows your goal × 7 on Today (Mon–Sun), so a big night out can be planned around.</span>
          </span>
          <button class="seg-btn pref-btn${s.week_budget === '1' ? ' active' : ''}" data-pref="week_budget" style="flex-shrink:0">${s.week_budget === '1' ? 'On' : 'Off'}</button>
        </div>
        <div style="padding:10px 16px 14px;font-size:11px;color:var(--text-muted)">${[
          // A locked field with no signpost is just a field that stopped working.
          // Energy is still reachable to any value you like — it's TDEE minus
          // your deficit, so the deficit box sets it — but you have to be told
          // that, or "greyed out" reads as "broken".
          (() => {
            const { tdee, phase, deficit, surplus } = parsePhaseSettings(s);
            return phaseCalorieGoal(tdee, phase, deficit, surplus) != null
              ? 'Energy is worked out in Goal Phase above: change your TDEE or your deficit to move it.' : '';
          })(),
          s.macro_mode === 'gkg'
            ? 'Protein, carbs and fat come from your g/kg split above: they follow your weigh-ins, so they aren’t typed here. Fiber is yours to set.'
            : 'These update automatically when you sync from IronLog.',
        ].filter(Boolean).join(' ')}</div>
      </div>

      <!-- IronLog -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M13 2 5 14h6l-1 8 9-12h-6l1-8Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>IronLog Integration</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:10px;line-height:1.5">
            Connecting IronLog pulls your workout burn, bodyweight and goals into Plated.
            Whether a workout is <em>added on top</em> of your daily target depends on your
            IronLog activity level: see below. Optional: everything else works without it.<br><br>
            <strong>How to connect:</strong> in IronLog, go to <em>Settings → API Key</em>, tap Copy, then paste it below.
            The URL is your IronLog web address (e.g. https://ironlog-production-….up.railway.app). Each person uses their own IronLog key.
          </div>
          <label class="form-label">IronLog API URL</label>
          <input class="input" id="ironlog-url" value="${s.ironlog_api_url || ''}" placeholder="https://ironlog.railway.app" style="margin-bottom:10px"/>
          <label class="form-label">IronLog API Key</label>
          <input class="input" id="ironlog-key" type="password" autocomplete="off" value="${esc(s.ironlog_api_key || '')}" placeholder="paste API key" style="margin-bottom:10px"/>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary" id="ironlog-save" style="flex:1;min-width:100px">Save</button>
            <button class="btn btn-secondary" id="ironlog-test" style="flex:1;min-width:100px">Test</button>
          </div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:6px">Pulling fresh goals from IronLog happens in Goal Phase above (① Maintenance).</div>
          ${ironlogModeNote(s)}
          <div id="ironlog-status" style="margin-top:10px;font-size:12px;color:var(--text-muted);user-select:text;-webkit-user-select:text"></div>
        </div>
      </div>

      <div class="calm-head"><h2>App</h2></div>
      <!-- Ideas & Bugs — report to the team dashboard -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0 0 12 3Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Ideas &amp; Bugs</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.5">
            Report a bug or share an idea: sent to the team dashboard.
          </div>
          <div class="search-tabs" id="fb-type" style="padding:0;margin-bottom:10px">
            <button class="search-tab active" data-fb="bug_report">🐞 Bug</button>
            <button class="search-tab" data-fb="idea">💡 Idea</button>
          </div>
          <textarea class="input" id="fb-text" rows="3" placeholder="Describe the bug or idea…" style="margin-bottom:10px;resize:vertical"></textarea>
          <button class="btn btn-primary btn-full" id="fb-send">Send</button>
          <div id="fb-status" style="margin-top:8px;font-size:12px;color:var(--text-muted)"></div>
        </div>
      </div>

      <!-- Export -->
      <div class="card sec collapsed" style="margin-bottom:12px;padding:0">
        <div class="sec-head"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Data &amp; Export</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <!-- Two of these used to read as the same offer: "report" and "export"
               both sound like "get my data out", and nothing said which file the
               third one eats. The hint line is the whole point — the label says
               what it is, the hint says who it is for. Left-aligned because a
               centred two-line button reads as one wrapped sentence.
               .btn-label is a separate span so the in-flight "Restoring…" text
               can replace the label without wiping the hint under it. -->
          ${dataBtn('open-report',   '📋', 'Nutrition report',   'a document to read or share')}
          ${dataBtn('export-json',   '📦', 'Full backup (JSON)', 'everything, for restoring later')}
          ${dataBtn('import-backup', '📥', 'Restore from a backup', 'needs the JSON file above')}
          <input type="file" id="import-file" accept="application/json" style="display:none">
        </div>
      </div>

      <!-- Danger zone -->
      <div class="card sec collapsed" style="margin-bottom:20px;padding:0;border-color:rgba(255,107,107,.3)">
        <div class="sec-head danger"><span class="sec-title"><span class="sec-ic" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 4l9 16H3L12 4Z M12 10v4M12 17v.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Danger Zone</span><span class="sec-chevron">▾</span></div>
        <div style="padding:14px 16px">
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.5">
            Permanently deletes all logged meals, weight entries, and meal-prep batches. Your food database and goal settings are kept.
          </div>
          <button class="btn btn-danger btn-full" id="reset-data-btn">🗑 Clear all logged data</button>
        </div>
      </div>
    `;

    // Collapsible sections — tap a header to expand/collapse
    body.querySelectorAll('.sec-head').forEach(h =>
      h.addEventListener('click', () => h.closest('.card').classList.toggle('collapsed')));

    // ── Profile ──────────────────────────────────────────────
    let pfAccent = prof.accent_color || ACCENTS[0];
    body.querySelectorAll('#pf-accents .accent-swatch').forEach(b => {
      b.addEventListener('click', () => {
        pfAccent = b.dataset.color;
        body.querySelectorAll('#pf-accents .accent-swatch').forEach(x =>
          x.classList.toggle('selected', x === b));
      });
    });

    document.getElementById('pf-save').addEventListener('click', async () => {
      const name = document.getElementById('pf-name').value.trim();
      if (!name) { showToast('Name cannot be empty', 'error'); return; }
      try {
        const updated = await api.patch('/api/auth/me', { name, accent_color: pfAccent });
        applyProfile(updated);
        showToast('Profile saved', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('pf-passcode').addEventListener('click', () => {
      showPrompt({
        title: 'Change passcode', label: 'New 4-digit passcode',
        placeholder: '••••', inputMode: 'numeric', maxLength: 4, cta: 'Update',
      }, async code => {
        if (!/^\d{4}$/.test(code)) throw new Error('Passcode must be 4 digits');
        const r = await api.post('/api/auth/me/passcode', { newPasscode: code });
        showToast(r.signed_out
          ? `Passcode updated · ${r.signed_out} other device${r.signed_out === 1 ? '' : 's'} signed out`
          : 'Passcode updated', 'success', { duration: 5000 });
      });
    });

    document.getElementById('pf-logout-others').addEventListener('click', async () => {
      try {
        const r = await api.post('/api/auth/logout-others', {});
        showToast(r.signed_out
          ? `${r.signed_out} other device${r.signed_out === 1 ? '' : 's'} signed out`
          : 'No other devices were signed in', 'success', { duration: 5000 });
        loadSessions();
      } catch (err) { showToast(err.message, 'error'); }
    });

    loadSessions();

    document.getElementById('pf-logout').addEventListener('click', async () => {
      try { await api.post('/api/auth/logout'); } catch { /* ignore */ }
      logoutToLock();
    });

    document.getElementById('pf-delete').addEventListener('click', async () => {
      if (!await showConfirm({
        title: 'Delete this profile?',
        body: 'Everything goes: meals, weight, goals, batches, leftovers and presets.\nThis cannot be undone.',
        cta: 'Continue', danger: true,
      })) return;
      // showPrompt, not window.prompt. app.js built the themed one because an
      // installed PWA renders the system dialog as a bare box — "and on iOS can
      // be suppressed entirely". A suppressed prompt returns null, null is not
      // 'DELETE', so on a phone where that happens this button silently did
      // nothing, every time, and the feature was simply unreachable. It fails
      // in the safe direction, which is exactly why nobody would report it as
      // a bug rather than as "the button doesn't work".
      // Throwing from onSave keeps the sheet open with the message, so a typo
      // is correctable instead of sending you back through the confirm.
      showPrompt({
        title: 'Delete this profile?',
        label: 'Type DELETE to confirm',
        placeholder: 'DELETE',
        cta: 'Delete for good',
      }, async typed => {
        if (typed !== 'DELETE') throw new Error('Type DELETE exactly, in capitals');
        await api.delete('/api/auth/me');
        showToast('Profile deleted', 'success');
        logoutToLock();
      });
    });

    // ── Connections: view someone's Today/History via a shared code ──
    async function loadMyCode() {
      const el = document.getElementById('conn-my-code');
      if (!el) return;
      try {
        const { connect_code } = await api.get('/api/connections/code');
        el.textContent = connect_code;
      } catch { el.textContent = '–'; }
    }
    loadMyCode();

    document.getElementById('conn-regen').addEventListener('click', async () => {
      if (!await showConfirm({
        title: 'Get a new connect code?',
        body: "Anyone with your old code won't be able to connect with it any more. Existing connections are unaffected.",
        cta: 'New code',
      })) return;
      try {
        const { connect_code } = await api.post('/api/connections/code/regenerate');
        document.getElementById('conn-my-code').textContent = connect_code;
        showToast('New code generated', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });

    document.getElementById('conn-connect-btn').addEventListener('click', async () => {
      const input = document.getElementById('conn-code-input');
      const code = input.value.trim();
      if (!code) return;
      try {
        const connected = await api.post('/api/connections', { code });
        input.value = '';
        showToast(`Connected with ${connected.name}`, 'success');
        loadConnections();
      } catch (err) { showToast(err.message, 'error'); }
    });

    async function loadConnections() {
      const box = document.getElementById('conn-list');
      if (!box) return;
      try {
        const conns = await api.get('/api/connections');
        box.innerHTML = conns.length ? conns.map(p => `
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border-soft)">
            <span style="display:flex;align-items:center;gap:8px">
              <span style="width:10px;height:10px;border-radius:50%;background:${p.accent_color}"></span>
              <span style="font-size:14px">${esc(p.name)}</span>
            </span>
            <button class="btn btn-secondary conn-disconnect" data-id="${p.id}" data-name="${esc(p.name)}"
              style="height:32px;padding:0 12px;font-size:12px">Disconnect</button>
          </div>
        `).join('') : `<div style="font-size:12px;color:var(--text-faint)">No connections yet</div>`;
        box.querySelectorAll('.conn-disconnect').forEach(btn => {
          btn.addEventListener('click', async () => {
            if (!await showConfirm({ title: `Disconnect from ${btn.dataset.name}?`,
              body: "You will each stop seeing the other's days. Nothing logged is affected.",
              cta: 'Disconnect', danger: true })) return;
            try {
              await api.delete(`/api/connections/${btn.dataset.id}`);
              loadConnections();
            } catch (err) { showToast(err.message, 'error'); }
          });
        });
      } catch (err) {
        box.innerHTML = `<div style="font-size:12px;color:var(--error)">${esc(err.message)}</div>`;
      }
    }
    loadConnections();

    // ── Admin: grant/revoke admin per profile ────────────────
    if (prof.is_admin) loadAdminList();
    async function loadAdminList() {
      const box = document.getElementById('admin-list');
      if (!box) return;
      try {
        const [profiles, requests] = await Promise.all([
          api.get('/api/auth/admin/profiles'),
          api.get('/api/auth/admin/reset-requests').catch(() => []),
        ]);
        // Lock-screen "Forgot passcode?" submissions, straight from Plated's own
        // bug_reports table — Orbit gets a copy, but you don't need it to act.
        // Names are typed by whoever submitted the form, so escape and mark them.
        box.innerHTML = (requests.length ? `
          <div style="border:1px solid rgba(249,115,22,.35);background:rgba(249,115,22,.07);border-radius:var(--radius-sm);padding:10px 12px;margin-bottom:12px">
            <div class="label" style="color:var(--warning);margin-bottom:6px">${requests.length} passcode request${requests.length === 1 ? '' : 's'} · last 14 days</div>
            ${requests.map(r => `
              <div style="font-size:12px;color:var(--text-muted);padding:4px 0;line-height:1.5">
                <span style="color:var(--text)">“${esc(r.stated_name || r.message)}”</span>
                <span style="color:var(--text-faint)"> · ${esc((r.created_at || '').slice(0, 10))}</span>
              </div>`).join('')}
            <div style="font-size:10px;color:var(--text-faint);margin-top:6px">Typed by whoever asked: unverified. Match it to a profile below yourself.</div>
          </div>` : '') + profiles.map(p => `
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border-soft)">
            <span style="display:flex;align-items:center;gap:8px">
              <span style="width:10px;height:10px;border-radius:50%;background:${p.accent_color}"></span>
              <span style="font-size:14px">${esc(p.name)}</span>
              ${p.is_admin ? '<span class="food-tag tag-custom">Admin</span>' : ''}
            </span>
            <span style="display:flex;gap:6px;flex-shrink:0;margin-left:auto">
              <button class="btn btn-secondary admin-code" data-id="${p.id}" data-name="${esc(p.name)}"
                style="height:32px;padding:0 10px;font-size:12px" title="Reset this profile's passcode">Reset code</button>
              <button class="btn btn-secondary admin-toggle" data-id="${p.id}" data-next="${p.is_admin ? 0 : 1}"
                style="height:32px;padding:0 12px;font-size:12px">${p.is_admin ? 'Revoke' : 'Make admin'}</button>
            </span>
          </div>
        `).join('');
        box.querySelectorAll('.admin-toggle').forEach(btn => {
          btn.addEventListener('click', async () => {
            try {
              await api.post('/api/auth/admin/set', { profileId: parseInt(btn.dataset.id), is_admin: btn.dataset.next === '1' });
              loadAdminList();
            } catch (err) { showToast(err.message, 'error'); }
          });
        });
        // One tap: the server picks a free code, sets it, and hands it back to
        // be read out. Inventing a code by hand only risked a collision, since
        // codes are globally unique.
        box.querySelectorAll('.admin-code').forEach(btn => {
          btn.addEventListener('click', async () => {
            if (!await showConfirm({ title: `Give ${btn.dataset.name} a new passcode?`,
              body: "Their current code stops working immediately and they'll be signed out on every device.",
              cta: 'Set a new code', danger: true })) return;
            btn.disabled = true; btn.textContent = '…';
            try {
              const r = await api.post('/api/auth/admin/passcode', { profileId: parseInt(btn.dataset.id) });
              showIssuedCode(btn.dataset.name, r.passcode);
            } catch (err) {
              showToast(err.message, 'error');
            } finally {
              btn.disabled = false; btn.textContent = 'Reset code';
            }
          });
        });
      } catch (err) {
        box.innerHTML = `<div style="font-size:12px;color:var(--error)">${esc(err.message)}</div>`;
      }
    }

    // Theme toggle. No save call and no reload: setTheme flips one attribute on
    // <html>, and every colour in the app resolves through a token that reads
    // off it, so the repaint is the browser's job.
    body.querySelectorAll('.theme-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        setTheme(btn.dataset.theme);
        body.querySelectorAll('.theme-btn').forEach(b => b.classList.toggle('active', b === btn));
      });
    });

    // Size + the three accessibility switches. Applied to the page before the
    // save round-trips, so the effect lands while you're still looking at the
    // button that caused it — and rolled back if the save fails, rather than
    // leaving the screen showing a setting the server never took (which is what
    // happens offline, where PATCH returns 503).
    const setA11y = async (patch, revert) => {
      Object.assign(s, patch);
      applyA11y(s);
      try {
        await api.patch('/api/settings', patch);
      } catch (err) {
        Object.assign(s, revert);
        applyA11y(s);
        showToast(err.message, 'error');
        load();
      }
    };

    body.querySelectorAll('.scale-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const prev = s.ui_scale;
        body.querySelectorAll('.scale-btn').forEach(b => b.classList.toggle('active', b === btn));
        setA11y({ ui_scale: btn.dataset.scale }, { ui_scale: prev });
      });
    });

    body.querySelectorAll('.a11y-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.a11y;
        const next = s[key] === '1' ? '0' : '1';
        btn.classList.toggle('active', next === '1');
        btn.textContent = next === '1' ? 'On' : 'Off';
        setA11y({ [key]: next }, { [key]: s[key] });
      });
    });

    // Plain on/off preferences (no styling side effects, unlike a11y).
    body.querySelectorAll('.pref-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.pref;
        const next = s[key] === '1' ? '0' : '1';
        try {
          await api.patch('/api/settings', { [key]: next });
          s[key] = next;
          btn.classList.toggle('active', next === '1');
          btn.textContent = next === '1' ? 'On' : 'Off';
          showToast('Saved', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Energy unit toggle
    body.querySelectorAll('.unit-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const unit = btn.dataset.unit;
        try {
          await api.patch('/api/settings', { energy_unit: unit });
          setEnergyUnit(unit);
          window.dispatchEvent(new CustomEvent('plated:settings-changed'));
          showToast(`Energy unit set to ${unit}`, 'success');
          // Re-render immediately, not on a timer: now that the goal inputs hold
          // values in the displayed unit, any gap between switching the unit and
          // redrawing is a window where blurring an input would save a number
          // read in the old unit and converted with the new one.
          load();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Recompute + persist the daily calorie goal from TDEE + phase + adjustment,
    // and refresh the result box.
    async function refreshGoal() {
      const goalEl = document.getElementById('phase-goal');
      const { tdee, phase, deficit, surplus } = parsePhaseSettings(s);
      const goal = phaseCalorieGoal(tdee, phase, deficit, surplus);
      if (goal != null) {
        const cal = Math.round(goal);
        s.calorie_goal = String(cal);
        try { await api.patch('/api/settings', { calorie_goal: s.calorie_goal }); } catch { /* non-fatal */ }
        const ci = body.querySelector('[data-key="calorie_goal"]');
        if (ci) ci.value = eIn(cal);
      }
      if (goalEl) goalEl.innerHTML = goalResult(s);
      renderRateRow();
      renderMacroSplit();   // ends in syncGoalLocks()
    }

    // Which goal fields are typeable, re-evaluated from the CURRENT settings.
    //
    // The lock used to be decided once, while building the HTML, and never
    // revisited — so setting a TDEE for the first time, or switching to the
    // g/kg split, left the fields it should have locked still editable for the
    // rest of the session. You could type into them, they would save, and then
    // the next weigh-in or phase change would silently overwrite what you typed,
    // which is the exact bug locking them was meant to close. Any path that can
    // change who owns a goal calls this.
    function syncGoalLocks() {
      const { tdee, phase, deficit, surplus } = parsePhaseSettings(s);
      const locked = {
        calorie_goal: phaseCalorieGoal(tdee, phase, deficit, surplus) != null,
        protein_goal: s.macro_mode === 'gkg',
        carb_goal:    s.macro_mode === 'gkg',
        fat_goal:     s.macro_mode === 'gkg',
      };
      for (const [key, isLocked] of Object.entries(locked)) {
        const el = body.querySelector(`[data-key="${key}"]`);
        if (!el) continue;
        el.readOnly = isLocked;
        el.tabIndex = isLocked ? -1 : 0;
        el.setAttribute('aria-readonly', String(isLocked));
        el.style.opacity = isLocked ? '.55' : '';
        el.style.cursor  = isLocked ? 'not-allowed' : '';
      }
    }

    // Rate-of-change goal input — an alternate way to fill in ③ Adjustment:
    // type a target kg/week and it back-calculates the kcal deficit/surplus
    // (1 kg ≈ 7,700 kcal), synced with whichever kcal field is active for the
    // current phase. Hidden at maintenance — there's no adjustment to set.
    function renderRateRow() {
      const box = document.getElementById('rate-row');
      if (!box) return;
      if (s.phase === 'maintain') { box.innerHTML = ''; return; }
      const key  = s.phase === 'bulk' ? 'bulk_surplus' : 'cut_deficit';
      const verb = s.phase === 'bulk' ? 'gain' : 'lose';
      box.innerHTML = rateRowHtml(s[key], verb);
      document.getElementById('rate-input').addEventListener('change', async e => {
        const r = parseFloat(e.target.value);
        if (!r || r <= 0) { showToast('Enter a rate above 0', 'error'); return; }
        const kcalVal = Math.round(r * 7700 / 7);
        s[key] = String(kcalVal);
        const kcalInput = body.querySelector(`[data-key="${key}"]`);
        if (kcalInput) kcalInput.value = eIn(kcalVal);
        try {
          await api.patch('/api/settings', { [key]: String(kcalVal) });
          showToast(`Target set: ${r} kg/week`, 'success');
          refreshGoal();
        } catch (err) { showToast(err.message, 'error'); }
      });
    }
    function rateRowHtml(kcalVal, verb) {
      const kcal = parseFloat(kcalVal) || 0;
      const rate = kcal ? (kcal * 7 / 7700).toFixed(2) : '';
      return `
        <label class="form-label">Or by target rate</label>
        <div style="display:flex;gap:8px;align-items:center;margin:6px 0 0">
          <input class="input" id="rate-input" type="text" inputmode="decimal" value="${rate}" placeholder="e.g. 0.5" style="height:40px;flex:1"/>
          <span style="font-size:12px;color:var(--text-muted)">kg / week to ${verb}</span>
        </div>`;
    }
    renderRateRow();

    // Macro split by % — protein & fat set, carbs fills the rest (never > 100%).
    // Re-render (not just re-wire) on every call — calorie_goal changes via
    // TDEE apply / phase / rate-of-change / a direct edit all update `s` in
    // place without a full reload, so this must re-read s.calorie_goal fresh
    // each time rather than trusting a `cal` captured once at initial render.
    function renderMacroSplitInner() {
      const box = document.getElementById('msplit-box');
      if (!box) return;
      box.innerHTML = macroSplitBox(s);

      // Mode toggle is present even when the rest of the card can't render
      // (no calorie goal, no bodyweight), so wire it before bailing out.
      box.querySelectorAll('.mm-tab').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (btn.dataset.mode === (s.macro_mode || 'pct')) return;
          s.macro_mode = btn.dataset.mode;
          renderMacroSplit();
          try { await api.patch('/api/settings', { macro_mode: s.macro_mode }); }
          catch (err) { showToast(err.message, 'error'); }
        });
      });

      const msP = document.getElementById('msplit-p');
      const msF = document.getElementById('msplit-f');
      if (!msP || !msF) return;

      const cal = parseFloat(s.calorie_goal) || 0;
      const gkg = s.macro_mode === 'gkg';
      const bw  = parseFloat(s.trend_weight_kg) || 0;
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const setG = (id, v) => { document.getElementById(id).textContent = v + ' g'; };

      // Both modes: read the two inputs, return the resulting gram goals.
      // Carbs are always the calorie remainder, so a split that doesn't fit
      // shows up as 0g carbs rather than a negative number.
      const read = () => {
        if (gkg) {
          const p = clamp(parseFloat(msP.value) || 0, 0, 10);
          const f = clamp(parseFloat(msF.value) || 0, 0, 10);
          const pG = Math.round(bw * p), fG = Math.round(bw * f);
          return { p, f, pG, fG, cG: Math.max(0, Math.round((cal - pG * 4 - fG * 9) / 4)) };
        }
        const p = clamp(parseInt(msP.value) || 0, 0, 100);
        const f = clamp(parseInt(msF.value) || 0, 0, 100 - p);
        const c = 100 - p - f;
        return { p, f, c, pG: Math.round(cal * p / 100 / 4), fG: Math.round(cal * f / 100 / 9), cG: Math.round(cal * c / 100 / 4) };
      };

      const draw = () => {
        const r = read();
        setG('msplit-pg', r.pG); setG('msplit-fg', r.fG); setG('msplit-cg', r.cG);
        const total = document.getElementById('msplit-total');
        if (gkg) {
          // Warn when protein+fat alone already spend the calorie budget —
          // silently zeroing carbs would look like a bug.
          const used = r.pG * 4 + r.fG * 9;
          total.textContent = used > cal
            ? `Over by ${fmtE(used - cal)} ${unitLabel()}: no room for carbs`
            : `Updates itself on every weigh-in`;
          total.style.color = used > cal ? 'var(--warning)' : 'var(--text-faint)';
        } else {
          document.getElementById('msplit-c').textContent = r.c;
          total.textContent = '= 100%';
        }
      };

      msP.addEventListener('input', () => {
        const r = read();
        if (!gkg) {
          if (parseInt(msP.value) > r.p) msP.value = r.p;   // reject an over-100 keystroke
          if (parseInt(msF.value) !== r.f) msF.value = r.f;  // squeeze fat when protein grows
        }
        draw();
      });
      msF.addEventListener('input', () => {
        const r = read();
        if (!gkg && parseInt(msF.value) !== r.f) msF.value = r.f;  // can't exceed the remainder
        draw();
      });

      document.getElementById('msplit-apply').addEventListener('click', async () => {
        const r = read();
        // g/kg stores the multipliers and lets the server derive the grams, so
        // later weigh-ins keep them in step. % writes the grams directly.
        const body_ = gkg
          ? { macro_mode: 'gkg', protein_multiplier: String(r.p), fat_multiplier: String(r.f) }
          : { protein_goal: String(r.pG), carb_goal: String(r.cG), fat_goal: String(r.fG) };
        try {
          const updated = await api.patch('/api/settings', body_);
          Object.assign(s, updated);
          ['protein_goal', 'carb_goal', 'fat_goal'].forEach(k => {
            const el = body.querySelector(`[data-key="${k}"]`);
            if (el && s[k] != null) el.value = s[k];
          });
          showToast(`Macros set: ${s.protein_goal}g P · ${s.carb_goal}g C · ${s.fat_goal}g F`, 'success');
          window.dispatchEvent(new CustomEvent('plated:settings-changed'));
          renderMacroSplit();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }

    // Wrapper, not a line at the bottom of renderMacroSplitInner: that function
    // returns early in two places (no box, no macro inputs), and those are
    // exactly the states — no calorie goal, no bodyweight yet — where the locks
    // still need to be right. Every path that can change who owns a goal calls
    // this, so the locks are re-evaluated whether or not the split card renders.
    function renderMacroSplit() {
      renderMacroSplitInner();
      syncGoalLocks();
    }
    renderMacroSplit();

    // Goal inputs — save on blur
    body.querySelectorAll('.settings-row-input').forEach(input => {
      input.addEventListener('change', async () => {
        try {
          // Energy fields are typed in the displayed unit but stored in kcal.
          const key = input.dataset.key;
          const value = ENERGY_KEYS.has(key) ? eOut(input.value) : input.value;
          await api.patch('/api/settings', { [key]: value });
          if (key) s[key] = value;
          showToast('Saved', 'success');
          if (input.dataset.key === 'cut_deficit' || input.dataset.key === 'bulk_surplus') refreshGoal();
          else if (input.dataset.key === 'calorie_goal') renderMacroSplit();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Phase selector
    body.querySelectorAll('.phase-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const phase = btn.dataset.phase;
        body.querySelectorAll('.phase-btn').forEach(b => b.classList.toggle('active', b === btn));
        try {
          const result = await api.post('/api/ironlog/phase', { phase });
          s.phase = phase;
          if (result.tdee != null)         s.tdee = String(result.tdee);
          if (result.calorie_goal != null) s.calorie_goal = String(result.calorie_goal);
          const goalEl = document.getElementById('phase-goal');
          if (goalEl) goalEl.innerHTML = goalResult(s);
          renderRateRow();
          renderMacroSplit();
          if (result.calorie_goal) {
            const calInput = body.querySelector('[data-key="calorie_goal"]');
            if (calInput) calInput.value = eIn(result.calorie_goal);
            showToast(`Phase set to ${phase}: goal updated to ${fmtE(result.calorie_goal)} ${unitLabel()}`, 'success');
          } else {
            showToast(`Phase set to ${phase}: set your TDEE to compute the goal`, 'info');
          }
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Manual TDEE apply
    document.getElementById('manual-tdee-apply').addEventListener('click', async () => {
      const tdee = eRead(body.querySelector('[data-key="tdee"]'));   // typed in display unit → kcal
      if (!tdee || tdee < 500) {
        showToast(`Enter a valid TDEE (e.g. ${unitLabel() === 'kJ' ? '10000' : '2400'})`, 'error');
        return;
      }
      // A 4-week trend is the shortest window Trends can read a real rate from,
      // and these figures swing ~100 kcal on a single weigh-in crossing a window
      // edge. Changing TDEE again before that much data exists is reacting to
      // noise. Confirm rather than block — sometimes the number is just wrong.
      const held = daysHoldingTdee(s);
      if (held != null && held < 28 && String(tdee) !== String(parseFloat(s.tdee) || '')) {
        const ok = await showConfirm({
          title: `You set this TDEE ${held === 0 ? 'today' : `${held} day${held === 1 ? '' : 's'} ago`}.`,
          body: "Your weight history isn't the issue: Trends fits its rate over the last 28 days, "
              + "so most of that window is still you eating at the OLD goal. It can't tell you "
              + 'whether this one works yet.',
          cta: 'Change it anyway',
        });
        if (!ok) return;
      }
      const { phase, deficit, surplus } = parsePhaseSettings(s);
      const calGoal = phaseCalorieGoal(tdee, phase, deficit, surplus);
      try {
        await api.patch('/api/settings', { tdee: String(tdee), calorie_goal: String(calGoal) });
        s.tdee = String(tdee);
        s.calorie_goal = String(calGoal);
        const calInput = body.querySelector('[data-key="calorie_goal"]');
        if (calInput) calInput.value = eIn(calGoal);
        const goalEl = document.getElementById('phase-goal');
        if (goalEl) goalEl.innerHTML = goalResult(s);
        renderMacroSplit();
        showToast(`TDEE saved · goal → ${fmtE(calGoal)} ${unitLabel()}`, 'success');
        window.dispatchEvent(new CustomEvent('plated:settings-changed'));
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Sync from IronLog (lives in Goal Phase — pulls TDEE + macro goals)
    document.getElementById('ironlog-sync').addEventListener('click', async () => {
      const statusEl = document.getElementById('tdee-sync-status');
      const btn = document.getElementById('ironlog-sync');
      btn.disabled = true;
      btn.textContent = 'Syncing…';
      statusEl.textContent = '';
      try {
        const result = await api.post('/api/ironlog/sync');
        const u = result.updates;
        const lines = [`✓ Synced from IronLog at ${new Date().toLocaleTimeString()}`];
        if (u.phase)        lines.push(`Phase: ${u.phase}`);
        if (u.tdee)         lines.push(`TDEE: ${fmtE(u.tdee)} ${unitLabel()}`);
        if (u.calorie_goal) lines.push(`Energy: ${fmtE(u.calorie_goal)} ${unitLabel()}`);
        // Say where the goal came from. IronLog owns TDEE; your phase and
        // deficit are yours, so the goal is worked out here rather than taken.
        // Without this the sync just shows a number that disagrees with the one
        // IronLog is showing you, and looks like it got it wrong.
        if (u.calorie_goal_source === 'derived') {
          lines.push(`<span style="color:var(--text-muted);font-size:11px">…kept your ${u.phase || 'phase'} and deficit${
            u.ironlog_calorie_goal ? `: IronLog suggested ${fmtE(u.ironlog_calorie_goal)}` : ''}</span>`);
        }
        if (u.protein_goal) lines.push(`Protein: ${u.protein_goal}g`);
        if (u.carb_goal)    lines.push(`Carbs: ${u.carb_goal}g`);
        if (u.fat_goal)     lines.push(`Fat: ${u.fat_goal}g`);
        if (u.fiber_goal)   lines.push(`Fiber: ${u.fiber_goal}g`);
        statusEl.style.color = 'var(--success)';
        statusEl.innerHTML = lines.join('<br/>');

        // Immediately update every visible goal input. IronLog sends kcal, so
        // energy fields go through eIn to land in the displayed unit.
        const patch = (key, val) => {
          const el = body.querySelector(`[data-key="${key}"]`);
          if (el && val != null) el.value = ENERGY_KEYS.has(key) ? eIn(val) : val;
        };
        patch('calorie_goal', u.calorie_goal);
        patch('protein_goal', u.protein_goal);
        patch('carb_goal',    u.carb_goal);
        patch('fat_goal',     u.fat_goal);
        patch('fiber_goal',   u.fiber_goal);
        patch('tdee',         u.tdee);

        // Tell Today view to refresh its data
        window.dispatchEvent(new CustomEvent('plated:settings-changed'));

        // Full settings reload to sync everything else
        setTimeout(() => load(), 1200);
      } catch (err) {
        statusEl.style.color = 'var(--error)';
        // This used to dig a `profile_raw` object out of the error text to list
        // IronLog's field names. The error body only ever carries `error`, so
        // the parse never matched — it printed err.message twice. Use the
        // Inspect button below for the raw payload.
        statusEl.innerHTML = `✕ ${esc(err.message)}<br/><span style="color:var(--text-faint);font-size:11px">Enter TDEE manually above, or tap “Inspect raw IronLog data”.</span>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '⟳ Sync from IronLog';
      }
    });

    // IronLog
    document.getElementById('ironlog-save').addEventListener('click', async () => {
      const url = document.getElementById('ironlog-url').value.trim();
      const key = document.getElementById('ironlog-key').value.trim();
      try {
        await api.patch('/api/settings', { ironlog_api_url: url, ironlog_api_key: key });
        showToast('Saved', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('ironlog-test').addEventListener('click', async () => {
      const statusEl = document.getElementById('ironlog-status');
      statusEl.textContent = 'Testing…';
      try {
        const result = await api.get('/api/ironlog/test');
        statusEl.style.color = result.connected ? 'var(--success)' : 'var(--error)';
        statusEl.textContent = result.connected
          ? '✓ Connected'
          : `✕ ${result.error}`;
      } catch (err) {
        statusEl.style.color = 'var(--error)';
        statusEl.textContent = `✕ ${err.message}`;
      }
    });

    // Reset all data
    document.getElementById('reset-data-btn').addEventListener('click', async () => {
      if (!await showConfirm({
        title: 'Clear all logged data?',
        body: 'All logged meals, weight and meal-prep batches go. Your foods and settings stay.\nThis cannot be undone.',
        cta: 'Continue', danger: true,
      })) return;
      showPrompt({                                    // see pf-delete above
        title: 'Clear all logged data?',
        label: 'Type DELETE to confirm',
        placeholder: 'DELETE',
        cta: 'Clear it all',
      }, async typed => {
        if (typed !== 'DELETE') throw new Error('Type DELETE exactly, in capitals');
        await api.delete('/api/settings/data');
        showToast('All logged data cleared', 'success');
        window.dispatchEvent(new CustomEvent('plated:settings-changed'));
      });
    });

    // Ideas & bugs checklist
    // Ideas & Bugs (bug / idea) → Orbit
    let fbType = 'bug_report';
    document.getElementById('fb-type').addEventListener('click', e => {
      const btn = e.target.closest('[data-fb]');
      if (!btn) return;
      fbType = btn.dataset.fb;
      document.querySelectorAll('#fb-type .search-tab').forEach(b => b.classList.toggle('active', b === btn));
    });
    document.getElementById('fb-send').addEventListener('click', async () => {
      const ta = document.getElementById('fb-text');
      const text = ta.value.trim();
      const status = document.getElementById('fb-status');
      if (!text) { showToast('Write something first', 'error'); return; }
      const btn = document.getElementById('fb-send');
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        await submitReport({ type: fbType, message: text });
        ta.value = '';
        status.textContent = '✓ Thanks! Your ' + (fbType === 'idea' ? 'idea' : 'bug report') + ' was sent.';
        showToast('Feedback sent', 'success');
      } catch {
        status.textContent = 'Saved locally: will reach the team when back online.';
      } finally {
        btn.disabled = false; btn.textContent = 'Send';
      }
    });

    document.getElementById('tdee-estimate').addEventListener('click', () => {
      openTdeeEstimator(s, kcal => {
        const el = body.querySelector('[data-key="tdee"]');
        if (el) { el.value = eIn(kcal); el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        // Deliberately fills the field without saving — the estimate is a
        // starting point, and Apply is what commits it to your calorie goal.
        showToast(`Estimated ${fmtE(kcal)} ${unitLabel()}: tap Apply to use it`, 'info', { duration: 5000 });
      });
    });

    document.getElementById('open-report').addEventListener('click', openReportSheet);

    document.getElementById('export-json').addEventListener('click', async () => {
      try {
        const data = await api.get('/api/settings/export');
        downloadBlob(JSON.stringify(data, null, 2), `plated-export-${localDate()}.json`, 'application/json');
      } catch (err) { showToast(err.message, 'error'); }
    });

    document.getElementById('import-backup').addEventListener('click', () => document.getElementById('import-file').click());
    document.getElementById('import-file').addEventListener('change', async e => {
      const file = e.target.files[0];
      e.target.value = ''; // allow re-selecting the same file later
      if (!file) return;

      let data;
      try { data = JSON.parse(await file.text()); }
      catch { return showToast("That file isn't valid JSON", 'error'); }
      if (!data.exported_at || !Array.isArray(data.meal_sessions)) {
        return showToast("That doesn't look like a Plated export file", 'error');
      }

      const exportedDate = new Date(data.exported_at).toLocaleDateString();
      const hasBatches = Array.isArray(data.batches);
      const summary = `Backup from ${exportedDate}:\n`
        + `${data.meal_sessions.length} meals, ${(data.meal_entries || []).length} food entries, `
        + `${(data.weight_log || []).length} weigh-ins`
        + (hasBatches ? `, ${data.batches.length} meal-prep batches.\n\n` : `.\n\n`)
        + `This REPLACES your current meal history and weight log`
        + (hasBatches ? ' and batches' : ' (this file predates batch backups, so your batches are left as they are)')
        + `. Your food database and other profiles aren't touched.\n\nContinue?`;
      if (!await showConfirm({
        title: `Restore the backup from ${exportedDate}?`,
        body: summary,
        cta: 'Continue', danger: true,
      })) return;
      showPrompt({                                    // see pf-delete above
        title: 'Restore this backup?',
        label: 'Type RESTORE to confirm',
        placeholder: 'RESTORE',
        cta: 'Restore',
      }, async typed => {
        if (typed !== 'RESTORE') throw new Error('Type RESTORE exactly, in capitals');
        await runImport(data);
      });
    });

    // The restore itself, lifted out so the typed-confirmation sheet above can
    // await it and report a failure inside its own sheet rather than after it.
    async function runImport(data) {
      const btn = document.getElementById('import-backup');
      // Swap only the label span, so the hint under it survives the round trip.
      // btn.textContent would flatten the whole button to one string and the
      // hint would never come back.
      const lbl = btn.querySelector('.btn-label');
      btn.disabled = true; lbl.textContent = 'Restoring…';
      try {
        const result = await api.post('/api/settings/import', data);
        const im = result.imported;
        // Name everything that actually came back. The restore quietly reinstates
        // waist history and "I ate light" confirmations now — saying so is how
        // someone can tell a complete restore from a partial one, which is the
        // moment they'd want to know.
        const bits = [`${im.entries} food entries`, `${im.weight} weigh-ins`];
        if (im.batches)      bits.push(`${im.batches} batches`);
        if (im.measurements) bits.push(`${im.measurements} waist readings`);
        if (im.day_notes)    bits.push(`${im.day_notes} day notes`);
        showToast(`Restored ${bits.join(', ')}`, 'success');
        window.dispatchEvent(new CustomEvent('plated:settings-changed'));
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false; lbl.textContent = '📥 Restore from a backup';
      }
    }

  }

  load();
}

// Downloads use api.get() (carries the Authorization bearer token) rather
// than a plain <a href> — a bare link to an /api/settings/export* route sends
// no auth header at all, so the server 401s and the "download" is just a
// `{"error":"Not logged in"}` blob.
function downloadBlob(text, filename, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── TDEE estimator (Mifflin-St Jeor) ───────────────────────────
// Settings asked you to type a number most people don't know, with no way to
// derive it short of connecting IronLog. This gives a defensible starting
// point; Trends' measured "real maintenance" corrects it from your own data
// once there's enough of it, so it only has to be roughly right.
function openTdeeEstimator(s, onUse) {
  showSheet(content => {
    // Trend weight if we have one — it's the same number the g/kg macro targets
    // use, and steadier than whatever the scale said this morning.
    const weightKg = parseFloat(s.trend_weight_kg) || parseFloat(s.bodyweight_kg) || null;
    const thisYear = new Date().getFullYear();
    const age = s.birth_year ? thisYear - parseInt(s.birth_year) : null;

    content.innerHTML = `
      <div class="sheet-header">
        <span class="sheet-title">🧮 Estimate your TDEE</span>
        <button class="sheet-close" id="te-close">✕</button>
      </div>
      <div style="padding:0 16px">
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:14px;line-height:1.5">
          A starting figure from your size and how much you train. It's an average for people like you, not a measurement: Trends works out your real maintenance from your own intake and weight once you've logged a couple of weeks.
        </div>

        <div class="form-row" style="margin-bottom:12px">
          <div class="form-group" style="margin-bottom:0">
            <label class="form-label">Weight</label>
            <div style="display:flex;align-items:center;gap:6px">
              <input class="input" id="te-kg" type="text" inputmode="decimal" style="height:40px;flex:1" placeholder="e.g. 76"/>
              <span style="font-size:12px;color:var(--text-muted)">kg</span>
            </div>
          </div>
          <div class="form-group" style="margin-bottom:0">
            <label class="form-label">Height</label>
            <div style="display:flex;align-items:center;gap:6px">
              <input class="input" id="te-cm" type="text" inputmode="decimal" style="height:40px;flex:1" placeholder="e.g. 178"/>
              <span style="font-size:12px;color:var(--text-muted)">cm</span>
            </div>
          </div>
        </div>

        <div class="form-row" style="margin-bottom:12px">
          <div class="form-group" style="margin-bottom:0">
            <label class="form-label">Age</label>
            <input class="input" id="te-age" type="text" inputmode="decimal" style="height:40px" placeholder="e.g. 28"/>
          </div>
          <div class="form-group" style="margin-bottom:0">
            <label class="form-label">Sex</label>
            <div style="display:flex;gap:6px" id="te-sex">
              <button type="button" class="fs-chip te-sex-opt" data-sex="male" style="flex:1">Male</button>
              <button type="button" class="fs-chip te-sex-opt" data-sex="female" style="flex:1">Female</button>
            </div>
          </div>
        </div>

        <label class="form-label">Activity</label>
        <div id="te-act" style="display:flex;flex-direction:column;gap:6px;margin:6px 0 14px">
          ${ACTIVITY.map(a => `
            <button type="button" class="fs-chip te-act-opt" data-k="${a.k}" style="text-align:left;justify-content:flex-start;height:auto;padding:9px 12px">
              <span style="font-weight:700">${a.label}</span>
              <span style="opacity:.7;font-weight:400"> · ${a.hint}</span>
            </button>`).join('')}
        </div>

        <div id="te-result" class="phase-goal" style="margin-bottom:14px"></div>
        <button class="btn btn-primary btn-full" id="te-use" disabled>Use this figure</button>
        <div style="font-size:11px;color:var(--text-faint);margin:8px 0 4px;line-height:1.5">
          It fills the Maintenance box; nothing changes until you tap Apply.
        </div>
      </div>`;

    const $ = id => document.getElementById(id);
    if (weightKg) $('te-kg').value = Math.round(weightKg * 10) / 10;
    if (s.height_cm) $('te-cm').value = s.height_cm;
    if (age) $('te-age').value = age;
    // Not `|| 'male'`. The same guess onboarding used to make, in the other
    // place it can be made — and here it is invisible, because the chip simply
    // looks chosen.
    let sex = s.sex || '';
    let act = s.activity_level || '';

    const paint = () => {
      content.querySelectorAll('.te-sex-opt').forEach(b => b.classList.toggle('active', b.dataset.sex === sex));
      content.querySelectorAll('.te-act-opt').forEach(b => b.classList.toggle('active', b.dataset.k === act));
    };
    const read = () => estimateTdee({
      weightKg: parseFloat($('te-kg').value),
      heightCm: parseFloat($('te-cm').value),
      age:      parseFloat($('te-age').value),
      sex, activity: parseFloat(act),
    });

    let current = null;
    const draw = () => {
      current = read();
      const box = $('te-result');
      if (current == null) {
        // estimateTdee also returns null for out-of-range inputs now, and
        // "fill this in" is the wrong thing to say to someone who filled it in
        // and mistyped. Name the actual problem when there is one.
        const w = parseFloat($('te-kg').value), h = parseFloat($('te-cm').value), a = parseFloat($('te-age').value);
        const bad = (w > 0 && h > 0 && a > 0) ? outOfRange({ weightKg: w, heightCm: h, age: a }) : null;
        box.innerHTML = `<div class="phase-goal-empty">${bad || 'Fill in weight, height, age, sex and activity.'}</div>`;
        $('te-use').disabled = true;
        return;
      }
      box.innerHTML = `
        <div class="phase-goal-label">Estimated maintenance</div>
        <div class="phase-goal-num">${fmtE(current)}<span> ${unitLabel()}</span></div>
        <div class="phase-goal-sub">Mifflin-St Jeor × activity</div>`;
      $('te-use').disabled = false;
    };

    content.querySelectorAll('.te-sex-opt').forEach(b =>
      b.addEventListener('click', () => { sex = b.dataset.sex; paint(); draw(); }));
    content.querySelectorAll('.te-act-opt').forEach(b =>
      b.addEventListener('click', () => { act = b.dataset.k; paint(); draw(); }));
    ['te-kg', 'te-cm', 'te-age'].forEach(id => $(id).addEventListener('input', draw));
    $('te-close').addEventListener('click', hideSheet);
    paint(); draw();

    $('te-use').addEventListener('click', async () => {
      if (current == null) return;
      // Remember the inputs so reopening this doesn't mean retyping them.
      // birth_year, not age, so it doesn't quietly go stale.
      const patch = { sex, activity_level: act };
      const cm = parseFloat($('te-cm').value);
      const yrs = parseFloat($('te-age').value);
      if (cm > 0) patch.height_cm = String(cm);
      if (yrs > 0) patch.birth_year = String(new Date().getFullYear() - Math.round(yrs));
      try { await api.patch('/api/settings', patch); Object.assign(s, patch); }
      catch { /* the estimate still stands even if remembering it failed */ }
      hideSheet();
      onUse(current);
    });
  });
}

// A Data & Export button: emoji + label on one line, a quiet hint under it.
// height:auto because .btn is a fixed 48px centred row, which cannot hold two
// lines without clipping the second.
function dataBtn(id, emoji, label, hint) {
  return `<button class="btn btn-secondary btn-full" id="${id}"
    style="margin-bottom:8px;height:auto;padding:10px 16px;flex-direction:column;align-items:flex-start;gap:2px;text-align:left">
    <span class="btn-label">${emoji} ${label}</span>
    <span style="font-size:11px;font-weight:500;color:var(--text-faint)">${hint}</span>
  </button>`;
}

// ── Detailed nutrition report ──────────────────────────────────
function openReportSheet() {
  showSheet(content => {
    const today = localDate();
    const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n); return localDate(d); };
    let range = '7';
    let fmt = 'html';

    content.innerHTML = `
      <div class="sheet-header">
        <span class="sheet-title">Nutrition report</span>
        <button class="sheet-close" id="rp-close">✕</button>
      </div>
      <div style="padding:0 16px">
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">A readable day-by-day breakdown of what you ate: meals, macros, and daily averages. Good for sharing with a doctor or coach.</div>
        <label class="form-label">Date range</label>
        <div id="rp-ranges" style="display:flex;gap:6px;overflow-x:auto;padding:6px 0 4px;-webkit-overflow-scrolling:touch">
          <button type="button" class="fs-chip rp-range active" data-range="7">Last 7 days</button>
          <button type="button" class="fs-chip rp-range" data-range="30">Last 30 days</button>
          <button type="button" class="fs-chip rp-range" data-range="month">This month</button>
          <button type="button" class="fs-chip rp-range" data-range="all">All time</button>
        </div>
        <button type="button" id="rp-custom-toggle" style="font-size:12px;color:var(--accent);font-weight:600;padding:2px 0;margin-bottom:12px">Pick a custom range…</button>
        <div id="rp-custom" style="display:none;gap:8px;margin-bottom:14px">
          <input class="input" id="rp-from" type="date" max="${today}" style="flex:1"/>
          <input class="input" id="rp-to" type="date" max="${today}" style="flex:1"/>
        </div>
        <label class="form-label">Format</label>
        <div style="display:flex;gap:6px;margin-bottom:18px">
          <button type="button" class="fs-chip rp-fmt active" data-fmt="html" style="flex:1">🖨️ View / print</button>
          <button type="button" class="fs-chip rp-fmt" data-fmt="md" style="flex:1">📝 Markdown</button>
          <button type="button" class="fs-chip rp-fmt" data-fmt="csv" style="flex:1">📊 CSV</button>
        </div>
        <button class="btn btn-primary btn-full" id="rp-go">Generate report</button>
      </div>`;

    const rangesBox  = document.getElementById('rp-ranges');
    const customBox  = document.getElementById('rp-custom');
    const customToggle = document.getElementById('rp-custom-toggle');
    const fromInput  = document.getElementById('rp-from');
    const toInput    = document.getElementById('rp-to');

    rangesBox.querySelectorAll('.rp-range').forEach(btn => {
      btn.addEventListener('click', () => {
        range = btn.dataset.range;
        rangesBox.querySelectorAll('.rp-range').forEach(b => b.classList.toggle('active', b === btn));
        customBox.style.display = 'none';
      });
    });
    customToggle.addEventListener('click', () => {
      const opening = customBox.style.display === 'none';
      customBox.style.display = opening ? 'flex' : 'none';
      if (opening) {
        range = 'custom';
        rangesBox.querySelectorAll('.rp-range').forEach(b => b.classList.remove('active'));
        if (!fromInput.value) fromInput.value = addDays(today, -6);
        if (!toInput.value) toInput.value = today;
      }
    });

    document.querySelectorAll('.rp-fmt').forEach(btn => {
      btn.addEventListener('click', () => {
        fmt = btn.dataset.fmt;
        document.querySelectorAll('.rp-fmt').forEach(b => b.classList.toggle('active', b === btn));
      });
    });

    document.getElementById('rp-close').addEventListener('click', hideSheet);
    document.getElementById('rp-go').addEventListener('click', async () => {
      let from, to = today;
      if (range === '7') from = addDays(today, -6);
      else if (range === '30') from = addDays(today, -29);
      else if (range === 'month') from = today.slice(0, 8) + '01';
      else if (range === 'all') from = null;
      else {
        if (!fromInput.value || !toInput.value) return showToast('Pick both dates', 'error');
        from = fromInput.value; to = toInput.value;
      }

      const params = new URLSearchParams({ format: fmt, to });
      if (from) params.set('from', from);
      const path = `/api/settings/export-report?${params}`;

      // Open the tab synchronously (inside the click handler) so it isn't
      // treated as a popup — window.open() after an await gets blocked.
      const win = fmt === 'html' ? window.open('', '_blank') : null;
      const btn = document.getElementById('rp-go');
      btn.disabled = true; btn.textContent = 'Generating…';
      try {
        const text = await api.get(path);
        if (fmt === 'html') {
          win.document.write(text); win.document.close();
        } else {
          const mime = fmt === 'csv' ? 'text/csv' : 'text/markdown';
          downloadBlob(text, `plated-report-${from || 'all'}_to_${to}.${fmt === 'csv' ? 'csv' : 'md'}`, mime);
        }
        hideSheet();
      } catch (err) {
        win?.close();
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false; btn.textContent = 'Generate report';
      }
    });
  });
}

// The one moment the plaintext code exists. It's scrypt-hashed the instant it's
// stored, so this sheet is the only place it can ever be read — hence shown big
// enough to read aloud down a phone, and not auto-dismissed.
function showIssuedCode(name, code) {
  showSheet(content => {
    content.innerHTML = `
      <div class="sheet-header"><span class="sheet-title">New code for ${esc(name)}</span>
        <button class="sheet-close" id="ic-close">✕</button></div>
      <div style="padding:0 16px 20px;text-align:center">
        <div class="num" style="font-size:44px;font-weight:800;letter-spacing:.18em;color:var(--accent);margin:14px 0 6px;user-select:text;-webkit-user-select:text">${esc(code)}</div>
        <div style="font-size:12px;color:var(--text-muted);line-height:1.55;margin-bottom:16px">
          Tell ${esc(name)} this code: it's the only time it can be shown.
          Plated stores it scrambled, so nobody can look it up later, including you.
          They can change it themselves once they're in.
        </div>
        <button class="btn btn-primary btn-full" id="ic-done" style="height:44px">Done</button>
      </div>`;
    document.getElementById('ic-close').addEventListener('click', hideSheet);
    document.getElementById('ic-done').addEventListener('click', hideSheet);
  });
}

// Days since TDEE last changed VALUE (the server stamps tdee_set_at on a real
// change, not on a re-save). null when never stamped — older profiles have no
// record, and no claim beats a wrong one.
function daysHoldingTdee(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.tdee_set_at || '')) return null;
  const then = new Date(s.tdee_set_at + 'T00:00:00');
  const now  = new Date(localDate() + 'T00:00:00');
  return Math.max(0, Math.round((now - then) / 86400000));
}

// "active now" / "3 days ago". SQLite's datetime('now') is UTC and space-
// separated, so it needs normalising before Date will read it correctly —
// parsed raw it's treated as local time and every session looks hours old.
// The 6-minute floor matches the middleware's 5-minute write interval: a
// session in active use can still show a last_seen up to 5 minutes stale.
function relTime(ts) {
  if (!ts) return 'unknown';
  const s = String(ts);
  const t = Date.parse(s.replace(' ', 'T') + (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s) ? '' : 'Z'));
  if (Number.isNaN(t)) return 'unknown';
  const mins = Math.max(0, Math.floor((Date.now() - t) / 60000));
  if (mins < 6)  return 'active now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)  return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

// The devices currently holding a session for this profile. This is the half
// that was missing: you could already END other sessions, but nothing ever told
// you one existed — so someone using your code was something you could respond
// to and never notice.
async function loadSessions() {
  const box = document.getElementById('pf-sessions');
  if (!box) return;
  box.innerHTML = '<div class="skeleton skel-line"></div>';
  let rows;
  try {
    rows = await api.get('/api/auth/sessions');
  } catch (err) {
    const el = document.getElementById('pf-sessions');
    if (el) el.innerHTML = `<div style="font-size:11px;color:var(--text-faint)">${esc(err.message)}</div>`;
    return;
  }
  const el = document.getElementById('pf-sessions');
  if (!el) return;                       // tab switched while the fetch was out
  el.innerHTML = rows.map(s => `
    <div style="display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border)">
      <span style="flex:1;min-width:0">
        <span style="display:block;font-size:13px;font-weight:600">${esc(s.device)}${
          s.current ? ' <span style="color:var(--accent)">· this device</span>' : ''}</span>
        <span style="display:block;font-size:11px;color:var(--text-faint);margin-top:2px">${
          relTime(s.last_seen)}${s.ip ? ` · ${esc(s.ip)}` : ''}</span>
      </span>
      ${s.current ? '' : `<button class="btn btn-secondary sess-out" data-id="${s.id}"
        style="flex-shrink:0;height:32px;padding:0 12px;font-size:12px">Sign out</button>`}
    </div>`).join('');
  el.querySelectorAll('.sess-out').forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api.delete(`/api/auth/sessions/${b.dataset.id}`);
      showToast('Device signed out', 'success');
      loadSessions();
    } catch (err) { b.disabled = false; showToast(err.message, 'error'); }
  }));
}

const themeBtn = (mode, label) =>
  `<button class="seg-btn theme-btn${getTheme() === mode ? ' active' : ''}" data-theme="${mode}">${label}</button>`;

// Each size button is rendered at the size it sets, so the choice previews
// itself — reading "130%" tells you nothing when 130% is what you can't read.
const scaleBtn = (v, label, s) =>
  `<button class="seg-btn scale-btn${String(s.ui_scale ?? '100') === v ? ' active' : ''}" data-scale="${v}">${label}</button>`;

const a11yRow = (key, label, hint, s) => `
  <div class="settings-row" style="align-items:flex-start;gap:12px">
    <span class="settings-row-label" style="display:block">${label}
      <span style="display:block;font-size:11px;font-weight:400;color:var(--text-faint);margin-top:2px;line-height:1.4">${hint}</span>
    </span>
    <button class="seg-btn a11y-btn${s[key] === '1' ? ' active' : ''}" data-a11y="${key}"
      style="flex-shrink:0">${s[key] === '1' ? 'On' : 'Off'}</button>
  </div>`;

function goalRow(key, label, value, unit, compact = false, locked = false) {
  if (compact) {
    return `
      <div class="form-group" style="margin-bottom:0">
        <label class="form-label">${label}</label>
        <div style="display:flex;align-items:center;gap:6px">
          <input class="input settings-row-input" type="text" inputmode="decimal" value="${value || ''}" data-key="${key}" step="1" style="height:40px;flex:1 1 0;min-width:0" />
          <span style="font-size:12px;color:var(--text-muted)">${unit}</span>
        </div>
      </div>
    `;
  }
  // `locked` marks a goal that something else computes. The field still shows
  // the live number — you need to see it — but it can't be typed into, because
  // typing there did nothing: recalcMacroGoals rewrites protein/fat/carbs from
  // the multipliers on the next weigh-in, calorie change or IronLog sync, so a
  // hand-typed 175 g reverted silently and looked like the app losing data.
  return `
    <div class="settings-row">
      <span class="settings-row-label">${label}</span>
      <div style="display:flex;align-items:center;gap:6px">
        <input class="settings-row-input" type="text" inputmode="decimal" value="${value || ''}" data-key="${key}"
          step="${unit === '×' ? '0.1' : '1'}"${locked ? ' readonly tabindex="-1" aria-readonly="true" style="opacity:.55;cursor:not-allowed"' : ''} />
        <span style="font-size:12px;color:var(--text-muted)">${unit}</span>
      </div>
    </div>
  `;
}

// Macro goals, entered either as a % of the calorie goal or as grams per kg of
// bodyweight. Both modes set protein & fat and let carbs fill the remaining
// calories, and both write the same three gram goals — one card so the two can
// never disagree. In g/kg mode the server re-derives the grams from trend
// weight on every weigh-in, so the numbers here are a preview of that formula.
function macroSplitBox(s) {
  const cal = parseFloat(s.calorie_goal) || 0;
  const gkg = s.macro_mode === 'gkg';
  if (!cal) {
    return `<div style="padding:12px 16px;border-bottom:1px solid var(--border);font-size:11px;color:var(--text-faint)">Set a calorie goal above to enter macro targets.</div>`;
  }

  const bw = parseFloat(s.trend_weight_kg) || 0;
  const tabs = `
    <div style="display:flex;gap:4px">
      <button type="button" class="eunit-btn mm-tab${gkg ? '' : ' active'}" data-mode="pct" style="height:26px;padding:0 10px;font-size:10px">% of cals</button>
      <button type="button" class="eunit-btn mm-tab${gkg ? ' active' : ''}" data-mode="gkg" style="height:26px;padding:0 10px;font-size:10px">g per kg</button>
    </div>`;

  if (gkg && !bw) {
    return `
      <div style="padding:14px 16px;border-bottom:1px solid var(--border)">
        <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:space-between;align-items:center;margin-bottom:10px">
          <div class="form-label" style="margin:0">Macro targets</div>${tabs}
        </div>
        <div style="font-size:11px;color:var(--warning)">Log a bodyweight first: g/kg targets need a weight to multiply.</div>
      </div>`;
  }

  let head, rows, foot;
  if (gkg) {
    const pMul = parseFloat(s.protein_multiplier) || 0;
    const fMul = parseFloat(s.fat_multiplier) || 0;
    const pg = Math.round(bw * pMul);
    const fg = Math.round(bw * fMul);
    const cg = Math.max(0, Math.round((cal - pg * 4 - fg * 9) / 4));
    head = `Multiples of your <strong style="color:var(--text)">${bw} kg</strong> 7-day trend weight. Carbs fill the rest of your ${fmtE(cal)} ${unitLabel()}.`;
    rows = splitRow('p', 'Protein', 'var(--protein)', pMul, pg, true, '×')
         + splitRow('f', 'Fat',     'var(--fat)',     fMul, fg, true, '×')
         + splitRow('c', 'Carbs',   'var(--carbs)',   '–',  cg, false, '');
    foot = `Updates itself on every weigh-in`;
  } else {
    let pPct = Math.round((parseFloat(s.protein_goal) || 0) * 4 / cal * 100);
    let fPct = Math.round((parseFloat(s.fat_goal) || 0) * 9 / cal * 100);
    pPct = Math.max(0, Math.min(100, pPct));
    fPct = Math.max(0, Math.min(100 - pPct, fPct));
    const cPct = 100 - pPct - fPct;
    const g = (pct, kpg) => Math.round(cal * pct / 100 / kpg);
    head = `Of your ${fmtE(cal)} ${unitLabel()} goal. Set protein &amp; fat: carbs fill the rest.`;
    rows = splitRow('p', 'Protein', 'var(--protein)', pPct, g(pPct, 4), true, '%')
         + splitRow('f', 'Fat',     'var(--fat)',     fPct, g(fPct, 9), true, '%')
         + splitRow('c', 'Carbs',   'var(--carbs)',   cPct, g(cPct, 4), false, '%');
    foot = `= 100%`;
  }

  return `
    <div style="padding:14px 16px;border-bottom:1px solid var(--border)">
      <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:space-between;align-items:center;margin-bottom:2px">
        <div class="form-label" style="margin:0">Macro targets</div>${tabs}
      </div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:12px">${head}</div>
      ${rows}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px;gap:8px">
        <span id="msplit-total" style="font-size:11px;color:var(--text-faint);font-variant-numeric:tabular-nums">${foot}</span>
        <button id="msplit-apply" class="btn btn-primary" style="height:34px;padding:0 16px;font-size:13px">Apply to goals</button>
      </div>
    </div>`;
}

function splitRow(id, label, color, val, grams, editable, unit) {
  return `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:9px">
      <span style="width:54px;font-size:13px;color:${color};font-weight:600">${label}</span>
      ${editable
        ? `<input id="msplit-${id}" type="text" inputmode="decimal" maxlength="4" value="${val}" style="width:52px;height:36px;text-align:center;font-weight:700;font-variant-numeric:tabular-nums;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);color:var(--text);outline:none"/>`
        : `<span id="msplit-${id}" style="width:52px;text-align:center;font-weight:700;font-variant-numeric:tabular-nums;color:var(--text-muted)">${val}</span>`}
      <span style="font-size:13px;color:var(--text-muted);width:10px">${unit}</span>
      ${editable ? '' : '<span style="font-size:10px;color:var(--text-faint)">auto</span>'}
      <span id="msplit-${id}g" style="margin-left:auto;font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums">${grams} g</span>
    </div>`;
}

function phaseBtn(phase, label, current) {
  const colors = { cut: 'var(--error)', maintain: 'var(--success)', bulk: 'var(--accent)' };
  const active = phase === current;
  return `
    <button class="phase-btn${active ? ' active' : ''}" data-phase="${phase}"
      style="padding:10px 6px;border-radius:var(--radius-sm);border:1.5px solid ${active ? colors[phase] : 'var(--border)'};
             background:${active ? 'rgba(0,0,0,.2)' : 'var(--surface-2)'};
             color:${active ? colors[phase] : 'var(--text-muted)'};
             font-size:12px;font-weight:700;transition:all .15s">
      ${label}
    </button>
  `;
}

// Prominent "your daily calorie goal" result for the Goal Phase section.
// Computes live from TDEE + phase + adjustment; falls back to the synced goal.
// Shows the goal that is actually in force — calorie_goal, the one the rings,
// History, Trends and the macro split all read. Every control in this card
// writes it, so the two normally agree; a direct IronLog sync is the one path
// that can set it without going through the phase math, and that divergence
// used to show up as two different targets on Today with no explanation.
function goalResult(s) {
  const { tdee, phase, deficit, surplus } = parsePhaseSettings(s);
  const computed = phaseCalorieGoal(tdee, phase, deficit, surplus);
  const saved    = parseFloat(s.calorie_goal) || null;
  const goal     = saved ?? computed;
  if (goal == null) {
    return `<div class="phase-goal-empty">Enter your TDEE above (or sync IronLog) to see your daily calorie goal.</div>`;
  }
  const off = computed != null && saved != null && Math.abs(computed - saved) >= 1;
  const ul  = unitLabel();
  // A divergence only means "IronLog overrode the phase math" if IronLog is
  // actually wired up. On a profile with no connection the same gap comes from
  // typing a goal by hand, and blaming a service they've never configured
  // reads as a bug in the app.
  const viaIronlog = !!(s.ironlog_api_url || '').trim();
  const source = viaIronlog ? 'IronLog' : 'you';
  const math = off ? `set by ${viaIronlog ? 'IronLog' : 'hand'}`
    : tdee != null
    ? (phase === 'cut'  ? `${fmtE(tdee)} TDEE − ${fmtE(deficit)} deficit`
     : phase === 'bulk' ? `${fmtE(tdee)} TDEE + ${fmtE(surplus)} surplus`
     : `at maintenance · ${fmtE(tdee)} TDEE`)
    : 'from your synced goal';
  return `
    <div class="phase-goal-label">Your daily energy goal</div>
    <div class="phase-goal-num">${fmtE(goal)}<span> ${ul}</span></div>
    <div class="phase-goal-sub">${math}</div>
    ${off ? `<div class="phase-goal-warn">Your phase math above works out to <strong>${fmtE(computed)} ${ul}</strong>: ${source} set ${fmtE(saved)} directly. Tap <strong>Apply</strong> next to Maintenance to switch to ${fmtE(computed)}.</div>` : ''}`;
}
