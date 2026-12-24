import { api }           from '../api.js';
import { showToast, showSheet, hideSheet, showPrompt, getProfile, showConfirm } from '../app.js';
import { getFoodIcon }  from '../utils/foodIcon.js';
import { wireEnergyUnitToggle, wireDualNutrition, fmtE, unitLabel } from '../utils/energy.js';
import { renderBatches } from './batches.js';
import { renderPresets } from './presets.js';

const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

// Badge for user-added foods. Returns '' for the built-in database foods.
export function foodTagHtml(food) {
  if (food.source === 'custom') return '<span class="food-tag tag-custom">Custom</span>';
  // Only badge a scanned food if YOU scanned it — shared/built-in foods that
  // happen to carry an OFF source shouldn't read as "Scanned" to everyone.
  if (food.source === 'openfoodfacts' && isMine(food)) return '<span class="food-tag tag-scanned">Scanned</span>';
  return '';
}
// Whether the current profile may delete this food (creator or admin).
export function canDeleteFood(food) {
  const me = getProfile();
  return !!me && (me.is_admin || food.created_by_profile === me.id);
}
// Whether the current profile created this food.
export function isMine(food) {
  const me = getProfile();
  return !!me && food.created_by_profile === me.id;
}

let debounceTimer = null;

function debounce(fn, ms) {
  return (...args) => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => fn(...args), ms);
  };
}

