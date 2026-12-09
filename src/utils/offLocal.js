// Local NZ copy of Open Food Facts (Q4, Pat 09/12/2026).
//
// Why: a barcode scan used to wait on world.openfoodfacts.org every time a
// product wasn't in our own foods table yet. Their site is often slow (or down),
// so a scan in the supermarket could hang for 8 seconds and then fail.
//
// What: once a week the app downloads ONLY the products sold in New Zealand
// (about 16,500 of them, via OFF's search service, ~20 pages) and keeps the few
// fields a scan needs in one small JSON file next to the database:
//   /data/off-nz.json  →  { updated, count, products: { "<barcode>": {...} } }
// A scan then looks: our foods table → this file → the live OFF API (as before).
//
// Analogy: instead of phoning the library every time, we keep a photocopy of
// the one shelf we actually use, and refresh it weekly.
//
// The data is Open Food Facts, licensed ODbL; the scan screen says so.
// This file never touches the SQLite database.
const fs = require('fs');
const path = require('path');

const FILE_NAME = 'off-nz.json';
// search.openfoodfacts.org ("search-a-licious"), NOT world.openfoodfacts.org/api/v2/search:
// since ~09/12/2026 the old search answers anonymous callers with a 503 "Page accessible
// to users with an Open Food Facts account" page, so every refresh failed on page 1
// and the copy was never written (found 10/12/2026: /data/off-nz.json didn't exist).
const SEARCH_URL = 'https://search.openfoodfacts.org/search';
const NZ_QUERY = 'countries:"en:new-zealand"';
const PAGE_SIZE = 1000;
// The search engine only pages through the first 10,000 hits of a query (its
// "max result window"), and NZ has ~16,500. So the query is cut into slices by
// last-modified time, each small enough to page through completely.
const SLICE_MAX = 9000;
const MAX_CALLS = 120;                        // safety stop if the counts ever look wrong
const PAGE_GAP_MS = 3000;                     // be polite: one call every 3 s
const REFRESH_EVERY_MS = 7 * 24 * 3600e3;     // weekly
const MIN_PRODUCTS = 1000;                    // a "refresh" with fewer than this is treated as broken: keep the old file
const PARTIAL_REFRESH_MS = 24 * 3600e3;       // a partial copy is retried daily
const USER_AGENT = 'Plated/1.0 (personal nutrition app)';

// Only the nutriment keys mapOFFProduct reads (per-100g ones, plus the plain
// ones it may use when the product says its basis is 100 g).
const NUTRI_KEYS = ['energy-kcal', 'proteins', 'carbohydrates', 'fat', 'fiber'];
const FIELDS = 'code,product_name,product_name_en,brands,serving_size,nutrition_data_per,nutriments';

// The new search returns brands as taxonomy tags (["xx:isey", "xx:pams-finest"]);
// turn them back into the plain "Isey, Pams Finest" a scan shows.
function brandText(b) {
  if (!Array.isArray(b)) return b || null;
  const names = b.map(t => String(t).replace(/^[a-z]{2}:/, '').replace(/-/g, ' ')
    // capitalise each word, but not after an apostrophe ("Whittaker's", not "Whittaker'S")
    .replace(/(^|\s)\w/g, c => c.toUpperCase())).filter(Boolean);
  return names.length ? names.join(', ') : null;
}

function filePath(dir = process.env.DATA_DIR || './data') {
  return path.join(dir, FILE_NAME);
}

// Shrink one OFF product to what a scan needs (keeps the file small).
// Returns null for products without a usable barcode.
function compact(p) {
  const code = String(p.code || '').trim();
  if (!/^\d{8,14}$/.test(code)) return null;
  const n = p.nutriments || {};
  const nutriments = {};
  for (const k of NUTRI_KEYS) {
    if (n[`${k}_100g`] != null) nutriments[`${k}_100g`] = n[`${k}_100g`];
    if (n[k] != null) nutriments[k] = n[k];
  }
  const out = { code, nutriments };
  for (const k of ['product_name', 'product_name_en', 'serving_size', 'nutrition_data_per']) {
    if (p[k]) out[k] = p[k];
  }
  const brands = brandText(p.brands);
  if (brands) out.brands = brands;
  return out;
}

// ── Reading ──────────────────────────────────────────────────────
// The file is read once and kept in memory; if the weekly refresh replaces
// it (new modified time), the next lookup reads the new one.
let cache = { file: null, mtimeMs: 0, products: null };

function load(dir) {
  const file = filePath(dir);
  let st;
  try { st = fs.statSync(file); } catch { return null; }      // no copy yet: fine, use the live API
  if (cache.file === file && cache.mtimeMs === st.mtimeMs) return cache.products;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache = { file, mtimeMs: st.mtimeMs, products: data.products || {} };
  } catch (err) {
    console.warn(`[off-local] ignoring unreadable ${file}: ${err.message}`);
    cache = { file, mtimeMs: st.mtimeMs, products: null };
  }
  return cache.products;
}

// Find the first barcode form we have a product for.
// Returns { product, code } (product shaped like an OFF API product) or null.
function lookup(codes, dir) {
  const products = load(dir);
  if (!products) return null;
  for (const code of codes) {
    if (products[code]) return { product: products[code], code };
  }
  return null;
}

