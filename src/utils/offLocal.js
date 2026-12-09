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
const MIN_PRODUCTS = 1000;                    // a "refresh" with fewer than this is treated as broken: keep the old file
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
// fetchImpl / wait are swappable for tests. Returns the number saved,
// or throws (the old file is kept untouched).
async function refresh({ dir, fetchImpl = fetch, wait = sleep, now = () => new Date() } = {}) {
  const products = {};
  let pages = 1;
  for (let page = 1; page <= Math.min(pages, MAX_PAGES); page++) {
    if (page > 1) await wait(PAGE_GAP_MS);
    const url = `${SEARCH_URL}?countries_tags_en=new-zealand&fields=${FIELDS}&page_size=${PAGE_SIZE}&page=${page}`;
    let data = null;
    // OFF's search answers 503 when it's busy (seen on the first live run, page 6 of 17):
    // up to 5 tries per page, waiting longer each time (7s, 14s, 21s, 28s).
    for (let attempt = 1; attempt <= 5 && !data; attempt++) {
      try {
        const resp = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        data = await resp.json();
      } catch (err) {
        if (attempt === 5) throw new Error(`page ${page}: ${err.message}`);
        await wait(PAGE_GAP_MS * attempt);
      }
    }
    if (page === 1) pages = Math.ceil((Number(data.count) || 0) / PAGE_SIZE) || 1;
    for (const p of data.products || []) {
      const c = compact(p);
      if (c) products[c.code] = c;
    }
  }
  const count = Object.keys(products).length;
  if (count < MIN_PRODUCTS) throw new Error(`only ${count} products came back, keeping the old copy`);
  const file = filePath(dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ updated: now().toISOString(), count, source: 'Open Food Facts (ODbL)', products }));
  fs.renameSync(tmp, file);
  return count;
}

// Is the copy missing or older than a week?
function isStale(dir, nowMs = Date.now()) {
  try { return nowMs - fs.statSync(filePath(dir)).mtimeMs > REFRESH_EVERY_MS; }
  catch { return true; }
}

// The weekly job: checks twice a day, refreshes when the copy is a week old.
// Started from server.js in production only (tests never hit the network).
function startWeekly({ dir, firstDelayMs = 2 * 60e3 } = {}) {
  // A failed refresh tries again in an hour (not at the next 12-hour check),
  // so one busy moment at OFF doesn't leave scans without the copy for half a day.
  let running = false;
  let retryAt = 0;
  const tick = async () => {
    if (running || Date.now() < retryAt || !isStale(dir)) return;
    running = true;
    try {
      const n = await refresh({ dir });
      console.log(`[off-local] NZ Open Food Facts copy refreshed: ${n} products`);
    } catch (err) {
      retryAt = Date.now() + 3600e3;
      console.warn(`[off-local] refresh failed (scans still use the live API, retry in 1h): ${err.message}`);
    } finally { running = false; }
  };
  setTimeout(tick, firstDelayMs).unref();
  setInterval(tick, 15 * 60e3).unref();       // cheap: just a file-age check unless a refresh is due
}

module.exports = { lookup, refresh, compact, isStale, info, startWeekly, filePath, FILE_NAME };