export function renderFoods(container) {
  // Scope for the calm redesign's Foods rules in style.css.
  container.classList.add('foods-view');
  container.innerHTML = `
    <div class="today-header"><div class="today-date">Foods</div></div>
    <!-- "+ Add" lives up here with the search box, not down in the tab strip.
         Finding a food and adding one you cannot find are the same errand, and
         it was the thing stopping the six tabs from having the full width. -->
    <div style="padding:0 16px 10px;display:flex;gap:8px;align-items:center">
      <div class="search-input-wrap" style="flex:1;min-width:0">
        <svg class="search-icon" width="16" height="16" viewBox="0 0 16 16" fill="none">
          <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.5"/>
          <path d="M11 11l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        <input class="input" id="foods-search" placeholder="Search foods…" autocomplete="off" />
      </div>
      <button class="btn btn-secondary" id="add-custom-btn" style="height:48px;font-size:12px;flex-shrink:0;padding:0 14px">+ Add</button>
    </div>
    <!-- Still no sideways scroll — that was rejected once for hiding tabs off
         the right edge with nothing to hint they were there, and it would be
         worse now there are six. They are an even grid instead; .tab-grid in
         style.css has the measurements. -->
    <div style="padding:0 16px 10px">
      <div class="search-tabs tab-grid" id="foods-tabs" style="padding:0">
        <!-- Labelled "All" but it serves /foods/recent — your 40 most-logged.
             A fresh profile tapped it and read "No foods found" with ~4,800
             seeded foods sitting right there. Cheapest honest fix: call it
             what it is; the search box above reaches everything. -->
        <button class="search-tab active" data-tab="all"><span class="chip-ic" aria-hidden="true">🕐</span>Recent</button>
        <button class="search-tab" data-tab="favourites"><span class="chip-ic" aria-hidden="true">⭐</span>Favourites</button>
        <button class="search-tab" data-tab="batches"><span class="chip-ic" aria-hidden="true">🍱</span>Batches</button>
        <button class="search-tab" data-tab="presets"><span class="chip-ic" aria-hidden="true">📋</span>Presets</button>
        <button class="search-tab" data-tab="custom"><span class="chip-ic" aria-hidden="true">✏️</span>Custom</button>
        <button class="search-tab" data-tab="scanned"><span class="chip-ic" aria-hidden="true">📷</span>Scanned</button>
      </div>
    </div>
    <div id="foods-list"></div>
  `;

  let currentTab = 'all';
  let query = '';

  // Which list request is the current one.
  //
  // #foods-list is a single div that every tab renders into, and it is never
  // detached — so switching tabs does NOT tear it down the way switching views
  // does, and the isConnected guard in the view renders cannot see this. Tap
  // Batches then Favourites on a slow connection and the batches response
  // lands afterwards and draws itself under a highlighted Favourites tab. The
  // food tabs race each other the same way; typing in the search box makes it
  // easy, because every keystroke starts another one.
  //
  // A counter rather than aborting the request: the answer may still be worth
  // caching, it just is not worth drawing.
  let listGen = 0;

  async function loadList() {
    const myGen = ++listGen;
    const current = () => myGen === listGen;
    const list = document.getElementById('foods-list');
    if (!list) return;   // view torn down (tab switch) before/while loading
    // Batches are their own thing, not a food list.
    const nonFoodTab = currentTab === 'batches' || currentTab === 'presets';
    document.getElementById('foods-search').closest('.search-input-wrap').style.display = nonFoodTab ? 'none' : '';
    document.getElementById('add-custom-btn').style.display = nonFoodTab ? 'none' : '';
    // Batches runs its own fetches, so it needs to know when it has been
    // superseded too. Its own reloads — after portioning, deleting, renaming —
    // do not advance listGen, so they still draw.
    if (currentTab === 'batches')   { renderBatches(list, current); return; }
    if (currentTab === 'presets')   { renderPresets(list, current); return; }
    list.innerHTML = '<div class="skeleton skel-line" style="margin:8px 16px"></div>';

    try {
      let rows;
      const q = query.trim();
      if (currentTab === 'favourites') {
        rows = await api.get('/api/foods/favourites');
        if (q) rows = rows.filter(f => `${f.name} ${f.brand || ''}`.toLowerCase().includes(q.toLowerCase()));
      } else if (currentTab === 'custom' || currentTab === 'scanned') {
        rows = await api.get(`/api/foods/by-source?source=${currentTab}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      } else if (q) {
        rows = await api.get(`/api/foods/search?q=${encodeURIComponent(q)}`);
      } else {
        rows = await api.get('/api/foods/recent');
      }
      if (!current()) return;          // a newer tab or query superseded this one
      renderList(list, rows);
    } catch (err) {
      if (!current()) return;          // and its error is just as stale
      list.innerHTML = `<div class="empty-state"><div class="empty-text">${esc(err.message)}</div></div>`;
    }
  }

  function renderList(list, rows) {
    if (rows.length === 0) {
      // "No foods found" on an empty Recent list reads as an empty database.
      const blankRecent = currentTab === 'all' && !query.trim();
      list.innerHTML = `<div class="empty-state"><div class="empty-icon">🔍</div>
        <div class="empty-text">${blankRecent
          ? 'Nothing logged yet<br><span style="font-size:12px;color:var(--text-faint)">Search above: thousands of foods are already in here</span>'
          : 'No foods found'}</div></div>`;
      return;
    }
    list.innerHTML = '';
    rows.forEach(food => list.appendChild(buildFoodItem(food)));
  }

  function buildFoodItem(food) {
    const el = document.createElement('div');
    // is-fav tints the row and its icon tile — favouriting used to REPLACE the
    // food's icon with a star, which both lost the food's identity at a glance
    // and put a second star next to the star toggle on the right.
    el.className = `food-list-item${food.is_favourite ? ' is-fav' : ''}`;
    el.innerHTML = `
      <div class="food-list-icon" style="font-size:18px">${getFoodIcon(food.name)}</div>
      <div class="food-list-info">
        <div class="food-list-name">${esc(food.name)} ${foodTagHtml(food)}</div>
        <div class="food-list-sub">${food.brand ? esc(food.brand) + ' · ' : ''}${food.calories_per_100g != null ? `${fmtE(food.calories_per_100g)} ${unitLabel()}/100g` : 'no cal data'}${isMine(food) ? ' · <span style="color:var(--accent)">by you</span>' : ''}</div>
      </div>
      <button class="fav-btn${food.is_favourite ? ' active' : ''}" data-id="${food.id}" title="Toggle favourite">
        <svg width="18" height="18" viewBox="0 0 18 18" fill="${food.is_favourite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.7">
          <path d="M9 13.5l-4.5 2.4 .86-5-3.64-3.55 5.03-.73L9 2l2.25 4.62 5.03.73-3.64 3.55.86 5z"/>
        </svg>
      </button>
    `;

    el.addEventListener('click', e => {
      if (e.target.closest('.fav-btn')) return;
      openFoodDetail(food);
    });

    el.querySelector('.fav-btn').addEventListener('click', async e => {
      e.stopPropagation();
      try {
        const { is_favourite } = await api.patch(`/api/foods/${food.id}/favourite`);
        food.is_favourite = is_favourite;
        const btn = el.querySelector('.fav-btn');
        btn.classList.toggle('active', !!is_favourite);
        btn.querySelector('path').setAttribute('fill', is_favourite ? 'currentColor' : 'none');
        el.classList.toggle('is-fav', !!is_favourite);   // row tint follows immediately
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    return el;
  }

  function openFoodDetail(food) {
    showSheet(content => {
      function renderDetail() {
        content.innerHTML = `
          <div class="sheet-header">
            <span class="sheet-title">${esc(food.name)}</span>
            <button class="sheet-close" id="detail-close">✕</button>
          </div>
          <div style="padding:0 16px">
            <div style="margin-bottom:12px">${food.brand ? `<span class="muted">${esc(food.brand)}</span> ` : ''}${foodTagHtml(food)}${isMine(food) ? ' <span class="food-tag" style="background:var(--accent-dim);color:var(--accent)">BY YOU</span>' : ''}</div>
            <div class="card" style="margin-bottom:12px">
              <div class="label" style="margin-bottom:10px">Per 100g</div>
              <div class="macro-totals-row">
                <div class="macro-total"><div class="macro-total-val num">${food.calories_per_100g != null ? fmtE(food.calories_per_100g) : '–'}</div><div class="macro-total-lbl label">${unitLabel()}</div></div>
                <div class="macro-total"><div class="macro-total-val num" style="color:var(--protein)">${food.protein_per_100g?.toFixed(1) ?? '–'}g</div><div class="macro-total-lbl label">protein</div></div>
                <div class="macro-total"><div class="macro-total-val num" style="color:var(--carbs)">${food.carbs_per_100g?.toFixed(1) ?? '–'}g</div><div class="macro-total-lbl label">carbs</div></div>
                <div class="macro-total"><div class="macro-total-val num" style="color:var(--fat)">${food.fat_per_100g?.toFixed(1) ?? '–'}g</div><div class="macro-total-lbl label">fat</div></div>
                <div class="macro-total"><div class="macro-total-val num" style="color:var(--fiber)">${food.fiber_per_100g?.toFixed(1) ?? '–'}g</div><div class="macro-total-lbl label">fiber</div></div>
              </div>
            </div>
            <div style="display:flex;gap:8px">
              ${canDeleteFood(food) ? `<button class="btn btn-secondary btn-full" id="detail-edit">✏️ Edit</button>
              <button class="btn btn-danger btn-full" id="detail-delete">Delete</button>` : '<div style="font-size:12px;color:var(--text-faint);padding:6px 0">Only the creator can edit this food.</div>'}
            </div>
          </div>
        `;
        document.getElementById('detail-close').addEventListener('click', hideSheet);
        document.getElementById('detail-edit')?.addEventListener('click', renderEdit);
        document.getElementById('detail-delete')?.addEventListener('click', async () => {
          // Backing out puts you back on the food, not out of it.
          //
          // There is one sheet element, and showSheet REPLACES its contents —
          // so raising a confirm from inside an open sheet destroys the sheet
          // underneath it. window.confirm was modal and left the detail
          // standing, so this was a silent regression of the migration away
          // from it: tap Delete by mistake, tap Cancel, and the food you were
          // reading is gone from the screen. Verified in a browser before this
          // line existed. This is the only confirm in the app raised from
          // inside a sheet; the rest are list-level.
          if (!await showConfirm({ title: `Delete "${food.name}"?`,
            body: "It'll disappear from search but your past logs stay intact.",
            cta: 'Delete', danger: true })) { showSheet(() => renderDetail()); return; }
          try {
            await api.delete(`/api/foods/${food.id}`);
            hideSheet();
            showToast('Food deleted', 'success');
            loadList();
          } catch (err) {
            showToast(err.message, 'error');
          }
        });
      }

      function renderEdit() {
        const v = (n) => n != null ? n : '';
        content.innerHTML = `
          <div class="sheet-header">
            <button id="edit-back" style="font-size:13px;color:var(--text-muted);display:flex;align-items:center;gap:4px">‹ Back</button>
            <span class="sheet-title">Edit food</span>
            <div style="width:32px"></div>
          </div>
          <div style="padding:0 16px">
            <div class="form-group">
              <label class="form-label">Name *</label>
              <input class="input" id="ef-name" value="" />
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">Brand</label>
                <input class="input" id="ef-brand" value="" />
              </div>
              <div class="form-group">
                <label class="form-label">Serving (g)</label>
                <input class="input" id="ef-srv" type="text" inputmode="decimal" value="" />
              </div>
            </div>
            <div class="label" style="margin-bottom:8px">Nutrition</div>
            <div class="nutr-table">
              <div></div>
              <div class="nutr-col-head">per 100 g</div>
              <div class="nutr-col-head" id="ef-srv-head">per serving</div>

              <div class="nutr-lbl">Energy</div>
              <input class="input nutr-input" id="ef-cal" type="text" inputmode="decimal" />
              <input class="input nutr-input" id="ef-cal-srv" type="text" inputmode="decimal" />

              <div></div>
              <div style="grid-column:span 2;display:flex;gap:4px;padding-top:2px" id="ef-cal-unit">
                <button type="button" class="eunit-btn active" data-unit="kcal">kcal</button>
                <button type="button" class="eunit-btn" data-unit="kj">kJ</button>
              </div>

              <div class="nutr-lbl">Protein</div>
              <input class="input nutr-input" id="ef-pro" type="text" inputmode="decimal" placeholder="g" />
              <input class="input nutr-input" id="ef-pro-srv" type="text" inputmode="decimal" placeholder="g" />

              <div class="nutr-lbl">Carbs</div>
              <input class="input nutr-input" id="ef-crb" type="text" inputmode="decimal" placeholder="g" />
              <input class="input nutr-input" id="ef-crb-srv" type="text" inputmode="decimal" placeholder="g" />

              <div class="nutr-lbl">Fat</div>
              <input class="input nutr-input" id="ef-fat" type="text" inputmode="decimal" placeholder="g" />
              <input class="input nutr-input" id="ef-fat-srv" type="text" inputmode="decimal" placeholder="g" />

              <div class="nutr-lbl">Fiber</div>
              <input class="input nutr-input" id="ef-fib" type="text" inputmode="decimal" placeholder="g" />
              <input class="input nutr-input" id="ef-fib-srv" type="text" inputmode="decimal" placeholder="g" />
            </div>
            <button class="btn btn-primary btn-full" id="ef-save">Save Changes</button>
          </div>
        `;
        // Set values via JS to avoid HTML-injection issues with food.name
        content.querySelector('#ef-name').value = food.name || '';
        content.querySelector('#ef-brand').value = food.brand || '';
        const efSrvInput = content.querySelector('#ef-srv');
        efSrvInput.value = food.serving_size_g ?? 100;
        content.querySelector('#ef-cal').value = v(food.calories_per_100g);
        content.querySelector('#ef-pro').value = v(food.protein_per_100g);
        content.querySelector('#ef-crb').value = v(food.carbs_per_100g);
        content.querySelector('#ef-fat').value = v(food.fat_per_100g);
        content.querySelector('#ef-fib').value = v(food.fiber_per_100g);

        const getEditCalKcal = wireEnergyUnitToggle(
          content.querySelector('#ef-cal-unit'),
          content.querySelector('#ef-cal')
        );
        const efSrvHead = content.querySelector('#ef-srv-head');
        const updateEfSrvHead = () => {
          efSrvHead.textContent = `per serving (${parseFloat(efSrvInput.value) || 100}g)`;
        };
        updateEfSrvHead();
        efSrvInput.addEventListener('input', updateEfSrvHead);
        const refreshEfSrv = wireDualNutrition(efSrvInput, [
          { per100: content.querySelector('#ef-cal'), srv: content.querySelector('#ef-cal-srv') },
          { per100: content.querySelector('#ef-pro'), srv: content.querySelector('#ef-pro-srv') },
          { per100: content.querySelector('#ef-crb'), srv: content.querySelector('#ef-crb-srv') },
          { per100: content.querySelector('#ef-fat'), srv: content.querySelector('#ef-fat-srv') },
          { per100: content.querySelector('#ef-fib'), srv: content.querySelector('#ef-fib-srv') },
        ]);
        refreshEfSrv();

        document.getElementById('edit-back').addEventListener('click', renderDetail);
        document.getElementById('ef-save').addEventListener('click', async () => {
          const name = content.querySelector('#ef-name').value.trim();
          if (!name) { showToast('Name is required', 'error'); return; }
          const body = {
            name,
            brand:             content.querySelector('#ef-brand').value.trim() || null,
            serving_size_g:    parseFloat(content.querySelector('#ef-srv').value)  || 100,
            calories_per_100g: getEditCalKcal(),
            protein_per_100g:  parseFloat(content.querySelector('#ef-pro').value)  || null,
            carbs_per_100g:    parseFloat(content.querySelector('#ef-crb').value)  || null,
            fat_per_100g:      parseFloat(content.querySelector('#ef-fat').value)  || null,
            fiber_per_100g:    parseFloat(content.querySelector('#ef-fib').value)  || null,
          };
          const btn = document.getElementById('ef-save');
          btn.disabled = true; btn.textContent = 'Saving…';
          try {
            const updated = await api.patch(`/api/foods/${food.id}`, body);
            Object.assign(food, updated);
            showToast('Food updated', 'success');
            loadList();
            renderDetail();
          } catch (err) {
            showToast(err.message, 'error');
            btn.disabled = false; btn.textContent = 'Save Changes';
          }
        });
      }

      renderDetail();
    });
  }

  function openAddCustom() {
    showSheet(content => {
      content.innerHTML = `
        <div class="sheet-header">
          <span class="sheet-title">Add Custom Food</span>
          <button class="sheet-close" id="custom-close">✕</button>
        </div>
        <div style="padding:0 16px">
          <div class="form-group">
            <label class="form-label">Name *</label>
            <input class="input" id="f-name" placeholder="e.g. Chicken Breast" />
          </div>
          <div class="form-group">
            <label class="form-label">Brand</label>
            <input class="input" id="f-brand" placeholder="Optional" />
          </div>
          <div class="form-group">
            <label class="form-label">Barcode</label>
            <input class="input" id="f-barcode" placeholder="Optional" />
          </div>
          <div class="form-group">
            <label class="form-label">Serving size (g)</label>
            <input class="input" id="f-serving" type="text" inputmode="decimal" value="100" />
          </div>
          <div class="label" style="margin-bottom:8px">Nutrition</div>
          <div class="nutr-table">
            <div></div>
            <div class="nutr-col-head">per 100 g</div>
            <div class="nutr-col-head" id="f-srv-head">per serving</div>

            <div class="nutr-lbl">Energy</div>
            <input class="input nutr-input" id="f-cal" type="text" inputmode="decimal" placeholder="0" />
            <input class="input nutr-input" id="f-cal-srv" type="text" inputmode="decimal" placeholder="0" />

            <div></div>
            <div style="grid-column:span 2;display:flex;gap:4px;padding-top:2px" id="f-cal-unit">
              <button type="button" class="eunit-btn active" data-unit="kcal">kcal</button>
              <button type="button" class="eunit-btn" data-unit="kj">kJ</button>
            </div>

            <div class="nutr-lbl">Protein</div>
            <input class="input nutr-input" id="f-pro" type="text" inputmode="decimal" placeholder="g" />
            <input class="input nutr-input" id="f-pro-srv" type="text" inputmode="decimal" placeholder="g" />

            <div class="nutr-lbl">Carbs</div>
            <input class="input nutr-input" id="f-crb" type="text" inputmode="decimal" placeholder="g" />
            <input class="input nutr-input" id="f-crb-srv" type="text" inputmode="decimal" placeholder="g" />

            <div class="nutr-lbl">Fat</div>
            <input class="input nutr-input" id="f-fat" type="text" inputmode="decimal" placeholder="g" />
            <input class="input nutr-input" id="f-fat-srv" type="text" inputmode="decimal" placeholder="g" />

            <div class="nutr-lbl">Fiber</div>
            <input class="input nutr-input" id="f-fib" type="text" inputmode="decimal" placeholder="g" />
            <input class="input nutr-input" id="f-fib-srv" type="text" inputmode="decimal" placeholder="g" />
          </div>
          <button class="btn btn-primary btn-full" id="custom-save" style="margin-top:4px">Save Food</button>
        </div>
      `;
      const getCustomCalKcal = wireEnergyUnitToggle(
        document.getElementById('f-cal-unit'),
        document.getElementById('f-cal')
      );
      const fSrvInput = document.getElementById('f-serving');
      const fSrvHead  = document.getElementById('f-srv-head');
      const updateFSrvHead = () => {
        fSrvHead.textContent = `per serving (${parseFloat(fSrvInput.value) || 100}g)`;
      };
      updateFSrvHead();
      fSrvInput.addEventListener('input', updateFSrvHead);
      wireDualNutrition(fSrvInput, [
        { per100: document.getElementById('f-cal'), srv: document.getElementById('f-cal-srv') },
        { per100: document.getElementById('f-pro'), srv: document.getElementById('f-pro-srv') },
        { per100: document.getElementById('f-crb'), srv: document.getElementById('f-crb-srv') },
        { per100: document.getElementById('f-fat'), srv: document.getElementById('f-fat-srv') },
        { per100: document.getElementById('f-fib'), srv: document.getElementById('f-fib-srv') },
      ]);

      document.getElementById('custom-close').addEventListener('click', hideSheet);
      document.getElementById('custom-save').addEventListener('click', async () => {
        const name = document.getElementById('f-name').value.trim();
        if (!name) { showToast('Name is required', 'error'); return; }
        const body = {
          name,
          brand:             document.getElementById('f-brand').value.trim()   || null,
          barcode:           document.getElementById('f-barcode').value.trim() || null,
          serving_size_g:    parseFloat(fSrvInput.value) || 100,
          calories_per_100g: getCustomCalKcal(),
          protein_per_100g:  parseFloat(document.getElementById('f-pro').value) || null,
          carbs_per_100g:    parseFloat(document.getElementById('f-crb').value) || null,
          fat_per_100g:      parseFloat(document.getElementById('f-fat').value) || null,
          fiber_per_100g:    parseFloat(document.getElementById('f-fib').value) || null,
        };
        try {
          await api.post('/api/foods', body);
          hideSheet();
          showToast('Food saved', 'success');
          loadList();
        } catch (err) {
          // 409 + a food = one with this name (or barcode) already exists.
          // Foods are shared, so this is the common case once more than one
          // person is typing in the same staples. Close and point at the
          // existing one rather than making them retype or invent a variant.
          if (err.status === 409 && err.data?.food) {
            hideSheet();
            showToast(err.message, 'info', { duration: 5000 });
            query = err.data.food.name;
            document.getElementById('foods-search').value = query;
            loadList();
          } else {
            showToast(err.message, 'error');
          }
        }
      });
    });
  }

  // Events
  const debouncedSearch = debounce(() => loadList(), 300);
  document.getElementById('foods-search').addEventListener('input', e => {
    query = e.target.value;
    debouncedSearch();
  });

  document.getElementById('foods-tabs').addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    currentTab = tab.dataset.tab;
    document.querySelectorAll('#foods-tabs .search-tab').forEach(b => b.classList.toggle('active', b === tab));
    loadList();
  });

  document.getElementById('add-custom-btn').addEventListener('click', openAddCustom);

  loadList();
}
