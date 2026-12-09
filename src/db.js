const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const NZ_FOODS     = require('./nz-foods.json');
const AUSNUT_FOODS = require('./ausnut-foods.json');

let db;

function getDb() {
  if (!db) throw new Error('Database not initialized — call initDb() first');
  return db;
}

function initDb() {
  const dbPath = path.join(process.env.DATA_DIR || './data', 'plated.db');
  db = new DatabaseSync(dbPath);

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS foods (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      name              TEXT NOT NULL,
      brand             TEXT,
      barcode           TEXT UNIQUE,
      calories_per_100g REAL,
      protein_per_100g  REAL,
      carbs_per_100g    REAL,
      fat_per_100g      REAL,
      fiber_per_100g    REAL,
      serving_size_g    REAL    DEFAULT 100,
      source            TEXT    DEFAULT 'custom',
      -- Legacy pre-multi-profile columns. Live favouriting/use-count now lives
      -- in profile_food_stats (per-profile); these are read exactly once, by
      -- adoptOrphanData() when the first profile is created, to migrate old
      -- single-user data. Never written to since.
      is_favourite      INTEGER DEFAULT 0,
      use_count         INTEGER DEFAULT 0,
      created_at        TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS meal_sessions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      date        TEXT    NOT NULL,
      name        TEXT,
      meal_index  INTEGER NOT NULL,
      logged_at   TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS meal_entries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      meal_session_id INTEGER REFERENCES meal_sessions(id) ON DELETE CASCADE,
      food_id         INTEGER REFERENCES foods(id),
      quantity_g      REAL    NOT NULL,
      calories        REAL,
      protein         REAL,
      carbs           REAL,
      fat             REAL,
      fiber           REAL,
      logged_at       TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS weight_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      date       TEXT    NOT NULL,
      weight_kg  REAL    NOT NULL,
      note       TEXT,    -- unused: no UI sets or shows this yet
      logged_at  TEXT    DEFAULT (datetime('now'))
    );

    -- Waist beats the scale for a cut: it tracks the thing you actually want to
    -- change and ignores the 2 kg of water the scale swings on. One row per day
    -- per profile, so re-measuring the same day overwrites rather than stacks.
    CREATE TABLE IF NOT EXISTS measurements (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      date       TEXT NOT NULL,
      waist_cm   REAL NOT NULL,
      logged_at  TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (profile_id, date)
    );

    CREATE TABLE IF NOT EXISTS daily_overrides (
      profile_id INTEGER NOT NULL DEFAULT 0,
      date  TEXT NOT NULL,
      key   TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (profile_id, date, key)
    );

    -- ── Multi-profile ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS profiles (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT    NOT NULL,
      accent_color TEXT    DEFAULT '#c8b8ff',
      pass_hash    TEXT    NOT NULL,
      pass_salt    TEXT    NOT NULL,
      created_at   TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      profile_id INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Mutual profile connections (Today + History sharing). A single row per
    -- pair, always mutual: entering the other profile's connect_code IS the
    -- consent (both sides had to act — one to share the code, one to enter
    -- it) so there's no separate pending/accepted state to track.
    CREATE TABLE IF NOT EXISTS profile_connections (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_a_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      profile_b_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      created_at   TEXT DEFAULT (datetime('now')),
      UNIQUE(profile_a_id, profile_b_id)
    );

    -- What you were aiming at, and from when. profile_settings holds ONE value
    -- per key, so changing a goal silently rewrote history: a week you ran at
    -- 2,000 was suddenly judged against the 1,760 you set afterwards, and the
    -- week looked like a blowout that never happened.
    -- Keyed by day, not by change: several edits on one day collapse into the
    -- goal you ended that day with, which is the one that describes it. That
    -- also bounds the table at one row per day you actually change something.
    CREATE TABLE IF NOT EXISTS goal_history (
      profile_id     INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      effective_from TEXT    NOT NULL,          -- local YYYY-MM-DD
      calorie_goal   REAL, protein_goal REAL, carb_goal REAL, fat_goal REAL, fiber_goal REAL,
      created_at     TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (profile_id, effective_from)
    );

    CREATE TABLE IF NOT EXISTS profile_settings (
      profile_id INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
      key        TEXT NOT NULL,
      value      TEXT,
      PRIMARY KEY (profile_id, key)
    );

    CREATE TABLE IF NOT EXISTS profile_food_stats (
      profile_id   INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
      food_id      INTEGER REFERENCES foods(id) ON DELETE CASCADE,
      is_favourite INTEGER DEFAULT 0,
      use_count    INTEGER DEFAULT 0,
      last_used    TEXT,
      PRIMARY KEY (profile_id, food_id)
    );

    -- ── Leftovers: the part of a logged meal you didn't actually eat ──
    -- A batch is food you cooked in bulk and draw down over days. A leftover is
    -- a single portion you served, didn't finish, and put back — so it is used
    -- in one go rather than measured out again, and carries no cooked_g divisor.
    -- Macros are stored as the slice they were at save time rather than being
    -- re-derived from food_id later: a Quick Log leftover has no per-100g to
    -- re-derive from, and for the rest the food hasn't changed anyway.
    -- quantity_g is NULL for a Quick Log leftover, whose size is its calories.
    CREATE TABLE IF NOT EXISTS leftovers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name        TEXT    NOT NULL,
      food_id     INTEGER REFERENCES foods(id),
      quantity_g  REAL,
      calories    REAL, protein REAL, carbs REAL, fat REAL, fiber REAL,
      created_at  TEXT    DEFAULT (datetime('now'))
    );

    -- ── Meal-prep batches: totals + cooked weight, drawn down by weight ──
    CREATE TABLE IF NOT EXISTS batches (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id  INTEGER NOT NULL,
      name        TEXT    NOT NULL,
      food_id     INTEGER REFERENCES foods(id),   -- backing food used for portion entries
      calories    REAL, protein REAL, carbs REAL, fat REAL, fiber REAL,  -- whole-batch totals
      cooked_g    REAL    NOT NULL,                -- weight after cooking (the divisor)
      remaining_g REAL    NOT NULL,                -- decrements as portions are logged
      ingredients TEXT,                            -- JSON [{name, grams}] for display
      created_at  TEXT    DEFAULT (datetime('now'))
    );

    -- ── Presets: a saved recipe, or a saved set of foods ───────
    -- NOT called meal_templates. That pair of tables is DROPped unconditionally
    -- on every boot a few hundred lines below (the July removal), so reusing
    -- the name would delete this table on the next deploy.
    --
    -- One table for both kinds because they are the same thing stored: a name
    -- and a list of (food, grams). Only what USING one does differs — a 'batch'
    -- preset opens the batch builder with the ingredients filled in and the
    -- cooked weight left blank, a 'meal' preset opens a confirm sheet and lands
    -- on a day.
    CREATE TABLE IF NOT EXISTS presets (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name       TEXT    NOT NULL,
      kind       TEXT    NOT NULL,                  -- 'batch' | 'meal'
      created_at TEXT    DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS preset_items (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      preset_id  INTEGER NOT NULL REFERENCES presets(id) ON DELETE CASCADE,
      food_id    INTEGER NOT NULL REFERENCES foods(id),
      quantity_g REAL    NOT NULL,
      sort       INTEGER NOT NULL DEFAULT 0
    );

    -- ── Bug reports / feature ideas (forwarded to Orbit) ───────
    CREATE TABLE IF NOT EXISTS bug_reports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      source     TEXT    NOT NULL,                  -- frontend | backend | manual
      type       TEXT    DEFAULT 'bug_report',      -- bug_report | idea
      message    TEXT    NOT NULL,
      stack      TEXT,
      context    TEXT,                              -- JSON string
      orbit_sent INTEGER DEFAULT 0,
      created_at TEXT    DEFAULT (datetime('now'))
    );

    -- Replay protection for writes. The client stamps a one-off id on a write;
    -- if the same id arrives again the stored response is handed back instead of
    -- the work being done twice.
    --
    -- This is not only for the offline queue. It is already possible today: when
    -- a response is lost but the server committed, the phone reports "that
    -- didn't save" and the obvious move is to tap again — and logging a food
    -- both inserts an entry AND draws down batch stock, so the second tap eats
    -- 200g of a batch that only lost 100.
    --
    -- Keyed by profile as well as client_id: two profiles cannot collide, and a
    -- replay under a different profile can never read back someone else's
    -- response body.
    CREATE TABLE IF NOT EXISTS idempotency (
      client_id  TEXT    NOT NULL,
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      status     INTEGER NOT NULL,
      response   TEXT    NOT NULL,
      created_at TEXT    DEFAULT (datetime('now')),
      PRIMARY KEY (profile_id, client_id)
    );
  `);

  migrateSchema(db);

  ensureIndexes(db);

  dedupeWeightLog(db);

  // Drop replay records older than the retention window. Once at boot: the
  // table holds one short row per write and nothing here justifies a timer.
  require('./utils/idempotency').pruneIdempotency(db);

  seedNzFoods(db);

  console.log(`DB ready: ${dbPath}`);
  return db;
}

// ── Schema migration: add profile_id to per-profile tables ───────
function tableHasColumn(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}

function migrateSchema(db) {
  // Water tracking was removed entirely — drops any logged history along
  // with the feature rather than leaving a dead, unreferenced table behind.
  db.exec('DROP TABLE IF EXISTS water_log');

  // Meal templates removed the same way (user didn't use them — production
  // held zero rows when this ran). Items table first: it has a FK to
  // meal_templates, and foreign_keys is ON.
  db.exec('DROP TABLE IF EXISTS meal_template_items');
  db.exec('DROP TABLE IF EXISTS meal_templates');

  // `notes` predates this schema and nothing in the codebase has referenced it
  // for as long as it's been here. Production had the table and zero rows.
  db.exec('DROP TABLE IF EXISTS notes');

  // Settings rows left behind by features that were removed. They're inert, but
  // they ride along in every export and read as live config to anyone looking.
  db.prepare("DELETE FROM profile_settings WHERE key IN ('water_goal_ml','tdee_suggestion_dismissed_at')").run();

  // Add nullable profile_id to data tables that predate multi-profile.
  // NULL marks "orphan" rows adopted by the first profile created.
  for (const t of ['meal_sessions', 'weight_log']) {
    if (!tableHasColumn(db, t, 'profile_id')) {
      db.exec(`ALTER TABLE ${t} ADD COLUMN profile_id INTEGER`);
    }
  }

  // daily_overrides changed its primary key (now includes profile_id). If the
  // table still has the old shape, rebuild it and park rows under profile 0.
  if (!tableHasColumn(db, 'daily_overrides', 'profile_id')) {
    db.exec(`
      ALTER TABLE daily_overrides RENAME TO daily_overrides_old;
      CREATE TABLE daily_overrides (
        profile_id INTEGER NOT NULL DEFAULT 0,
        date  TEXT NOT NULL,
        key   TEXT NOT NULL,
        value TEXT,
        PRIMARY KEY (profile_id, date, key)
      );
      INSERT INTO daily_overrides (profile_id, date, key, value)
        SELECT 0, date, key, value FROM daily_overrides_old;
      DROP TABLE daily_overrides_old;
    `);
  }

  // Admin flag, food creator + soft-delete, bodyweight source
  if (!tableHasColumn(db, 'profiles', 'is_admin')) {
    db.exec('ALTER TABLE profiles ADD COLUMN is_admin INTEGER DEFAULT 0');
  }
  if (!tableHasColumn(db, 'foods', 'created_by_profile')) {
    db.exec('ALTER TABLE foods ADD COLUMN created_by_profile INTEGER');
  }
  // Q9 (Pat 09/12/2026): optional chest and arm next to the waist. Added
  // columns only (nullable), so every existing waist row stays exactly as it was.
  if (!tableHasColumn(db, 'measurements', 'chest_cm')) {
    db.exec('ALTER TABLE measurements ADD COLUMN chest_cm REAL');
  }
  if (!tableHasColumn(db, 'measurements', 'arm_cm')) {
    db.exec('ALTER TABLE measurements ADD COLUMN arm_cm REAL');
  }
  if (!tableHasColumn(db, 'foods', 'hidden')) {
    db.exec('ALTER TABLE foods ADD COLUMN hidden INTEGER DEFAULT 0');
  }
  if (!tableHasColumn(db, 'weight_log', 'source')) {
    db.exec("ALTER TABLE weight_log ADD COLUMN source TEXT DEFAULT 'manual'");
  }
  // How much of this food you had last time. The quantity sheet defaulted to
  // the food database's serving_size_g, which describes the product, not you:
  // measured against real logs, rice defaulted to 15g against a 158g average
  // over 35 entries, and egg white to 30g against 229g over 21. Every repeat
  // meant retyping. Backfilled from existing entries so it works on day one.
  if (!tableHasColumn(db, 'profile_food_stats', 'last_qty_g')) {
    db.exec('ALTER TABLE profile_food_stats ADD COLUMN last_qty_g REAL');
    db.exec(`
      UPDATE profile_food_stats SET last_qty_g = (
        SELECT me.quantity_g FROM meal_entries me
        JOIN meal_sessions ms ON ms.id = me.meal_session_id
        WHERE me.food_id = profile_food_stats.food_id
          AND ms.profile_id = profile_food_stats.profile_id
        ORDER BY me.id DESC LIMIT 1
      )
    `);
  }
  if (!tableHasColumn(db, 'profiles', 'connect_code')) {
    db.exec('ALTER TABLE profiles ADD COLUMN connect_code TEXT');
  }

  // Anchor goal history: without a first row, goalsOn() has nothing to return
  // and every past day falls back to "current", which is the behaviour this
  // table exists to stop. Stamped at today, NOT at the earliest logged day —
  // claiming today's goal applied back then is precisely the lie being fixed.
  // Anything earlier is genuinely unknown until someone supplies it.
  try {
    const { snapshotGoals } = require('./utils/goals');
    const { todayLocal, tzFor } = require('./utils/tz');
    for (const { id } of db.prepare('SELECT id FROM profiles').all()) {
      snapshotGoals(db, id, todayLocal(tzFor(db, id)));
    }
  } catch { /* non-fatal — history simply starts on the next goal change */ }

  // Sessions recorded a token, a profile and a creation time — nothing about
  // WHO was holding them. You could end other sessions but never see one, so
  // "somebody knows my code" was a thing you could respond to and never notice.
  // Existing rows keep NULLs: unknown device, and last_seen falls back to
  // created_at on read.
  for (const col of ['user_agent TEXT', 'ip TEXT', 'last_seen TEXT']) {
    const name = col.split(' ')[0];
    if (!tableHasColumn(db, 'sessions', name)) db.exec(`ALTER TABLE sessions ADD COLUMN ${col}`);
  }

  // Ensure exactly one admin exists — the first profile (e.g. the migrated one).
  const profileCount = db.prepare('SELECT COUNT(*) AS c FROM profiles').get().c;
  if (profileCount > 0) {
    const adminCount = db.prepare('SELECT COUNT(*) AS c FROM profiles WHERE is_admin = 1').get().c;
    if (adminCount === 0) {
      const first = db.prepare('SELECT id FROM profiles ORDER BY id ASC LIMIT 1').get();
      db.prepare('UPDATE profiles SET is_admin = 1 WHERE id = $id').run({ id: first.id });
    }
  }

  // bug_reports is an outbound buffer, not an archive: once a row has reached
  // Orbit it has no further use here. Nothing pruned it, so on a volume shared
  // with the food database it just grew. Delivered rows older than 90 days go;
  // anything still unsent is kept regardless of age so it can retry.
  // Cutoff built in JS: created_at is ISO ('…T…Z') and datetime('now', …) is
  // not, so the two formats don't compare correctly as strings.
  db.prepare('DELETE FROM bug_reports WHERE orbit_sent = 1 AND created_at < $cutoff')
    .run({ cutoff: new Date(Date.now() - 90 * 864e5).toISOString() });

  // Backfill PROFILE_DEFAULTS onto profiles that already existed when a new
  // default was introduced. seedProfileDefaults only ever ran at profile
  // creation, so every key added later (macro_mode, fat_multiplier, …) was
  // simply absent for existing profiles — and an absent multiplier read as
  // `parseFloat(undefined) || 0`, i.e. a fat target of 0 g with no hint why.
  // INSERT OR IGNORE means this only fills gaps and never overwrites a value
  // you've set, so it's safe to re-run on every boot.
  // Anyone who already has a profile has already set themselves up, one way or
  // another — they must not be handed a first-run wizard on the next deploy.
  // Stamped BEFORE seedProfileDefaults so its INSERT OR IGNORE can't write the
  // '0' that PROFILE_DEFAULTS gives genuinely new profiles.
  db.exec(`
    INSERT OR IGNORE INTO profile_settings (profile_id, key, value)
    SELECT id, 'onboarded', '1' FROM profiles
  `);

  for (const { id } of db.prepare('SELECT id FROM profiles').all()) {
    seedProfileDefaults(db, id);
  }
}

// Indexes for the hot read paths. Runs after migrateSchema so the profile_id
// columns (added by ALTER TABLE there) exist. Without these, every day-load,
// summary, and food-search join falls back to a full table scan and slows as
// the logs grow. PK/UNIQUE columns are already indexed; these cover the
// foreign-key joins and (profile_id, date) filters that run on every screen.
function ensureIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_meal_entries_session   ON meal_entries(meal_session_id);
    CREATE INDEX IF NOT EXISTS idx_meal_sessions_pid_date ON meal_sessions(profile_id, date);
    CREATE INDEX IF NOT EXISTS idx_weight_log_pid_date    ON weight_log(profile_id, date);
    CREATE INDEX IF NOT EXISTS idx_foods_name             ON foods(name);
    -- /api/foods/recent groups every one of a profile's entries by food_id;
    -- without this it's a full meal_entries scan that grows with the log.
    CREATE INDEX IF NOT EXISTS idx_meal_entries_food      ON meal_entries(food_id);
    -- The bug-report dedupe filters on source + created_at on every capture.
    CREATE INDEX IF NOT EXISTS idx_bug_reports_recent     ON bug_reports(source, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_connect_code ON profiles(connect_code) WHERE connect_code IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_presets_profile        ON presets(profile_id);
    CREATE INDEX IF NOT EXISTS idx_preset_items_preset    ON preset_items(preset_id);
    CREATE INDEX IF NOT EXISTS idx_profile_connections_a  ON profile_connections(profile_a_id);
    CREATE INDEX IF NOT EXISTS idx_profile_connections_b  ON profile_connections(profile_b_id);
  `);
}

