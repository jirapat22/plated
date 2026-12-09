// Local NZ copy of Open Food Facts (Q4, Pat 09/12/2026).
//
// Why: a barcode scan used to wait on world.openfoodfacts.org every time a
// product wasn't in our own foods table yet. Their site is often slow (or down),
// so a scan in the supermarket could hang for 8 seconds and then fail.
//
// What: once a week the app downloads ONLY the products sold in New Zealand
// (about 16,500 of them, via OFF's search API, ~17 pages) and keeps the few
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
const SEARCH_URL = 'https://world.openfoodfacts.org/api/v2/search';
const PAGE_SIZE = 1000;
const MAX_PAGES = 60;                         // safety stop (60k products) if the count ever looks wrong
const PAGE_GAP_MS = 7000;                     // OFF allows ~10 search calls a minute: stay under it
const REFRESH_EVERY_MS = 7 * 24 * 3600e3;     // weekly
const MIN_PRODUCTS = 1000;
const PARTIAL_REFRESH_MS = 24 * 3600e3;          // a partial copy is retried daily                    // a "refresh" with fewer than this is treated as broken: keep the old file
const USER_AGENT = 'Plated/1.0 (personal nutrition app)';

// Only the nutriment keys mapOFFProduct reads (per-100g ones, plus the plain
// ones it may use when the product says its basis is 100 g).
const NUTRI_KEYS = ['energy-kcal', 'proteins', 'carbohydrates', 'fat', 'fiber'];
const FIELDS = 'code,product_name,product_name_en,brands,serving_size,nutrition_data_per,nutriments';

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
  for (const k of ['product_name', 'product_name_en', 'brands', 'serving_size', 'nutrition_data_per']) {
    if (p[k]) out[k] = p[k];
  }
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

// Download every NZ product page by page and write the file in one go
// (to a temp file, then rename, so a scan never reads half a file).
// fetchImpl / wait are swappable for tests. Returns { count, complete },
// or throws (the old file is kept untouched).
//
// Partial copies (seen on the first live runs, 09/12/2026): OFF's search
// stops answering deep pages (503 / 401 from about 10,000 results in, the
// usual search-engine "max result window"), so all 16,490 NZ products can't
// be paged through. Results come most-scanned first, so the first ~10,000 are
// the ones a scan is most likely to need. If a page fails after at least
// MIN_PRODUCTS came back, that partial copy is saved (complete: false) and
// tried again after a day instead of a week. The rest still come from the
// live API at scan time, as before.
// ponytail: complete coverage needs the full dump (HF parquet / JSONL) or a
// query split into slices under 10k each; "unknown" nutrition grade alone is
// 12,049 NZ products, so the obvious split doesn't fit.
async function refresh({ dir, fetchImpl = fetch, wait = sleep, now = () => new Date() } = {}) {
  const products = {};
  let pages = 1;
  let failed = null;
  for (let page = 1; page <= Math.min(pages, MAX_PAGES) && !failed; page++) {
    if (page > 1) await wait(PAGE_GAP_MS);
    const url = `${SEARCH_URL}?countries_tags_en=new-zealand&fields=${FIELDS}&page_size=${PAGE_SIZE}&page=${page}`;
    let data = null;
    // OFF's search answers 503 when it's busy: up to 5 tries per page,
    // waiting longer each time (7s, 14s, 21s, 28s).
    for (let attempt = 1; attempt <= 5 && !data; attempt++) {
      try {
        const resp = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        data = await resp.json();
      } catch (err) {
        if (attempt === 5) { failed = `page ${page}: ${err.message}`; break; }
        await wait(PAGE_GAP_MS * attempt);
      }
    }
    if (!data) break;
    if (page === 1) pages = Math.ceil((Number(data.count) || 0) / PAGE_SIZE) || 1;
    for (const p of data.products || []) {
      const c = compact(p);
      if (c) products[c.code] = c;
    }
  }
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

module.exports = { lookup, refresh, compact, isStale, info, startWeekly, filePath, FILE_NAME };