// How fresh is the copy? (for logs / the health of the weekly job)
function info(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath(dir), 'utf8'));
    return { updated: data.updated, count: data.count };
  } catch { return null; }
}

// ── Refreshing ───────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Download every NZ product slice by slice, page by page, and write the file
// in one go (to a temp file, then rename, so a scan never reads half a file).
// fetchImpl / wait are swappable for tests. Returns { count, complete, failed },
// or throws (the old file is kept untouched).
//
// Slicing: start with "all time"; if a slice has more than SLICE_MAX products
// (or the engine won't say exactly how many), cut its time range in half and
// try each half. Analogy: a librarian who will only hand over 10,000 cards at a
// time, so we ask for "cards filed before 2023", then "2023 to mid 2024", ...
// If something fails after at least MIN_PRODUCTS came back, that partial copy
// is saved (complete: false) and tried again after a day instead of a week.
async function refresh({ dir, fetchImpl = fetch, wait = sleep, now = () => new Date() } = {}) {
  const products = {};
  let failed = null;
  let calls = 0;

  // One search call, with OFF's occasional busy answers retried (3 s, 6 s, 9 s, 12 s).
  const get = async (lo, hi, page) => {
    const q = `${NZ_QUERY} AND last_modified_t:[${lo} TO ${hi}]`;
    const url = `${SEARCH_URL}?q=${encodeURIComponent(q)}&fields=${FIELDS}&page_size=${PAGE_SIZE}&page=${page}`;
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (calls++ > 0) await wait(PAGE_GAP_MS * attempt);
      if (calls > MAX_CALLS) throw new Error('too many search calls (counts look wrong)');
      try {
        const resp = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.json();
      } catch (err) {
        if (attempt === 5) throw new Error(`slice ${lo}-${hi} page ${page}: ${err.message}`);
      }
    }
  };

  // last_modified_t is in seconds; +1 day covers clock skew. Ranges are inclusive,
  // so halves are [lo, mid] and [mid + 1, hi].
  const slices = [[0, Math.floor(now().getTime() / 1000) + 86400]];
  try {
    while (slices.length) {
      const [lo, hi] = slices.shift();
      const first = await get(lo, hi, 1);
      const total = Number(first.count) || 0;
      if ((total > SLICE_MAX || first.is_count_exact === false) && hi > lo) {
        const mid = Math.floor((lo + hi) / 2);
        slices.unshift([lo, mid], [mid + 1, hi]);
        continue;
      }
      const pages = Math.ceil(Math.min(total, SLICE_MAX) / PAGE_SIZE) || 1;
      for (let page = 1; page <= pages; page++) {
        const data = page === 1 ? first : await get(lo, hi, page);
        for (const p of data.hits || data.products || []) {
          const c = compact(p);
          if (c) products[c.code] = c;
        }
      }
    }
  } catch (err) { failed = err.message; }

  const count = Object.keys(products).length;
  if (count < MIN_PRODUCTS) {
    throw new Error(failed ? `${failed} (only ${count} products by then, keeping the old copy)`
                           : `only ${count} products came back, keeping the old copy`);
  }
  const complete = !failed;
  const file = filePath(dir);
  const tmp = `${file}.tmp`;
  // `complete` sits near the start of the file so isStale can read it from the first bytes
  fs.writeFileSync(tmp, JSON.stringify({ complete, updated: now().toISOString(), count,
                                         source: 'Open Food Facts (ODbL)', note: failed || undefined, products }));
  fs.renameSync(tmp, file);
  return { count, complete, failed };
}

// Is the copy missing, a partial one older than a day, or a full one older than a week?
function isStale(dir, nowMs = Date.now()) {
  const file = filePath(dir);
  try {
    const age = nowMs - fs.statSync(file).mtimeMs;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(40);
    fs.readSync(fd, head, 0, 40, 0);
    fs.closeSync(fd);
    const partial = head.toString('utf8').startsWith('{"complete":false');
    return age > (partial ? PARTIAL_REFRESH_MS : REFRESH_EVERY_MS);
  } catch { return true; }
}

// The weekly job: checks twice a day, refreshes when the copy is a week old.
// Started from server.js in production only (tests never hit the network).
function startWeekly({ dir, firstDelayMs = 2 * 60e3 } = {}) {
  // A failed refresh (nothing saved) waits 6 hours before trying again: OFF
  // rate-limits, and hammering it hourly only makes that worse.
  let running = false;
  let retryAt = 0;
  const tick = async () => {
    if (running || Date.now() < retryAt || !isStale(dir)) return;
    running = true;
    try {
      const r = await refresh({ dir });
      console.log(`[off-local] NZ Open Food Facts copy refreshed: ${r.count} products` +
                  (r.complete ? '' : ` (partial, ${r.failed}; tries again tomorrow)`));
    } catch (err) {
      retryAt = Date.now() + 6 * 3600e3;
      console.warn(`[off-local] refresh failed (scans still use the live API, retry in 6h): ${err.message}`);
    } finally { running = false; }
  };
  setTimeout(tick, firstDelayMs).unref();
  setInterval(tick, 15 * 60e3).unref();       // cheap: just a file-age check unless a refresh is due
}

module.exports = { lookup, refresh, compact, brandText, isStale, info, startWeekly, filePath, FILE_NAME };