// One-time cleanup for a bug where re-tapping "Update" on Today's weight card
// inserted a second row for the same day instead of correcting the first
// (POST /api/weight had no upsert; fixed to PATCH the existing entry when
// one exists for today). Collapses any (profile_id, date) group down to the
// most-recently-logged row — same "latest wins" rule GET /weight/day/:date
// already used for display, so this doesn't change what anyone was seeing.
// Cheap no-op once the duplicates are gone; safe to run on every boot.
function dedupeWeightLog(db) {
  const removed = db.prepare(`
    DELETE FROM weight_log
    WHERE id NOT IN (
      SELECT MAX(id) FROM weight_log GROUP BY profile_id, date
    )
  `).run().changes;
  if (removed > 0) console.log(`Removed ${removed} duplicate weight_log row(s) (same-day re-corrections)`);
}

// Default per-profile settings, seeded when a profile is created.
const PROFILE_DEFAULTS = [
  ['calorie_goal', '2000'], ['protein_goal', '150'], ['carb_goal', '250'],
  ['fat_goal', '65'], ['fiber_goal', '30'],
  ['ironlog_api_url', ''], ['ironlog_api_key', ''], ['ironlog_last_synced', ''],
  ['macro_mode', 'pct'], ['protein_multiplier', '2.2'], ['fat_multiplier', '0.8'],
  ['energy_unit', 'kcal'], ['phase', 'maintain'],
  ['tdee', ''], ['cut_deficit', '500'], ['bulk_surplus', '300'],
  // '0' only ever reaches a profile created from here on — migrateSchema stamps
  // every pre-existing profile '1' first.
  ['onboarded', '0'],
  // Accessibility, off by default. seedProfileDefaults re-runs for every
  // profile on boot with INSERT OR IGNORE, so existing profiles pick these up
  // without a separate migration.
  ['ui_scale', '100'], ['bold_text', '0'], ['high_contrast', '0'], ['big_targets', '0'],
  // IANA zone this profile's calendar days are reckoned in. Empty means "not
  // detected yet" and falls back to APP_TZ — which is correct for the profiles
  // that existed when everyone was in one country. The client PATCHes its real
  // zone on entry, so it self-corrects the first time someone opens the app.
  ['timezone', ''],
];

function seedProfileDefaults(db, profileId) {
  const ins = db.prepare(
    'INSERT OR IGNORE INTO profile_settings (profile_id, key, value) VALUES ($p, $k, $v)'
  );
  for (const [k, v] of PROFILE_DEFAULTS) ins.run({ p: profileId, k, v });
}

// The first profile created adopts all pre-existing single-user data:
// orphan meals/weight/overrides, the old global settings values, and any
// favourites / use-counts recorded on the shared foods table.
function adoptOrphanData(db, profileId) {
  for (const t of ['meal_sessions', 'weight_log']) {
    db.prepare(`UPDATE ${t} SET profile_id = $p WHERE profile_id IS NULL`).run({ p: profileId });
  }
  db.prepare('UPDATE daily_overrides SET profile_id = $p WHERE profile_id = 0').run({ p: profileId });

  // Overlay any saved values from the legacy global settings table.
  const hasLegacy = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'"
  ).get();
  if (hasLegacy) {
    db.prepare(`
      INSERT OR REPLACE INTO profile_settings (profile_id, key, value)
      SELECT $p, key, value FROM settings WHERE key != 'passcode_hash'
    `).run({ p: profileId });
  }

  // Carry over favourites / usage from the shared foods table.
  db.prepare(`
    INSERT OR IGNORE INTO profile_food_stats (profile_id, food_id, is_favourite, use_count)
    SELECT $p, id, is_favourite, use_count FROM foods WHERE is_favourite = 1 OR use_count > 0
  `).run({ p: profileId });

  // Inherit any IronLog connection that was configured via server env vars.
  const setPref = (key, value) => {
    if (!value) return;
    db.prepare('INSERT OR REPLACE INTO profile_settings (profile_id, key, value) VALUES ($p, $k, $v)')
      .run({ p: profileId, k: key, v: value });
  };
  setPref('ironlog_api_url', process.env.IRONLOG_API_URL?.trim());
  setPref('ironlog_api_key', process.env.IRONLOG_API_KEY?.trim());
}

function countProfiles(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM profiles').get().c;
}

// Bump this whenever the seed lists below change — it forces a one-time
// re-seed on the next startup, then boots skip the (multi-thousand-row) build
// entirely. Keeps cold start fast without losing the "add new foods on
// upgrade" behaviour.
const SEED_VERSION = '2024-nzfcd14-ausnut23-v1';

function seedNzFoods(db) {
  const seededVersion = db.prepare("SELECT value FROM settings WHERE key = 'seed_version'").get()?.value;
  if (seededVersion === SEED_VERSION) return;   // this exact seed set is already applied

  const alreadyExists = db.prepare(
    "SELECT 1 FROM foods WHERE name = $name AND source = 'nz_seed'"
  );
  const insert = db.prepare(`
    INSERT INTO foods (name, calories_per_100g, protein_per_100g, carbs_per_100g,
      fat_per_100g, fiber_per_100g, serving_size_g, source)
    VALUES ($name, $cal, $pro, $carb, $fat, $fib, $srv, 'nz_seed')
  `);

  // Curated extras not in NZFCD official data
  const extras = [
    { name:'Whey Protein Powder',        cal:380, pro:75,  carb:10,  fat:5,   fib:1,   srv:30  },
    { name:'Protein Bar',                cal:380, pro:20,  carb:38,  fat:12,  fib:4,   srv:60  },
    { name:'Protein Shake (mixed)',      cal:150, pro:25,  carb:8,   fat:2,   fib:1,   srv:350 },
    { name:'Flat White (full cream)',    cal:120, pro:6.5, carb:9,   fat:6,   fib:0,   srv:220 },
    { name:'Flat White (trim milk)',     cal:80,  pro:7,   carb:9.5, fat:1.5, fib:0,   srv:220 },
    { name:'Frozen Mixed Vegetables',    cal:55,  pro:3,   carb:10,  fat:0.3, fib:3,   srv:100 },
    { name:'Frozen Edamame (Shelled)',   cal:122, pro:11,  carb:10,  fat:5,   fib:5,   srv:150 },
    { name:'Frozen Asian Stir Fry Mix',  cal:40,  pro:2,   carb:7,   fat:0.3, fib:2,   srv:150 },
    { name:'Oat Milk',                   cal:42,  pro:1,   carb:7,   fat:1,   fib:0.5, srv:250 },
    { name:'Almond Milk (Unsweetened)',  cal:15,  pro:0.6, carb:0.3, fat:1.1, fib:0.3, srv:250 },
    { name:'Kimchi',                     cal:15,  pro:1,   carb:2.4, fat:0.5, fib:1.6, srv:50  },
    { name:'Dumplings / Gyoza (frozen)', cal:220, pro:9,   carb:25,  fat:9,   fib:1.5, srv:100 },
    { name:'Nutritional Yeast',          cal:325, pro:50,  carb:38,  fat:5,   fib:26,  srv:10  },
    { name:'Stir Fry (veg + protein)',   cal:130, pro:12,  carb:8,   fat:6,   fib:2.5, srv:200 },
    { name:'Cottage Cheese',             cal:98,  pro:11,  carb:3.4, fat:4.3, fib:0,   srv:100 },
    { name:'Collagen Powder',            cal:370, pro:90,  carb:0,   fat:0,   fib:0,   srv:10  },
    { name:'Electrolyte Powder',         cal:5,   pro:0,   carb:1,   fat:0,   fib:0,   srv:5   },
    { name:'Beef Jerky',                 cal:410, pro:33,  carb:11,  fat:25,  fib:1,   srv:30  },
    { name:'Mass Gainer Powder',         cal:400, pro:30,  carb:55,  fat:5,   fib:2,   srv:100 },
  ];

  const ALCOHOL_RE = /beer|wine|spirit|cider|whisky|vodka|rum|\bgin\b|liqueur|champagne|brandy|sake|mead/i;

  const allFoods = [
    ...extras,
    ...NZ_FOODS.map(f => ({
      name: f.name,
      cal:  f.calories_per_100g,
      pro:  f.protein_per_100g,
      carb: f.carbs_per_100g,
      fat:  f.fat_per_100g,
      fib:  f.fiber_per_100g,
      srv:  f.serving_size_g,
    })),
    // AUSNUT 2023 — skip alcoholic drinks
    ...AUSNUT_FOODS
      .filter(f => !ALCOHOL_RE.test(f.name))
      .map(f => ({
        name: f.name,
        cal:  f.calories_per_100g,
        pro:  f.protein_per_100g,
        carb: f.carbs_per_100g,
        fat:  f.fat_per_100g,
        fib:  f.fiber_per_100g,
        srv:  f.serving_size_g,
      })),
  ];

  let added = 0;
  db.exec('BEGIN TRANSACTION');
  try {
    for (const f of allFoods) {
      if (!f.name || !alreadyExists.get({ name: f.name })) {
        try {
          insert.run({ name: f.name, cal: f.cal ?? null, pro: f.pro ?? null, carb: f.carb ?? null, fat: f.fat ?? null, fib: f.fib ?? null, srv: f.srv ?? 100 });
          added++;
        } catch { /* skip duplicates */ }
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  if (added > 0) console.log('Seeded ' + added + ' foods (NZFCD 14th Ed. + AUSNUT 2023 + extras)');

  removeUnwantedSeeds(db);

  // Mark this seed set as applied so subsequent boots skip the whole build.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('seed_version', $v)").run({ v: SEED_VERSION });
}

// One-off cleanup of seeded foods that shouldn't be in a personal tracker
// (infant/toddler products, stray "Insect, raw" entry). Only removes rows
// NOTHING references, so it's safe to run on every startup.
//
// The guard used to be `use_count = 0`, and foods.use_count is the legacy
// pre-multi-profile column this file documents at the top as "Never written to
// since" — live counts live in profile_food_stats. So the condition was
// unconditionally true and the comment described a safety that did not exist.
// Inert on production today only because seedNzFoods returns early unless
// SEED_VERSION moves; but with foreign_keys ON, the first time one of these
// names is actually referenced when this runs, the DELETE raises inside
// initDb() — which server.js does not guard — and the container stops booting,
// permanently, with no route back. UNREFERENCED_SQL is the real test, and it
// is the same clause the three food sweeps use.
const UNWANTED_SEED_NAMES = [
  'Insect, raw',
  "Babyccino, from cow's milk",
  'Babyccino, from dairy milk alternative',
  'Infant formula, 6-12 months, made with water',
  'Infant formula, 6-12 months, added omega-3 fatty acids, made with water',
  'Toddler milk, added omega-3 fatty acids, made with water',
  'Toddler milk, S26 Gold, made with water',
  'Toddler milk, soy, made with water',
  'Toddler milk, goat milk, made with water',
  'Toddler milk, goat milk, added omega-3 fatty acids, made with water',
  'Infant cereal, mixed grain, added vitamins & minerals',
  'Infant cereal, mixed grains, added vitamins & minerals, made with water',
  'Infant cereal, rice, added vitamin C & Fe',
  'Infant cereal, rice, added vitamin C & Fe, made with water',
  'Infant cereal, flavoured, added vitamins & minerals',
  'Infant cereal, flavoured, added vitamins & minerals, made with water',
  'Infant cereal, flavoured, purchased ready to eat',
  'Infant custard or yoghurt, dairy, commercial',
  'Infant custard or yoghurt, dairy, no added sugar, commercial',
  'Infant food, fruit, puree or stewed',
  'Infant food, fruit & vegetable, puree or stewed',
  'Infant pasta, added Fe, all grain types, uncooked',
  'Infant pasta, added Fe, all grain types, cooked',
  'Infant rusk, teething',
  'Infant snack, bar, grain based',
  'Infant snack, sweet biscuits',
  'Infant snack, bar, fruit based',
  'Infant food, fruit, vegetable & grain, puree or stewed',
  'Infant food, meat & vegetable, puree or mash',
  'Infant food, meat, vegetable & fruit, puree or mash',
  'Infant food, meat, vegetable & grain, puree or mash',
  'Infant food, pasta dish',
  'Infant food, rice dish',
  'Infant food, vegetables, puree or mash',
];

function removeUnwantedSeeds(db) {
  const { UNREFERENCED_SQL } = require('./utils/foodAccess');
  const del = db.prepare(
    `DELETE FROM foods WHERE name = $name AND source = 'nz_seed' AND ${UNREFERENCED_SQL}`
  );
  let removed = 0;
  for (const name of UNWANTED_SEED_NAMES) {
    removed += del.run({ name }).changes;
  }
  if (removed > 0) console.log(`Removed ${removed} unwanted seed foods (infant/toddler products, etc.)`);
}

// Can `viewerId` see `targetId`'s Today/History data? Always true for self;
// otherwise requires an accepted profile_connections row between the two
// (row is symmetric — connecting via code creates exactly one row, direction
// doesn't matter for viewing).
function canView(db, viewerId, targetId) {
  if (viewerId === targetId) return true;
  const row = db.prepare(`
    SELECT 1 FROM profile_connections
    WHERE (profile_a_id = $a AND profile_b_id = $b) OR (profile_a_id = $b AND profile_b_id = $a)
  `).get({ a: viewerId, b: targetId });
  return !!row;
}

module.exports = { initDb, getDb, seedProfileDefaults, adoptOrphanData, countProfiles, canView };
