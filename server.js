import express from "express";
import Database from "better-sqlite3";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import crypto from "crypto";
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from "fs";

// Logic shared with the browser — see lib/units.js. Served at /lib below so the
// front end runs the exact same code rather than a second copy of the rules.
import { norm, isTapWater } from "./lib/units.js";
import { planConsumption } from "./lib/pantry.js";
import { expiryLabel } from "./lib/expiry.js";
import { summarizeSpend } from "./lib/spend.js";
import { eatAtMs, mealTimes, thawAtMs, isDue, localDay, REMINDER_WINDOW_MS } from "./lib/schedule.js";
import { weekDates, normalizeProposal, summarizePlan, cookedRecipes, batchSize } from "./lib/planner.js";
import { planShoppingList, estimateListCost, topUpList } from "./lib/shopping.js";
import { findDuplicateRecipe, waterFromSteps } from "./lib/recipes.js";
import { expiryDigest, DIGEST_HOUR } from "./lib/waste.js";
import { readBackup, planRestore, describeRestore, BACKUP_VERSION } from "./lib/backup.js";
import { cleanOps } from "./lib/offline.js";
import { parseEpub, splitIntoParts, halve, titleKey, fuller, usableRecipe, pdfRanges, MAX_PARTS } from "./lib/cookbook.js";
import { unzipSync } from "fflate";
import { WIKIBOOKS_API, WIKIBOOKS_LICENSE, GUTENBERG_LICENSE, GUTENBERG_BOOKS, USER_AGENT, LIBRARY_BOOKS,
  bookFor, bookTitle, pageText, sourcesIn, worthReading, gutenbergEpubUrl, recipeSummary } from "./lib/library.js";
import { PDFDocument } from "pdf-lib";
import { speakable } from "./lib/speech.js";
import { readWalmartLink, resolveShortLink, productKey } from "./lib/walmart.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "25mb" })); // photos arrive as base64 in the body

// Changes on every deploy, so an open app can tell it's out of date and reload.
// Railway sets the commit; anywhere else, the moment this server started.
const VERSION = (process.env.RAILWAY_GIT_COMMIT_SHA || "").slice(0, 7) || `dev-${Date.now().toString(36)}`;

// The page and the /lib modules it imports are fetched separately, and the
// service worker can answer any of them from its cache. A new page next to an
// old cached module fails to start at all ("binding not found"). So every
// import is sent out tagged with this version: a page only ever loads the
// modules it shipped with, and a cached page finds its own in the cache.
const stampImports = (src) =>
  src.replace(/(from\s*")((?:\/lib\/|\.\/)[\w-]+\.js)(")/g, `$1$2?v=${VERSION}$3`);
const libCache = new Map();
app.get("/lib/:file", (req, res, next) => {
  const file = req.params.file;
  if (!/^[\w-]+\.js$/.test(file)) return next();
  let src = libCache.get(file);
  if (src === undefined) {
    try { src = stampImports(readFileSync(join(__dirname, "lib", file), "utf8")); } catch { return next(); }
    libCache.set(file, src);
  }
  res.setHeader("Cache-Control", "no-cache");
  res.type("application/javascript").send(src);
});
app.use("/lib", express.static(join(__dirname, "lib")));

// The page is stamped with the version it came from, so even a copy the
// service worker served from its cache knows how old it is.
const INDEX_HTML = stampImports(readFileSync(join(__dirname, "public", "index.html"), "utf8"))
  .replaceAll("__APP_VERSION__", VERSION);
app.get(["/", "/index.html"], (_, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(INDEX_HTML);
});
app.use(
  express.static(join(__dirname, "public"), {
    setHeaders(res, path) {
      if (path.endsWith(".webmanifest")) res.setHeader("Content-Type", "application/manifest+json");
      // Let the service worker update promptly instead of being cached hard by the browser.
      if (path.endsWith("sw.js")) res.setHeader("Cache-Control", "no-cache");
    },
  })
);

// ---------- database ----------
// Railway wipes the container filesystem on redeploy. Mount a volume and set
// DB_PATH to a path inside it (e.g. /data/pantry.db) for durable storage.
const DB_PATH = process.env.DB_PATH || join(__dirname, "pantry.db");
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS pantry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    base REAL NOT NULL DEFAULT 0,      -- amount on hand in base_unit
    base_unit TEXT NOT NULL DEFAULT 'count',
    pkg_label TEXT DEFAULT 'each',     -- what one package looks like
    pkg_base REAL NOT NULL DEFAULT 1   -- base_unit per package
  );
  CREATE TABLE IF NOT EXISTS list (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    packages REAL NOT NULL DEFAULT 1,  -- whole packages to buy
    base_unit TEXT NOT NULL DEFAULT 'count',
    pkg_label TEXT DEFAULT 'each',
    pkg_base REAL NOT NULL DEFAULT 1,
    checked INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS recipes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    source_url TEXT DEFAULT '',
    ingredients TEXT NOT NULL,   -- JSON array of parsed ingredient objects
    steps TEXT NOT NULL,         -- JSON array of step strings
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    pw_hash TEXT NOT NULL,       -- scrypt hash, hex
    pw_salt TEXT NOT NULL,       -- per-user salt, hex
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,      -- random session id (in an httpOnly cookie)
    user_id INTEGER NOT NULL,
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_subs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,   -- the push service URL; also acts as the device's secret
    tz_offset INTEGER NOT NULL DEFAULT 0, -- Date.getTimezoneOffset() on that device
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sent_reminders (
    key TEXT PRIMARY KEY,            -- meal + kind + fire time, so a rescheduled meal re-fires
    user_id INTEGER NOT NULL,
    sent INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    price REAL NOT NULL DEFAULT 0,   -- what this line cost, in dollars
    packages REAL NOT NULL DEFAULT 1,-- how many packages that price covered
    ym TEXT NOT NULL,                -- 'YYYY-MM' local month, so totals bucket in the user's timezone
    bought INTEGER NOT NULL,
    source TEXT DEFAULT 'receipt'
  );
  CREATE TABLE IF NOT EXISTS meal_plan (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,          -- 'YYYY-MM-DD' local day the meal is planned for
    meal_time TEXT DEFAULT '',   -- 'HH:MM' target time to eat (optional)
    recipe_id INTEGER,           -- saved recipe, or null for a free-text note
    title TEXT NOT NULL,         -- snapshot of the recipe title (survives recipe deletion)
    kind TEXT NOT NULL DEFAULT 'cook',  -- 'cook' (made that night) or 'leftover'
    servings REAL NOT NULL DEFAULT 1,   -- nights this cook feeds; 1 on a leftover night
    cook_date TEXT DEFAULT '',   -- on a leftover night, the day it was cooked
    created INTEGER NOT NULL
  );
  -- Cookbooks everyone on the server can browse (see "cookbooks" below). The
  -- book is read in parts, kept in cookbook_parts until read so a restart
  -- picks up where it left off; the original file itself is never stored.
  CREATE TABLE IF NOT EXISTS cookbooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    author TEXT DEFAULT '',
    added_by INTEGER NOT NULL,
    created INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'reading',   -- reading | ready | failed
    parts_total INTEGER NOT NULL DEFAULT 0,
    parts_done INTEGER NOT NULL DEFAULT 0,
    parts_failed INTEGER NOT NULL DEFAULT 0,
    error TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS cookbook_parts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cookbook_id INTEGER NOT NULL,
    seq REAL NOT NULL,            -- reading order; a halved part slots in between
    chapter TEXT DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'text',   -- text | pdf (base64 of a few pages)
    body TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'todo',  -- todo | done | failed
    tries INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS cookbook_recipes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cookbook_id INTEGER NOT NULL,
    seq REAL NOT NULL,            -- order in the book
    chapter TEXT DEFAULT '',
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    ingredients TEXT NOT NULL,
    steps TEXT NOT NULL,
    nutrition TEXT DEFAULT '',
    prep_min INTEGER DEFAULT 0,
    cook_min INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS cookbook_recipes_book ON cookbook_recipes(cookbook_id, seq);
  CREATE TABLE IF NOT EXISTS walmart_items (
    user_id INTEGER NOT NULL,
    key TEXT NOT NULL,           -- productKey(name): what a list item is matched by
    name TEXT NOT NULL,          -- the list item as it was written when picked
    item_id TEXT NOT NULL,       -- Walmart's item number, as in walmart.com/ip/<name>/<number>
    title TEXT DEFAULT '',       -- the product's name, read from its address
    updated INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
  );
`);

// ---------- migration ----------
// Earlier versions of this app created `pantry`/`list` with a qty/unit schema.
// CREATE TABLE IF NOT EXISTS won't alter an existing table, so a database from
// an old deploy is missing the new columns. Detect that and rebuild.
function columns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}
// One-time data fixes, each recorded by name so it runs once per database —
// a later edit by the user (say, deleting the water line) is never undone.
db.exec("CREATE TABLE IF NOT EXISTS data_fixes (name TEXT PRIMARY KEY, ran_at TEXT)");
function onceOnly(name, fn) {
  if (db.prepare("SELECT 1 FROM data_fixes WHERE name = ?").get(name)) return;
  db.transaction(() => {
    const changed = fn();
    db.prepare("INSERT INTO data_fixes (name, ran_at) VALUES (?, datetime('now'))").run(name);
    if (changed) console.log(`data fix ${name}: updated ${changed} row(s)`);
  })();
}

// Recipes imported while the importer skipped water: rebuild the water line
// from each recipe's own steps (see waterFromSteps). Recipes that already list
// water, or whose steps never use it, are left alone.
function backfillWater() {
  onceOnly("2026-12-water-from-steps", () => {
    const upd = db.prepare("UPDATE recipes SET ingredients = ? WHERE id = ?");
    let changed = 0;
    for (const r of db.prepare("SELECT id, ingredients, steps FROM recipes").all()) {
      let ings, steps;
      try { ings = JSON.parse(r.ingredients); steps = JSON.parse(r.steps); } catch { continue; }
      if (!Array.isArray(ings) || ings.some((i) => i && isTapWater(i.name))) continue;
      const water = waterFromSteps(steps);
      if (!water) continue;
      upd.run(JSON.stringify([...ings, water]), r.id);
      changed++;
    }
    return changed;
  });
}

function migrate() {
  // list: needs `packages`; old schema had `qty`
  const listCols = columns("list");
  if (!listCols.includes("packages")) {
    db.exec("ALTER TABLE list RENAME TO list_old");
    db.exec(`CREATE TABLE list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      packages REAL NOT NULL DEFAULT 1,
      base_unit TEXT NOT NULL DEFAULT 'count',
      pkg_label TEXT DEFAULT 'each',
      pkg_base REAL NOT NULL DEFAULT 1,
      checked INTEGER NOT NULL DEFAULT 0
    )`);
    // carry over names + checked state; old qty/unit don't map cleanly to packages, so default to 1 pkg
    const oldCols = columns("list_old");
    if (oldCols.includes("name")) {
      const rows = db.prepare("SELECT * FROM list_old").all();
      const ins = db.prepare("INSERT INTO list (name,packages,base_unit,pkg_label,pkg_base,checked) VALUES (?,?,?,?,?,?)");
      for (const r of rows) ins.run(r.name, 1, "count", r.unit || "each", 1, r.checked ? 1 : 0);
    }
    db.exec("DROP TABLE list_old");
  }
  // pantry: needs `base`; old schema had `qty`
  const pantryCols = columns("pantry");
  if (!pantryCols.includes("base")) {
    db.exec("ALTER TABLE pantry RENAME TO pantry_old");
    db.exec(`CREATE TABLE pantry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base REAL NOT NULL DEFAULT 0,
      base_unit TEXT NOT NULL DEFAULT 'count',
      pkg_label TEXT DEFAULT 'each',
      pkg_base REAL NOT NULL DEFAULT 1
    )`);
    const oldCols = columns("pantry_old");
    if (oldCols.includes("name")) {
      const rows = db.prepare("SELECT * FROM pantry_old").all();
      const ins = db.prepare("INSERT INTO pantry (name,base,base_unit,pkg_label,pkg_base) VALUES (?,?,?,?,?)");
      // old qty becomes base in a generic unit; pkg_base=1 so it still reads sensibly
      for (const r of rows) ins.run(r.name, Number(r.qty) || 0, "count", r.unit || "each", 1);
    }
    db.exec("DROP TABLE pantry_old");
  }
  // recipes: add nutrition column (JSON) if missing — ALTER is safe, keeps data
  if (!columns("recipes").includes("nutrition")) {
    db.exec("ALTER TABLE recipes ADD COLUMN nutrition TEXT DEFAULT ''");
  }
  // recipes: store the uploaded photos (JSON array of data URLs) so a photo
  // recipe's "source" can show the original images.
  if (!columns("recipes").includes("photos")) {
    db.exec("ALTER TABLE recipes ADD COLUMN photos TEXT DEFAULT ''");
  }
  // recipes: estimated prep & cook time (minutes) for schedule "start cooking" math
  if (!columns("recipes").includes("prep_min")) db.exec("ALTER TABLE recipes ADD COLUMN prep_min INTEGER DEFAULT 0");
  if (!columns("recipes").includes("cook_min")) db.exec("ALTER TABLE recipes ADD COLUMN cook_min INTEGER DEFAULT 0");
  // Owners can publish individual recipes to the account-wide community book.
  // Private is the safe default for every recipe saved before this feature.
  if (!columns("recipes").includes("is_public")) db.exec("ALTER TABLE recipes ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0");
  // pantry: expiration tracking — when it was added, how it's stored, and the
  // per-storage shelf life (JSON: {pantry,fridge,freezer,thawed} in days).
  const pc = columns("pantry");
  if (!pc.includes("added")) db.exec(`ALTER TABLE pantry ADD COLUMN added INTEGER DEFAULT 0`);
  if (!pc.includes("storage")) db.exec(`ALTER TABLE pantry ADD COLUMN storage TEXT DEFAULT ''`);
  if (!pc.includes("shelf_life")) db.exec(`ALTER TABLE pantry ADD COLUMN shelf_life TEXT DEFAULT ''`);
  // meal_plan: cook-once-eat-twice. An existing row is a night that cooks for
  // itself, which is what the defaults say.
  const mc = columns("meal_plan");
  if (!mc.includes("kind")) db.exec(`ALTER TABLE meal_plan ADD COLUMN kind TEXT NOT NULL DEFAULT 'cook'`);
  if (!mc.includes("servings")) db.exec(`ALTER TABLE meal_plan ADD COLUMN servings REAL NOT NULL DEFAULT 1`);
  if (!mc.includes("cook_date")) db.exec(`ALTER TABLE meal_plan ADD COLUMN cook_date TEXT DEFAULT ''`);
  // multi-user: tag each data row with its owner. Existing rows default to
  // user_id 0 ("unclaimed"); the first account created adopts them all.
  for (const t of ["pantry", "list", "recipes"]) {
    if (!columns(t).includes("user_id")) db.exec(`ALTER TABLE ${t} ADD COLUMN user_id INTEGER DEFAULT 0`);
  }
  // list: the id a phone gave an item it added while offline (see lib/offline.js).
  // Unique per account, so a sync batch that's sent twice can't add it twice.
  if (!columns("list").includes("client_id")) db.exec(`ALTER TABLE list ADD COLUMN client_id TEXT DEFAULT ''`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS list_client_id ON list(user_id, client_id) WHERE client_id <> ''`);
  // list: the store section someone moved an item to; '' = use the guess from lib/aisles.js
  if (!columns("list").includes("section")) db.exec(`ALTER TABLE list ADD COLUMN section TEXT DEFAULT ''`);
  // recipes: the cookbook recipe a saved recipe was copied from, if any
  if (!columns("recipes").includes("from_book_recipe")) db.exec(`ALTER TABLE recipes ADD COLUMN from_book_recipe INTEGER DEFAULT 0`);
  // cookbooks from the free recipe library: where they came from, their licence,
  // and each recipe's own page (attribution, and the "source" link)
  const cb = columns("cookbooks");
  if (!cb.includes("license")) db.exec(`ALTER TABLE cookbooks ADD COLUMN license TEXT DEFAULT ''`);
  if (!cb.includes("library_key")) db.exec(`ALTER TABLE cookbooks ADD COLUMN library_key TEXT DEFAULT ''`);
  if (!columns("cookbook_recipes").includes("source_url")) db.exec(`ALTER TABLE cookbook_recipes ADD COLUMN source_url TEXT DEFAULT ''`);
}
migrate();
backfillWater();

// ---------- auth ----------
const INVITE_CODE = process.env.INVITE_CODE || ""; // required to register
const COOKIE = "pantry_session";

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function newToken() { return crypto.randomBytes(32).toString("hex"); }

// Parse the session cookie and attach req.userId (or null).
app.use((req, _res, next) => {
  const raw = req.headers.cookie || "";
  const m = raw.split(";").map((c) => c.trim()).find((c) => c.startsWith(COOKIE + "="));
  req.userId = null;
  if (m) {
    const token = m.slice(COOKIE.length + 1);
    const s = db.prepare("SELECT user_id FROM sessions WHERE token=?").get(token);
    if (s) req.userId = s.user_id;
  }
  next();
});

// Gate for all data routes: must be logged in.
function requireAuth(req, res, next) {
  if (!req.userId) return res.status(401).json({ error: "not logged in" });
  next();
}

function setSessionCookie(res, token) {
  // httpOnly so JS can't read it; SameSite=Lax; Secure in production (HTTPS on Railway).
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie",
    `${COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax${secure}`);
}

app.post("/api/register", (req, res) => {
  const username = (req.body.username || "").trim().toLowerCase();
  const password = req.body.password || "";
  const invite = req.body.invite || "";
  if (!username || !password) return res.status(400).json({ error: "username and password required" });
  if (username.length < 3) return res.status(400).json({ error: "username must be at least 3 characters" });
  if (password.length < 6) return res.status(400).json({ error: "password must be at least 6 characters" });
  if (INVITE_CODE && invite !== INVITE_CODE) return res.status(403).json({ error: "invalid invite code" });
  if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username))
    return res.status(409).json({ error: "that username is taken" });

  const salt = crypto.randomBytes(16).toString("hex");
  const pw_hash = hashPassword(password, salt);
  const isFirst = !db.prepare("SELECT 1 FROM users LIMIT 1").get();
  const info = db.prepare("INSERT INTO users (username,pw_hash,pw_salt,created) VALUES (?,?,?,?)")
    .run(username, pw_hash, salt, Date.now());
  const userId = info.lastInsertRowid;

  // The very first account adopts all pre-existing (unclaimed) data.
  if (isFirst) {
    for (const t of ["pantry", "list", "recipes"])
      db.prepare(`UPDATE ${t} SET user_id=? WHERE user_id=0 OR user_id IS NULL`).run(userId);
  }

  const token = newToken();
  db.prepare("INSERT INTO sessions (token,user_id,created) VALUES (?,?,?)").run(token, userId, Date.now());
  setSessionCookie(res, token);
  res.json({ username, adopted: isFirst });
});

app.post("/api/login", (req, res) => {
  const username = (req.body.username || "").trim().toLowerCase();
  const password = req.body.password || "";
  const u = db.prepare("SELECT * FROM users WHERE username=?").get(username);
  if (!u) return res.status(401).json({ error: "wrong username or password" });
  const attempt = hashPassword(password, u.pw_salt);
  const ok = crypto.timingSafeEqual(Buffer.from(attempt, "hex"), Buffer.from(u.pw_hash, "hex"));
  if (!ok) return res.status(401).json({ error: "wrong username or password" });
  const token = newToken();
  db.prepare("INSERT INTO sessions (token,user_id,created) VALUES (?,?,?)").run(token, u.id, Date.now());
  setSessionCookie(res, token);
  res.json({ username: u.username });
});

app.post("/api/logout", (req, res) => {
  const raw = req.headers.cookie || "";
  const m = raw.split(";").map((c) => c.trim()).find((c) => c.startsWith(COOKIE + "="));
  if (m) db.prepare("DELETE FROM sessions WHERE token=?").run(m.slice(COOKIE.length + 1));
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secure}`);
  res.json({ ok: true });
});

// Who am I (used by the app on load to decide login vs app).
app.get("/api/me", (req, res) => {
  if (!req.userId) return res.json({ user: null, needsInvite: !!INVITE_CODE });
  const u = db.prepare("SELECT username FROM users WHERE id=?").get(req.userId);
  // The server's owner is the first account created (it adopted the data that
  // came before accounts, and it alone can add the free recipe library).
  const owner = db.prepare("SELECT id, username FROM users ORDER BY id LIMIT 1").get();
  res.json({ user: u ? u.username : null, needsInvite: !!INVITE_CODE,
    owner: owner ? owner.username : null, is_owner: !!owner && owner.id === req.userId });
});

// ---------- pantry API ----------
app.get("/api/pantry", requireAuth, (req, res) => res.json(
  db.prepare("SELECT * FROM pantry WHERE user_id=? ORDER BY name").all(req.userId)
    .map((r) => ({ ...r, shelf_life: r.shelf_life ? JSON.parse(r.shelf_life) : null }))));
app.post("/api/pantry", requireAuth, (req, res) => {
  const { name, base = 0, base_unit = "count", pkg_label = "each", pkg_base = 1,
    storage = "", shelf_life = null } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "name required" });
  const info = db.prepare(
    "INSERT INTO pantry (name,base,base_unit,pkg_label,pkg_base,added,storage,shelf_life,user_id) VALUES (?,?,?,?,?,?,?,?,?)"
  ).run(name.trim(), base, base_unit, pkg_label, pkg_base, Date.now(), storage,
    shelf_life ? JSON.stringify(shelf_life) : "", req.userId);
  res.json({ id: info.lastInsertRowid });
});
app.patch("/api/pantry/:id", requireAuth, (req, res) => {
  const cur = db.prepare("SELECT * FROM pantry WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!cur) return res.status(404).json({ error: "not found" });
  const base = req.body.base != null ? req.body.base : cur.base;
  const storage = req.body.storage != null ? req.body.storage : cur.storage;
  const added = req.body.resetAdded ? Date.now() : cur.added;
  db.prepare("UPDATE pantry SET base=?, storage=?, added=? WHERE id=? AND user_id=?")
    .run(base, storage, added, req.params.id, req.userId);
  res.json({ ok: true });
});
app.delete("/api/pantry/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM pantry WHERE id=? AND user_id=?").run(req.params.id, req.userId);
  res.json({ ok: true });
});

// Take `useBase` base-units of one item out of a user's stock, oldest batch
// first. A batch that hits zero is deleted; the rest keep their remaining
// amount. Returns how much was actually removed (less than asked if short).
// The arithmetic lives in planConsumption so it can be tested without a database.
function consumePantry(userId, name, useBase) {
  const batches = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(userId)
    .filter((p) => norm(p.name) === norm(name));
  const { removed, updates, deletes } = planConsumption(batches, useBase);
  for (const id of deletes) db.prepare("DELETE FROM pantry WHERE id=?").run(id);
  for (const u of updates) db.prepare("UPDATE pantry SET base=? WHERE id=?").run(u.left, u.id);
  return removed;
}

// Manually use up part of an item (spilled, ate some, cooked off-recipe) without
// wiping out the whole stock. Body: {name, use_base} in base units.
app.post("/api/pantry/use", requireAuth, (req, res) => {
  const { name, use_base } = req.body;
  const amt = Number(use_base);
  if (!name?.trim()) return res.status(400).json({ error: "name required" });
  if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: "amount must be greater than 0" });
  const removed = db.transaction(() => consumePantry(req.userId, name.trim(), amt))();
  if (removed <= 0) return res.status(404).json({ error: "nothing in stock for that item" });
  res.json({ ok: true, removed });
});

// ---------- list API ----------
app.get("/api/list", requireAuth, (req, res) =>
  res.json(db.prepare("SELECT * FROM list WHERE user_id=? ORDER BY id").all(req.userId)));
app.post("/api/list", requireAuth, (req, res) => {
  const { name, packages = 1, base_unit = "count", pkg_label = "each", pkg_base = 1 } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "name required" });
  const info = db.prepare("INSERT INTO list (name,packages,base_unit,pkg_label,pkg_base,checked,user_id) VALUES (?,?,?,?,?,0,?)")
    .run(name.trim(), packages, base_unit, pkg_label, pkg_base, req.userId);
  res.json({ id: info.lastInsertRowid });
});
app.patch("/api/list/:id", requireAuth, (req, res) => {
  const row = db.prepare("SELECT * FROM list WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!row) return res.status(404).json({ error: "not found" });
  const packages = req.body.packages ?? row.packages;
  const checked = req.body.checked ?? row.checked;
  db.prepare("UPDATE list SET packages=?, checked=? WHERE id=? AND user_id=?").run(packages, checked ? 1 : 0, req.params.id, req.userId);
  res.json({ ok: true });
});
app.delete("/api/list/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM list WHERE id=? AND user_id=?").run(req.params.id, req.userId);
  res.json({ ok: true });
});

// Move bought list rows into the pantry (packages * pkg_base each), then drop them from the list.
function moveToPantry(userId, rows) {
  for (const b of rows) {
    const addBase = +(b.packages * b.pkg_base).toFixed(2);
    db.prepare("INSERT INTO pantry (name,base,base_unit,pkg_label,pkg_base,added,storage,shelf_life,user_id) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(b.name, addBase, b.base_unit, b.pkg_label, b.pkg_base, Date.now(), "", "", userId);
    db.prepare("DELETE FROM list WHERE id=? AND user_id=?").run(b.id, userId);
  }
}

// move all checked list items into pantry (adds packages * pkg_base to stock), then clear them
app.post("/api/purchase", requireAuth, (req, res) => {
  const bought = db.prepare("SELECT * FROM list WHERE checked=1 AND user_id=?").all(req.userId);
  db.transaction(() => moveToPantry(req.userId, bought))();
  res.json({ ok: true, moved: bought.length });
});

// The phone's outbox of list changes, made while it may have been offline (see
// lib/offline.js). Applied in order, in one transaction, and answered with the
// whole list as it now stands. Every op is safe to apply twice: an add carries
// the phone's own id, and a set/delete/purchase on a row that's gone does
// nothing — so when a reply is lost and the phone sends the batch again, the
// list comes out the same. A purchase only moves the rows it names, not
// whatever another device has ticked in the meantime.
app.post("/api/list/sync", requireAuth, (req, res) => {
  const ops = cleanOps(req.body && req.body.ops);
  if (!ops) return res.status(400).json({ error: "ops must be a list" });
  const uid = req.userId;
  const find = (ref) => typeof ref === "number"
    ? db.prepare("SELECT * FROM list WHERE id=? AND user_id=?").get(ref, uid)
    : db.prepare("SELECT * FROM list WHERE client_id=? AND user_id=?").get(ref, uid);
  let moved = 0;
  db.transaction(() => {
    for (const o of ops) {
      if (o.op === "add") {
        if (find(o.ref)) continue;
        db.prepare("INSERT INTO list (name,packages,base_unit,pkg_label,pkg_base,checked,user_id,client_id,section) VALUES (?,?,?,?,?,0,?,?,?)")
          .run(o.name, o.packages, o.base_unit, o.pkg_label, o.pkg_base, uid, o.ref, o.section);
      } else if (o.op === "set") {
        const row = find(o.ref);
        if (!row) continue;
        db.prepare("UPDATE list SET packages=?, checked=?, section=? WHERE id=?")
          .run(o.packages ?? row.packages, o.checked ?? row.checked, o.section ?? row.section ?? "", row.id);
      } else if (o.op === "delete") {
        const row = find(o.ref);
        if (row) db.prepare("DELETE FROM list WHERE id=?").run(row.id);
      } else if (o.op === "purchase") {
        const byId = new Map();
        for (const r of o.refs.map(find)) if (r && r.checked) byId.set(r.id, r); // one row, named twice, moves once
        const rows = [...byId.values()];
        moveToPantry(uid, rows);
        moved += rows.length;
      }
    }
  })();
  res.json({ ok: true, moved, list: db.prepare("SELECT * FROM list WHERE user_id=? ORDER BY id").all(uid) });
});

// subtract cooked recipe usage (in base units) from pantry stock, oldest batch first
app.post("/api/cook", requireAuth, (req, res) => {
  const items = req.body.items || []; // [{name, use_base}]
  const tx = db.transaction(() => {
    for (const it of items) if (!isTapWater(it.name)) consumePantry(req.userId, it.name, it.use_base);
  });
  tx();
  res.json({ ok: true });
});

// ---------- shared Anthropic call ----------
// Text extraction runs on Haiku (cheap, plenty for clean text). Photos run on
// Sonnet 5, which reads handwriting best — worth the extra fraction of a cent.
const TEXT_MODEL = "claude-haiku-4-5-20251001";
const VISION_MODEL = "claude-sonnet-5";
const PRICING = {
  "claude-haiku-4-5-20251001": { in: 1.0, out: 5.0 },
  "claude-sonnet-5": { in: 2.0, out: 10.0 }, // intro pricing through Aug 31, 2026 ($3/$15 after)
};
let sessionCost = 0;
let sessionCalls = 0;

// Build the right content block for an uploaded file: PDFs go in a `document`
// block, everything else is treated as an image. Both are read by the vision model.
function mediaBlock(data, mediaType) {
  const media = mediaType || "image/jpeg";
  if (media === "application/pdf") {
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
  }
  return { type: "image", source: { type: "base64", media_type: media, data } };
}

async function callClaude(prompt, maxTokens = 1500, model = TEXT_MODEL) {
  const { text, stop } = await callClaudeFull(prompt, maxTokens, model);
  if (!text) {
    console.error("Anthropic returned no text. stop_reason:", stop);
    if (stop === "max_tokens") throw new Error("max_tokens");
  }
  return text;
}

// The same call, also saying why the reply ended — a cookbook part whose
// recipes didn't all fit ("max_tokens") is split in two and read again.
async function callClaudeFull(prompt, maxTokens = 1500, model = TEXT_MODEL) {
  // prompt is either a string (text only) or an array of content blocks (for images);
  // the Anthropic API accepts either directly as the message content.
  const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const r = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const data = await r.json();
  if (data.error) {
    console.error("Anthropic API error:", JSON.stringify(data.error).slice(0, 300));
    throw new Error("anthropic: " + (data.error.message || data.error.type || "unknown"));
  }
  // Log token usage and dollar cost to the console.
  const u = data.usage || {};
  const inTok = u.input_tokens || 0;
  const outTok = u.output_tokens || 0;
  const price = PRICING[model] || PRICING[TEXT_MODEL];
  const cost = (inTok / 1e6) * price.in + (outTok / 1e6) * price.out;
  sessionCost += cost;
  sessionCalls += 1;
  const shortModel = model.includes("haiku") ? "haiku" : model.includes("sonnet") ? "sonnet" : model;
  console.log(
    `[cost] ${shortModel} in=${inTok} out=${outTok} tok | this call $${cost.toFixed(5)} | ` +
    `session $${sessionCost.toFixed(4)} over ${sessionCalls} call(s)`
  );
  const text = (data.content || []).filter((i) => i.type === "text").map((i) => i.text).join("");
  return { text, stop: data.stop_reason };
}

// strip a fetched HTML page down to readable text for the model
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#\d+;/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 12000); // keep the prompt bounded
}

// Fetch a page's HTML. Tries a direct browser-style request first (free), and
// falls back to a scraping service if the site blocks us AND SCRAPER_API_KEY is set.
// Throws Error("blocked") when the page can't be retrieved by any available path.
async function directFetch(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const body = await r.text();
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// Provider-agnostic scraping. Set SCRAPER_URL to a template containing {url}
// (and optionally {key}); the target URL is inserted URL-encoded. Examples:
//   ScraperAPI:  https://api.scraperapi.com/?api_key={key}&render=true&url={url}
//   ScrapingBee: https://app.scrapingbee.com/api/v1/?api_key={key}&url={url}
//   any proxy:   https://example.com/get?token={key}&target={url}
// SCRAPER_KEY holds the API key. If SCRAPER_URL isn't set but the legacy
// SCRAPER_API_KEY is, default to the ScraperAPI template for backward compat.
function scraperConfigured() {
  return Boolean(process.env.SCRAPER_URL || process.env.SCRAPER_API_KEY);
}
function buildScraperEndpoint(url) {
  const key = process.env.SCRAPER_KEY || process.env.SCRAPER_API_KEY || "";
  // Default: ScraperAPI WITHOUT render — allrecipes & most recipe sites put the
  // full recipe in the initial HTML as JSON-LD, so we want raw HTML, not the
  // JS-rendered text (which strips tags and returns mostly navigation).
  const template =
    process.env.SCRAPER_URL ||
    "https://api.scraperapi.com/?api_key={key}&url={url}";
  return template
    .replace("{key}", encodeURIComponent(key))
    .replace("{url}", encodeURIComponent(url));
}
async function scraperFetch(url) {
  const endpoint = buildScraperEndpoint(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000); // rendering can be slow
  try {
    const r = await fetch(endpoint, { signal: ctrl.signal });
    const body = await r.text();
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

const isBlocked = (status) => status === 403 || status === 429 || status === 401 || status >= 500;

// A response can be HTTP 200 but still be a block/challenge/access-denied page.
// Real recipe pages are large and contain recipe markers; block pages are tiny
// and often mention "access", "denied", "blocked", "captcha", etc.
function looksLikeRealPage(body) {
  if (!body || body.length < 2000) return false; // block pages are small
  const head = body.slice(0, 4000).toLowerCase();
  const blockSignals = ["access issue", "access denied", "are you a robot", "captcha",
    "verify you are human", "unusual traffic", "request blocked", "cloudflare",
    "please contact support", "enable javascript and cookies"];
  if (blockSignals.some((s) => head.includes(s))) return false;
  // prefer pages that actually smell like a recipe / rich HTML
  const good = ['application/ld+json', 'recipeingredient', 'recipe', 'ingredient', '<!doctype html'];
  return good.some((s) => head.includes(s));
}

async function fetchPage(url) {
  // 1) direct — accept only if it clearly looks like a real page, not a block screen
  let direct;
  try {
    direct = await directFetch(url);
    if (!isBlocked(direct.status) && looksLikeRealPage(direct.body)) return direct.body;
  } catch {
    /* fall through to scraper */
  }
  // 2) scraper fallback (only if configured)
  if (scraperConfigured()) {
    try {
      const scraped = await scraperFetch(url);
      if (!isBlocked(scraped.status) && scraped.body && scraped.body.length > 200) return scraped.body;
    } catch {
      /* fall through to error */
    }
  }
  // last resort: a direct body that at least had real size, even if unsure
  if (direct && looksLikeRealPage(direct.body)) return direct.body;
  throw new Error("blocked");
}


// so we get clean ingredients/steps instead of guessing from page text.
function extractRecipeJsonLd(html) {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const isRecipe = (o) => {
    const t = o && o["@type"];
    return t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"));
  };
  const findRecipe = (data) => {
    if (!data) return null;
    if (Array.isArray(data)) { for (const d of data) { const r = findRecipe(d); if (r) return r; } return null; }
    if (isRecipe(data)) return data;
    if (data["@graph"]) return findRecipe(data["@graph"]);
    return null;
  };
  for (const b of blocks) {
    let data;
    try { data = JSON.parse(b[1].trim()); } catch { continue; }
    const r = findRecipe(data);
    if (!r) continue;
    // recipeInstructions can be strings, HowToStep objects, or HowToSection groups
    const steps = [];
    const walkInstr = (ins) => {
      if (!ins) return;
      if (typeof ins === "string") { steps.push(ins); return; }
      if (Array.isArray(ins)) { ins.forEach(walkInstr); return; }
      if (ins["@type"] === "HowToSection" && ins.itemListElement) { walkInstr(ins.itemListElement); return; }
      if (ins.text) steps.push(ins.text);
    };
    walkInstr(r.recipeInstructions);
    const ingredients = [].concat(r.recipeIngredient || r.ingredients || []);
    const clean = (s) => String(s).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    return {
      name: r.name ? clean(r.name) : "",
      ingredients: ingredients.map(clean).filter(Boolean),
      instructions: steps.map(clean).filter(Boolean),
    };
  }
  return null;
}

// Compact output keys keep the model's response small (output tokens cost 5x input).
// Keys: n=name, q=use_qty, u=use_unit, b=base_unit, ub=use_base, pl=pkg_label, pb=pkg_base
// srv=servings the recipe makes, cal/pro/carb/fat = per-serving nutrition estimate
// The recipe format every reader asks for: the compact shape and what each
// field means. Shared by one recipe (PARSE_PROMPT) and a whole cookbook
// (BOOK_PROMPT), so a recipe from a book comes out exactly like one pasted in.
const RECIPE_SPEC = (includeSteps) => `Shape: {"t":title,"srv":servings,"cal":kcal,"pro":g,"carb":g,"fat":g,"prep":min,"cook":min,"i":[{"n":name,"q":use_qty,"u":unit,"b":base_unit,"ub":use_base,"pl":pkg_label,"pb":pkg_base}]${includeSteps ? ',"s":[step,...]' : ""}}
Field meaning:
- srv: how many servings the recipe makes (estimate a sensible number if not stated)
- cal/pro/carb/fat: estimated nutrition PER SERVING — calories (kcal), protein (g), carbs (g), fat (g), whole numbers
- prep: estimated hands-on prep time in MINUTES (chopping, mixing, assembling) before cooking
- cook: estimated cooking time in MINUTES (baking/simmering/frying). Use printed times if present, else estimate. 0 for no-cook recipes.
- n: singular generic grocery name ("flour","garlic","chicken breast")
- q: amount recipe uses (number); u: its unit ("tbsp","cup","clove","whole","g","oz")
- b: "g" (solids) | "ml" (liquids) | "count" (whole items)
- ub: q converted to b (1 tbsp flour=8 g; 2 cloves garlic=2 count; 1 lemon=1 count)
- pl: what you buy ("5 lb bag","head","bunch","1 lb","stick","each")
- pb: amount of b in ONE package (5 lb bag flour=2265; head garlic=10; bunch parsley=30; lemon=1; stick butter=113)
${includeSteps ? "- s: ordered cooking steps, each a short plain sentence\n" : ""}Rules: realistic US package sizes. Whole items sold individually -> b "count", pb 1, pl "each". Garlic -> count in cloves, head ~10. Combine duplicates. Include water like any other ingredient (b "ml", pl "tap", pb 1000). Skip only plain salt/pepper "to taste". Nutrition and times are reasonable estimates, not lab values.`;

const PARSE_PROMPT = (recipeText, includeSteps) => `Extract this recipe as MINIFIED JSON. Return ONLY the JSON, no prose, no markdown, no whitespace/newlines between tokens.
${RECIPE_SPEC(includeSteps)} Ignore any site navigation/ads/reviews in the text. If no recipe found, return {"t":"","i":[]}.

RECIPE:
${recipeText}`;

// Expand the compact keys back into the full shape the rest of the app expects.
function expandParsed(obj, fallbackSteps) {
  const items = Array.isArray(obj.i) ? obj.i : [];
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const nutrition = (num(obj.cal) || num(obj.pro) || num(obj.carb) || num(obj.fat))
    ? { servings: num(obj.srv) || null, calories: num(obj.cal), protein: num(obj.pro), carbs: num(obj.carb), fat: num(obj.fat) }
    : null;
  return {
    title: obj.t || "Untitled recipe",
    servings: num(obj.srv) || null,
    nutrition,
    prep_min: Math.max(0, Math.round(num(obj.prep) || 0)),
    cook_min: Math.max(0, Math.round(num(obj.cook) || 0)),
    ingredients: items.map((x) => ({
      name: x.n,
      use_qty: x.q,
      use_unit: x.u,
      base_unit: x.b,
      use_base: x.ub,
      pkg_label: x.pl,
      pkg_base: x.pb,
    })),
    steps: Array.isArray(obj.s) ? obj.s : (fallbackSteps || []),
  };
}

// ---------- pantry item from a photo ----------
// Identify a grocery item and estimate how much is present (fullness / count).
const PANTRY_PHOTO_PROMPT = `Identify the single main grocery item in this photo and estimate how much is present. Return ONLY MINIFIED JSON, no prose, no markdown.
Shape: {"n":name,"b":base_unit,"amt":amount_present,"pl":pkg_label,"pb":pkg_full}
- n: generic grocery name, singular ("milk","egg","flour","orange juice")
- b: "g" solids | "ml" liquids | "count" whole/countable items (eggs, apples, cans)
- amt: how much is PRESENT now, in b. Estimate from what you can see:
  * a liquid container (milk jug, juice): estimate fullness and convert to ml (gallon=3785 ml, half gallon=1893, quart=946, liter=1000). A jug that looks ~half full of a gallon = ~1900.
  * a carton/box of countable items: COUNT the visible items (eggs in a carton, etc.) and use that number with b="count".
  * a bag/box of solid (flour, sugar, rice): estimate remaining weight in g from the package size and how full it looks.
- pl: the package label ("gallon","dozen","5 lb bag","each")
- pb: amount of b in a FULL package (gallon milk=3785; dozen eggs=12; 5 lb bag=2265)
If you cannot identify a grocery item, return {"n":""}.`;

app.post("/api/pantry-photo", requireAuth, async (req, res) => {
  const { image, image_type } = req.body;
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  if (!image) return res.status(400).json({ error: "image required" });
  let raw;
  try {
    raw = (await callClaude([
      mediaBlock(image, image_type),
      { type: "text", text: PANTRY_PHOTO_PROMPT },
    ], 500, VISION_MODEL)).replace(/```json|```/g, "").trim();
  } catch (e) {
    return res.status(422).json({ error: "Couldn't read that photo. Try a clearer, well-lit picture." });
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
    try { obj = JSON.parse(raw.slice(f, l + 1)); }
    catch { return res.status(422).json({ error: "Couldn't identify the item. Try a clearer picture." }); }
  }
  if (!obj.n) return res.status(422).json({ error: "Couldn't identify a grocery item in that photo." });
  res.json({
    name: obj.n,
    base: typeof obj.amt === "number" ? obj.amt : 0,
    base_unit: ["g", "ml", "count"].includes(obj.b) ? obj.b : "count",
    pkg_label: obj.pl || "each",
    pkg_base: typeof obj.pb === "number" && obj.pb > 0 ? obj.pb : 1,
  });
});

// ---------- barcode scanning ----------
// The model is told to answer with bare JSON, but occasionally wraps it in a
// sentence. Pull the outermost {...} out and parse that; null if it's hopeless.
function looseJson(raw) {
  try { return JSON.parse(raw); } catch {}
  const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
  if (f < 0 || l < f) return null;
  try { return JSON.parse(raw.slice(f, l + 1)); } catch { return null; }
}

// Phones without the BarcodeDetector API (iOS Safari, notably) send a photo of
// the barcode instead. The digits are printed under the bars, so the vision
// model can just read them.
const BARCODE_PROMPT = `This photo shows a product barcode. Read the human-readable digits printed under or beside the bars. Return ONLY MINIFIED JSON: {"code":"digits"} — digits only, no spaces or dashes, typically 8, 12 or 13 of them. If you cannot read the number confidently, return {"code":""}.`;

// Open Food Facts names products by brand ("Great Value 2% Reduced Fat Milk"),
// but pantry items are matched against recipe ingredients by name, so they have
// to be plain and generic. Haiku does that conversion and the package-size math.
const OFF_PROMPT = (p) => `Turn this scanned grocery product into a pantry entry. Return ONLY MINIFIED JSON, no prose.
Shape: {"n":name,"b":base_unit,"pb":amount_in_one_package,"pl":pkg_label}
- n: plain generic kitchen name, singular, NO brand ("Great Value 2% Reduced Fat Milk" -> "milk", "Barilla Penne Rigate" -> "penne", "Heinz Tomato Ketchup" -> "ketchup")
- b: "g" solids | "ml" liquids | "count" whole/countable items
- pb: how much b is in ONE package of this product (1 L carton = 1000; 500 g bag = 500; 12-ct eggs = 12). Use the stated quantity; estimate from the product type if it's missing.
- pl: short package label ("1 L carton","500 g bag","12-ct","each")
PRODUCT: ${p.name || "(unknown)"}
BRAND: ${p.brand || "(none)"}
QUANTITY: ${p.quantity || "(not stated)"}`;

// Last-resort mapping when there's no API key: keep Open Food Facts' own name
// and numeric quantity. Cruder, but it still beats typing everything in.
function offFallback(p) {
  const qty = Number(p.product_quantity) || 0;
  const unit = (p.product_quantity_unit || "").toLowerCase();
  const liquid = unit === "ml" || unit === "l";
  return {
    name: p.name || "",
    base_unit: qty > 0 ? (liquid ? "ml" : "g") : "count",
    pkg_base: qty > 0 ? (unit === "l" ? qty * 1000 : qty) : 1,
    pkg_label: p.quantity || "each",
  };
}

async function lookupBarcode(code) {
  const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json` +
    `?fields=product_name,product_name_en,brands,quantity,product_quantity,product_quantity_unit`;
  const r = await fetch(url, { headers: { "User-Agent": "pantry-list/1.0 (github.com/cupidsrage/pantry)" } });
  // 404 means "no such product"; a 5xx means the database is having a bad day,
  // which deserves a different message, so let it throw.
  if (r.status >= 500) throw new Error("openfoodfacts " + r.status);
  if (!r.ok) return null;
  const data = await r.json();
  if (data.status !== 1 || !data.product) return null;
  const p = data.product;
  const name = p.product_name_en || p.product_name || "";
  if (!name) return null;
  return { name, brand: (p.brands || "").split(",")[0].trim(), quantity: p.quantity || "",
    product_quantity: p.product_quantity, product_quantity_unit: p.product_quantity_unit };
}

// Body is either {code} (the browser decoded it) or {image,image_type} (it
// couldn't, so the model reads the digits off the photo first).
app.post("/api/barcode", requireAuth, async (req, res) => {
  let code = String(req.body.code || "").replace(/\D/g, "");
  const { image, image_type } = req.body;

  if (!code && image) {
    if (!process.env.ANTHROPIC_API_KEY)
      return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
    let raw;
    try {
      raw = (await callClaude([
        mediaBlock(image, image_type),
        { type: "text", text: BARCODE_PROMPT },
      ], 100, VISION_MODEL)).replace(/```json|```/g, "").trim();
    } catch {
      return res.status(422).json({ error: "Couldn't read that barcode. Try a straight-on, well-lit photo." });
    }
    const obj = looseJson(raw);
    code = String((obj && obj.code) || "").replace(/\D/g, "");
  }
  if (!code) return res.status(422).json({ error: "Couldn't read the barcode number. Try again, or type it in." });
  if (code.length < 6 || code.length > 14) return res.status(422).json({ error: `“${code}” doesn't look like a barcode. Try again, or type it in.` });

  let p;
  try {
    p = await lookupBarcode(code);
  } catch {
    return res.status(502).json({ error: "Couldn't reach the product database. Try again in a moment." });
  }
  if (!p) return res.status(404).json({ error: `No product found for ${code}. Add it by name instead.`, code });

  let item = null;
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const raw = (await callClaude(OFF_PROMPT(p), 200)).replace(/```json|```/g, "").trim();
      const obj = looseJson(raw);
      if (obj && obj.n) item = {
        name: obj.n,
        base_unit: ["g", "ml", "count"].includes(obj.b) ? obj.b : "count",
        pkg_base: typeof obj.pb === "number" && obj.pb > 0 ? obj.pb : 1,
        pkg_label: obj.pl || "each",
      };
    } catch { /* fall through to the raw Open Food Facts data */ }
  }
  if (!item) item = offFallback(p);

  // One scan = one full package on the shelf.
  res.json({ ...item, base: item.pkg_base, code, product: p.name, brand: p.brand });
});

// ---------- pantry items from a grocery receipt photo ----------
const RECEIPT_PROMPT = `This is a grocery store receipt (a photo or PDF). Extract the purchased line items. Return ONLY MINIFIED JSON, no prose, no markdown.
Shape: {"items":[{"n":name,"food":true_or_false,"qty":count,"b":base_unit,"amt":amount_bought,"pl":pkg_label,"pb":pkg_full,"p":price}]}
For each PRODUCT line (skip receipt metadata entirely — see below):
- n: expand abbreviations into a plain generic item name ("GV MLK 1GAL" -> "milk", "LG EGG 18CT" -> "egg", "BNLS CHKN BRST" -> "chicken breast"). singular.
- food: true ONLY if this is a food or drink item that belongs in a kitchen pantry/fridge. false for everything else.
- qty: how many packages bought (quantity column; default 1)
- b: "g" solids | "ml" liquids | "count" whole/countable items
- amt: total amount bought in b across all qty (two 1-gallon milks -> 7570 ml; one 18-ct eggs -> 18 count; one 5 lb flour -> 2265 g)
- pl: package label ("gallon","18-ct","5 lb bag","each")
- pb: amount of b in ONE package (gallon=3785; 18-ct eggs=18; dozen=12; 5 lb bag=2265)
- p: what this line cost in dollars, as a number — the extended/total price for the line (2 @ $1.99 -> 3.98), not the unit price. Omit or use 0 if no price is printed.

What is food (food:true): groceries you'd cook with or eat/drink — produce, meat, dairy, eggs, bread, pantry staples, canned/frozen food, snacks, beverages, condiments, spices, baking supplies.
What is NOT food (food:false): household & cleaning (paper towels, dish soap, detergent, trash bags, foil, sponges), personal care (shampoo, toothpaste, soap, razors, cosmetics, medicine, vitamins), pet supplies, baby non-food (diapers, wipes), alcohol/tobacco, kitchenware, batteries, magazines, gift cards, flowers, and anything you would not store as a food ingredient.

Rules: COMPLETELY OMIT receipt metadata lines — tax, subtotal, total, change, tender/payment, card info, savings/coupon/discount lines, loyalty, store name/address/phone, cashier, date. Those are not items and must not appear at all. Actual products go in the list with the correct food flag. If a product line is unreadable, skip it. If nothing is found, return {"items":[]}.`;

app.post("/api/receipt", requireAuth, async (req, res) => {
  const { image, image_type } = req.body;
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  if (!image) return res.status(400).json({ error: "image required" });
  // A PDF receipt is clean digital text — Haiku reads it well and far cheaper.
  // A photographed receipt can have glare/creases, so use the stronger vision model.
  const model = image_type === "application/pdf" ? TEXT_MODEL : VISION_MODEL;
  let raw;
  try {
    raw = (await callClaude([
      mediaBlock(image, image_type),
      { type: "text", text: RECEIPT_PROMPT },
    ], 4000, model)).replace(/```json|```/g, "").trim();
  } catch (e) {
    if (e && e.message === "max_tokens")
      return res.status(422).json({ error: "That receipt has a lot of items — try photographing it in two halves and adding each." });
    return res.status(422).json({ error: "Couldn't read that receipt. Try a clearer, flatter photo." });
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
    try { obj = JSON.parse(raw.slice(f, l + 1)); }
    catch { return res.status(422).json({ error: "Couldn't read the receipt. Try a clearer photo." }); }
  }
  const items = (Array.isArray(obj.items) ? obj.items : [])
    .filter((x) => x && x.n)
    .map((x) => ({
      name: x.n,
      food: x.food !== false, // default to food unless explicitly flagged non-food
      base: typeof x.amt === "number" ? x.amt : 0,
      base_unit: ["g", "ml", "count"].includes(x.b) ? x.b : "count",
      pkg_label: x.pl || "each",
      pkg_base: typeof x.pb === "number" && x.pb > 0 ? x.pb : 1,
      packages: typeof x.qty === "number" && x.qty > 0 ? x.qty : 1,
      price: typeof x.p === "number" && x.p > 0 ? +x.p.toFixed(2) : 0,
    }));
  if (!items.length) return res.status(422).json({ error: "No items found on that receipt. Try a clearer photo." });
  res.json({ items });
});

// ---------- Walmart: "the one we buy" ----------
// The list says "milk"; a Walmart cart link needs an item number. So each item
// name can have one product remembered against it, picked once by pasting the
// product's Walmart address. lib/walmart.js reads the address and builds the
// cart link; all this side does is keep the picks, per account, so every phone
// in the house has them. Nothing here talks to Walmart except to follow one of
// its own short links to the product it points at.
const walmartRows = (uid) =>
  db.prepare("SELECT key,name,item_id,title FROM walmart_items WHERE user_id=? ORDER BY name").all(uid);

app.get("/api/walmart", requireAuth, (req, res) => res.json(walmartRows(req.userId)));

app.put("/api/walmart", requireAuth, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: "Which list item is this for?" });
  let read = readWalmartLink(req.body.link);
  if (read.short) read = await resolveShortLink(read.short, fetch);
  if (!read.id) return res.status(400).json({ error: read.error || "That isn't a Walmart product link." });
  db.prepare(`INSERT INTO walmart_items (user_id,key,name,item_id,title,updated) VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id,key) DO UPDATE SET name=excluded.name, item_id=excluded.item_id, title=excluded.title, updated=excluded.updated`)
    .run(req.userId, productKey(name), name, read.id, read.title || "", Date.now());
  res.json({ ok: true, products: walmartRows(req.userId) });
});

app.delete("/api/walmart", requireAuth, (req, res) => {
  db.prepare("DELETE FROM walmart_items WHERE user_id=? AND key=?").run(req.userId, productKey(String(req.body.name || "")));
  res.json({ ok: true, products: walmartRows(req.userId) });
});

// ---------- spending ----------
// Record what a shopping trip cost. The client sends `ym` ('YYYY-MM') computed
// from its own clock so months bucket in the shopper's timezone, not the server's.
app.post("/api/purchases", requireAuth, (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const ym = /^\d{4}-\d{2}$/.test(req.body.ym || "") ? req.body.ym : new Date().toISOString().slice(0, 7);
  const now = Date.now();
  const ins = db.prepare("INSERT INTO purchases (user_id,name,price,packages,ym,bought,source) VALUES (?,?,?,?,?,?,?)");
  const saved = db.transaction(() => {
    let n = 0;
    for (const it of items) {
      const price = Number(it.price);
      if (!it.name || !Number.isFinite(price) || price <= 0) continue; // no price, nothing to track
      ins.run(req.userId, String(it.name).trim(), price,
        Number(it.packages) > 0 ? Number(it.packages) : 1,
        ym, now, String(it.source || "receipt").slice(0, 20));
      n++;
    }
    return n;
  })();
  res.json({ ok: true, saved });
});

// Monthly totals, biggest-spend items, and per-item unit-price moves. Everything
// is scoped to the most recent `months` months that actually have purchases, so
// a gap in shopping doesn't blank the panel out.
app.get("/api/spend", requireAuth, (req, res) => {
  const months = Math.min(24, Math.max(1, Number(req.query.months) || 6));
  const rows = db.prepare("SELECT * FROM purchases WHERE user_id=? ORDER BY bought DESC, id DESC").all(req.userId);
  res.json(summarizeSpend(rows, months));
});

// ---------- shelf-life estimation ----------
// Given item names, estimate typical shelf life (days) for each storage state,
// plus the usual place you'd store it. Uses the cheap text model.
const SHELF_PROMPT = (names) => `For each grocery item, estimate typical shelf life in DAYS for each storage state, where it's usually kept, and how long it takes to thaw. Return ONLY MINIFIED JSON, no prose.
Shape: {"r":[{"n":name,"where":"pantry"|"fridge"|"freezer","pantry":days,"fridge":days,"freezer":days,"thawed":days,"thaw_hours":hours}]}
- where: the normal place to store this item unopened (dry goods->pantry, dairy/produce/meat->fridge, ice cream->freezer)
- pantry/fridge/freezer: shelf life in that state from today, in days. Use null if that state doesn't apply (e.g. milk has no meaningful pantry life; flour has no freezer need but you may still give one).
- thawed: for freezable meat/fish/etc., days it lasts in the FRIDGE after thawing (usually 1-3 for raw meat). null if not applicable.
- thaw_hours: hours needed to safely thaw this item from frozen in the FRIDGE (small cut of meat ~12, whole chicken ~24, ground meat ~12, bread ~3, frozen veg ~0 since you cook from frozen, butter ~2). null if it isn't something you thaw.
Examples: chicken breast -> {"where":"fridge","pantry":null,"fridge":2,"freezer":270,"thawed":2,"thaw_hours":12}; ground beef -> {"where":"fridge","fridge":2,"freezer":120,"thawed":1,"thaw_hours":12}; whole turkey -> {"where":"fridge","fridge":2,"freezer":365,"thawed":2,"thaw_hours":72}; dried pasta -> {"where":"pantry","pantry":730,"fridge":null,"freezer":null,"thawed":null,"thaw_hours":null}.
ITEMS: ${names.join(", ")}`;

app.post("/api/shelf-life", requireAuth, async (req, res) => {
  const names = Array.isArray(req.body.names) ? req.body.names.filter(Boolean) : [];
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  if (!names.length) return res.json({ results: {} });
  let raw;
  try {
    raw = (await callClaude(SHELF_PROMPT(names), 2000)).replace(/```json|```/g, "").trim();
  } catch (e) {
    return res.json({ results: {} }); // shelf life is best-effort; never block adding an item
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
    try { obj = JSON.parse(raw.slice(f, l + 1)); } catch { return res.json({ results: {} }); }
  }
  const dOrNull = (v) => (typeof v === "number" && v > 0 ? Math.round(v) : null);
  const results = {};
  for (const r of (Array.isArray(obj.r) ? obj.r : [])) {
    if (!r || !r.n) continue;
    results[r.n.toLowerCase()] = {
      where: ["pantry", "fridge", "freezer"].includes(r.where) ? r.where : "pantry",
      pantry: dOrNull(r.pantry),
      fridge: dOrNull(r.fridge),
      freezer: dOrNull(r.freezer),
      thawed: dOrNull(r.thawed),
      thaw_hours: dOrNull(r.thaw_hours),
    };
  }
  res.json({ results });
});

// ---------- recipe parsing: accepts pasted text, a url, OR photo(s) ----------
app.post("/api/parse", requireAuth, async (req, res) => {
  let { recipe, url, image, image_type, images } = req.body;
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });

  try {
    // Photo(s) or PDF of a recipe: send to the vision model to read.
    // Accept a single `image`, an array `images` (multi-page), or a PDF as `image`.
    const imgs = Array.isArray(images) && images.length
      ? images.map((im) => ({ data: im.data, media: im.media_type || "image/jpeg" }))
      : image ? [{ data: image, media: image_type || "image/jpeg" }] : [];
    if (imgs.length) {
      const blocks = imgs.map((im) => mediaBlock(im.data, im.media));
      const isPdf = imgs.length === 1 && imgs[0].media === "application/pdf";
      const note = isPdf
        ? "(the recipe is in the attached PDF — read it and extract the recipe)"
        : imgs.length > 1
        ? `(the recipe spans the ${imgs.length} attached images/pages — read them all in order and combine into ONE recipe)`
        : "(the recipe is in the attached image — read the handwriting/text and extract it)";
      let raw;
      try {
        raw = (await callClaude(
          [...blocks, { type: "text", text: PARSE_PROMPT(note, true) }],
          4000,
          VISION_MODEL
        )).replace(/```json|```/g, "").trim();
      } catch (e) {
        if (e && e.message === "max_tokens")
          return res.status(422).json({ error: "That recipe is very long — try splitting it or typing it in." });
        return res.status(422).json({ error: "Couldn't read those photos. Try clearer, well-lit pictures." });
      }
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
        try { obj = JSON.parse(raw.slice(f, l + 1)); }
        catch { return res.status(422).json({ error: "Couldn't read the recipe from those photos. Try clearer pictures, or type it in." }); }
      }
      const full = expandParsed(obj, []);
      if (!full.ingredients.length)
        return res.status(422).json({ error: "No ingredients found in those photos. Try clearer pictures, or type it in." });
      return res.json({ title: full.title, items: full.ingredients, steps: full.steps, servings: full.servings, nutrition: full.nutrition, prep_min: full.prep_min, cook_min: full.cook_min, source_url: "" });
    }

    let sourceUrl = "";
    let jsonldSteps = [];
    if (url?.trim()) {
      sourceUrl = url.trim();
      let page;
      try {
        page = await fetchPage(sourceUrl);
      } catch (e) {
        const msg = e && e.message === "blocked"
          ? "That site blocked the fetch. Paste the recipe text instead" +
            (scraperConfigured() ? "." : ", or configure a scraper (SCRAPER_URL/SCRAPER_KEY) to fetch protected sites.")
          : "Couldn't reach that link. Paste the recipe text instead.";
        return res.status(400).json({ error: msg });
      }

      // Best path: most recipe sites embed the full recipe as schema.org JSON-LD.
      const jsonld = extractRecipeJsonLd(page);
      if (jsonld) {
        // We already have clean steps from JSON-LD — send only ingredients to the
        // model and keep the steps ourselves, so the model doesn't re-emit them
        // (that was the bulk of the output-token cost).
        jsonldSteps = jsonld.instructions || [];
        recipe =
          `TITLE: ${jsonld.name || ""}\n\nINGREDIENTS:\n` +
          (jsonld.ingredients || []).join("\n");
      } else {
        recipe = htmlToText(page);
      }
      recipe = recipe.slice(0, 8000); // keep the prompt well within token limits
      if (recipe.replace(/\s/g, "").length < 40)
        return res.status(400).json({ error: "Couldn't find a recipe on that page. Paste the text instead." });
    }
    if (!recipe?.trim()) return res.status(400).json({ error: "recipe or url required" });

    // Ask the model for steps only when we don't already have them from JSON-LD.
    const needSteps = jsonldSteps.length === 0;
    const raw = (await callClaude(PARSE_PROMPT(recipe, needSteps), 4000)).replace(/```json|```/g, "").trim();
    // The model should return only JSON, but guard against stray prose around it.
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      const first = raw.indexOf("{"), last = raw.lastIndexOf("}");
      if (first === -1 || last === -1) {
        console.error("parse: model returned no JSON:", raw.slice(0, 200));
        return res.status(422).json({ error: "The recipe reader returned an unexpected response. Try again, or paste cleaner text." });
      }
      try {
        obj = JSON.parse(raw.slice(first, last + 1));
      } catch (e2) {
        console.error("parse: JSON still invalid:", raw.slice(0, 200));
        return res.status(422).json({ error: "Couldn't read the recipe structure. Try again, or paste the ingredient list plainly." });
      }
    }
    const full = expandParsed(obj, jsonldSteps);
    res.json({
      title: full.title,
      items: full.ingredients,
      steps: full.steps,
      servings: full.servings,
      nutrition: full.nutrition,
      prep_min: full.prep_min,
      cook_min: full.cook_min,
      source_url: sourceUrl,
    });
  } catch (e) {
    console.error("parse failed:", e && e.message);
    res.status(500).json({ error: "parse failed" });
  }
});

// ---------- saved recipes ----------
app.get("/api/recipes", requireAuth, (req, res) =>
  res.json(db.prepare("SELECT id,title,source_url,created,ingredients,is_public FROM recipes WHERE user_id=? ORDER BY created DESC").all(req.userId)
    .map((r) => ({ ...r, ingredients: JSON.parse(r.ingredients || "[]") }))));
app.get("/api/recipes/:id", requireAuth, (req, res) => {
  const row = db.prepare("SELECT * FROM recipes WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!row) return res.status(404).json({ error: "not found" });
  res.json({ ...row, ingredients: JSON.parse(row.ingredients), steps: JSON.parse(row.steps),
    nutrition: row.nutrition ? JSON.parse(row.nutrition) : null,
    photos: row.photos ? JSON.parse(row.photos) : [] });
});

// The public recipe book is visible to signed-in accounts, but exposes no user
// data beyond the owner's username and the recipe they deliberately published.
app.get("/api/public-recipes", requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT r.id,r.title,r.source_url,r.created,r.ingredients,
      r.user_id=? AS is_owner,u.username AS owner_username
    FROM recipes r JOIN users u ON u.id=r.user_id
    WHERE r.is_public=1 ORDER BY r.created DESC`).all(req.userId);
  res.json(rows.map((r) => ({ ...r, is_owner: !!r.is_owner,
    ingredients: JSON.parse(r.ingredients || "[]") })));
});

app.get("/api/public-recipes/:id", requireAuth, (req, res) => {
  const row = db.prepare(`SELECT r.*,r.user_id=? AS is_owner,u.username AS owner_username
    FROM recipes r JOIN users u ON u.id=r.user_id WHERE r.id=? AND r.is_public=1`)
    .get(req.userId, req.params.id);
  if (!row) return res.status(404).json({ error: "public recipe not found" });
  res.json({ ...row, is_owner: !!row.is_owner, is_public_view: true,
    ingredients: JSON.parse(row.ingredients), steps: JSON.parse(row.steps),
    nutrition: row.nutrition ? JSON.parse(row.nutrition) : null,
    photos: row.photos ? JSON.parse(row.photos) : [] });
});

app.patch("/api/recipes/:id/public", requireAuth, (req, res) => {
  if (typeof req.body.is_public !== "boolean")
    return res.status(400).json({ error: "is_public must be true or false" });
  const info = db.prepare("UPDATE recipes SET is_public=? WHERE id=? AND user_id=?")
    .run(req.body.is_public ? 1 : 0, req.params.id, req.userId);
  if (!info.changes) return res.status(404).json({ error: "recipe not found" });
  res.json({ ok: true, is_public: req.body.is_public });
});
app.post("/api/recipes", requireAuth, (req, res) => {
  const { title, source_url = "", ingredients = [], steps = [], nutrition = null, photos = [],
    prep_min = 0, cook_min = 0, allow_duplicate = false } = req.body;
  if (!title?.trim()) return res.status(400).json({ error: "title required" });
  // Don't let the same recipe land in the book twice — a double-tapped Save, or
  // the same link imported again. The client asks again with allow_duplicate
  // when the cook says it really is a different dish under the same name.
  if (!allow_duplicate) {
    const mine = db.prepare("SELECT id,title,source_url,created FROM recipes WHERE user_id=?").all(req.userId);
    const dupe = findDuplicateRecipe(mine, { title: title.trim(), source_url });
    if (dupe) return res.status(409).json({
      error: `You already saved \u201c${dupe.title}\u201d.`,
      duplicate: { id: dupe.id, title: dupe.title, created: dupe.created },
    });
  }
  const info = db.prepare("INSERT INTO recipes (title,source_url,ingredients,steps,created,nutrition,photos,prep_min,cook_min,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(title.trim(), source_url, JSON.stringify(ingredients), JSON.stringify(steps), Date.now(),
      nutrition ? JSON.stringify(nutrition) : "",
      Array.isArray(photos) && photos.length ? JSON.stringify(photos) : "",
      Math.max(0, Math.round(prep_min) || 0), Math.max(0, Math.round(cook_min) || 0), req.userId);
  res.json({ id: info.lastInsertRowid });
});
app.delete("/api/recipes/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM recipes WHERE id=? AND user_id=?").run(req.params.id, req.userId);
  res.json({ ok: true });
});

// ---------- cookbooks ----------
// Anyone signed in can add an ebook cookbook (EPUB, or a PDF that isn't
// copy-protected). The server reads it in the background, a part at a time,
// with the same recipe format as a pasted recipe, and keeps only the recipes:
// the book file is never stored. Every account can browse, search and cook
// from every cookbook; "Save to my recipes" copies one into their own book.
const BOOK_PROMPT = (bookTitle, note) => `This is part of the cookbook "${bookTitle}". Extract EVERY complete recipe in it as MINIFIED JSON. Return ONLY the JSON, no prose, no markdown, no whitespace/newlines between tokens.
Return {"r":[recipe,...]} where each recipe has this shape:
${RECIPE_SPEC(true)}
Book rules:
- Keep the book's recipe titles and the order they appear in.
- Steps follow the book's method, lightly shortened; keep its times and temperatures.
- Skip a recipe whose ingredients or method are cut off at the very start or end of this part — it is read whole in the next or previous part.
- Skip everything that isn't a recipe: introductions, stories, tips, indexes, tables of contents, menus that only list other recipes.
- A sub-recipe printed inside another (a sauce or dough) stays part of that recipe.
- Also give each recipe "ch": the book's chapter or section it sits under ("Soups", "Weeknight Dinners"), or "" if there is none.
- If a recipe starts with a "## Name" line and a "Source:" line, use that name as its title and give the source link exactly as "src".
If there are no complete recipes, return {"r":[]}.
${note}`;

const BOOK_MAX_TOKENS = 16000;
const toB64 = (u8) => Buffer.from(u8).toString("base64");

// Read one part of a book. Returns the recipes found, or { tooBig: true } when
// they didn't all fit in one reply (the caller halves the part and tries again).
async function readBookPart(book, part) {
  const content = part.kind === "pdf"
    ? [mediaBlock(part.body, "application/pdf"), { type: "text", text: BOOK_PROMPT(book.title, "(the pages are in the attached PDF)") }]
    : BOOK_PROMPT(book.title, `\nBOOK TEXT${part.chapter ? ` (chapter: ${part.chapter})` : ""}:\n${part.body}`);
  const { text, stop } = await callClaudeFull(content, BOOK_MAX_TOKENS, TEXT_MODEL);
  if (stop === "max_tokens") return { tooBig: true };
  const raw = (text || "").replace(/```json|```/g, "").trim();
  let obj;
  try { obj = JSON.parse(raw); }
  catch {
    const f = raw.indexOf("{"), l = raw.lastIndexOf("}");
    obj = JSON.parse(raw.slice(f, l + 1)); // throws: counts as a failed try
  }
  const list = Array.isArray(obj.r) ? obj.r : [];
  // A recipe may only claim a source link that is really in its part.
  const links = part.kind === "text" ? sourcesIn(part.body) : [];
  return { recipes: list.map((x) => ({ ...expandParsed(x, []), chapter: typeof x.ch === "string" ? x.ch.trim().slice(0, 120) : "",
    source_url: links.includes(x.src) ? x.src : "" })).filter(usableRecipe) };
}

// Split a part in two (text at a heading or paragraph; PDF by pages).
async function halvePart(part) {
  if (part.kind === "text") return halve(part.body).map((body) => ({ ...part, body }));
  const src = await PDFDocument.load(Buffer.from(part.body, "base64"));
  const n = src.getPageCount();
  if (n < 2) return null;
  const halves = [];
  for (const [a, b] of [[0, Math.ceil(n / 2)], [Math.ceil(n / 2) - 1, n]]) {
    const out = await PDFDocument.create();
    const pages = await out.copyPages(src, Array.from({ length: b - a }, (_, i) => a + i));
    pages.forEach((pg) => out.addPage(pg));
    halves.push({ ...part, body: toB64(await out.save()) });
  }
  return halves;
}

// Keep a recipe from a part: a second reading of the same title (overlapping
// PDF pages, a recipe printed twice) keeps whichever reading is fuller.
function storeBookRecipe(bookId, seq, chapter, r) {
  const key = titleKey(r.title);
  const prev = db.prepare("SELECT * FROM cookbook_recipes WHERE cookbook_id=? AND title_key=?").get(bookId, key);
  const row = [chapter || "", r.title.trim(), key, JSON.stringify(r.ingredients), JSON.stringify(r.steps),
    r.nutrition ? JSON.stringify(r.nutrition) : "", r.prep_min || 0, r.cook_min || 0, r.source_url || ""];
  if (!prev) {
    db.prepare(`INSERT INTO cookbook_recipes (chapter,title,title_key,ingredients,steps,nutrition,prep_min,cook_min,source_url,cookbook_id,seq)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...row, bookId, seq);
    return;
  }
  // Two different recipes with one name (two pages both called "Pancakes"):
  // each keeps its own page, so a second reading with another source is kept too.
  if (r.source_url && prev.source_url && r.source_url !== prev.source_url) {
    db.prepare(`INSERT INTO cookbook_recipes (chapter,title,title_key,ingredients,steps,nutrition,prep_min,cook_min,source_url,cookbook_id,seq)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...row, bookId, seq);
    return;
  }
  const old = { ingredients: JSON.parse(prev.ingredients), steps: JSON.parse(prev.steps) };
  if (fuller(old, r) === r && r !== old)
    db.prepare(`UPDATE cookbook_recipes SET chapter=?,title=?,title_key=?,ingredients=?,steps=?,nutrition=?,prep_min=?,cook_min=?,source_url=? WHERE id=?`)
      .run(...row, prev.id);
}

// One reader for the whole server, one part at a time: steady on cost and on
// rate limits. It drains every book with parts to read, then sleeps until the
// next upload (or the next start, which resumes anything half-read).
let bookReaderBusy = false;
async function readCookbooks() {
  if (bookReaderBusy) return;
  bookReaderBusy = true;
  try {
    for (;;) {
      const part = db.prepare(`SELECT p.* FROM cookbook_parts p JOIN cookbooks b ON b.id=p.cookbook_id
        WHERE p.state='todo' AND b.status='reading' ORDER BY b.id, p.seq LIMIT 1`).get();
      if (!part) break;
      const book = db.prepare("SELECT * FROM cookbooks WHERE id=?").get(part.cookbook_id);
      if (!process.env.ANTHROPIC_API_KEY) {
        db.prepare("UPDATE cookbooks SET status='failed', error=? WHERE id=?").run("The server has no ANTHROPIC_API_KEY.", book.id);
        continue;
      }
      let result;
      try { result = await readBookPart(book, part); }
      catch (e) {
        const tries = part.tries + 1;
        console.error(`[cookbook ${book.id}] part ${part.seq} failed (try ${tries}):`, e.message);
        db.prepare("UPDATE cookbook_parts SET tries=?, state=? WHERE id=?").run(tries, tries >= 3 ? "failed" : "todo", part.id);
        if (tries < 3) await new Promise((r) => setTimeout(r, 2000 * tries));
        finishIfDone(book.id);
        continue;
      }
      if (!db.prepare("SELECT 1 FROM cookbooks WHERE id=?").get(book.id)) continue; // deleted while reading
      if (result.tooBig) {
        const halves = await halvePart(part).catch(() => null);
        if (halves && halves.length === 2) {
          // the second half reads between this part and the next, wherever that is
          const next = db.prepare("SELECT MIN(seq) AS s FROM cookbook_parts WHERE cookbook_id=? AND seq>?").get(book.id, part.seq).s;
          const mid = (part.seq + (next ?? part.seq + 1)) / 2;
          db.transaction(() => {
            db.prepare("DELETE FROM cookbook_parts WHERE id=?").run(part.id);
            const ins = db.prepare("INSERT INTO cookbook_parts (cookbook_id,seq,chapter,kind,body) VALUES (?,?,?,?,?)");
            ins.run(book.id, part.seq, part.chapter, part.kind, halves[0].body);
            ins.run(book.id, mid, part.chapter, part.kind, halves[1].body);
            db.prepare("UPDATE cookbooks SET parts_total=parts_total+1 WHERE id=?").run(book.id);
          })();
        } else {
          db.prepare("UPDATE cookbook_parts SET state='failed' WHERE id=?").run(part.id);
        }
        finishIfDone(book.id);
        continue;
      }
      db.transaction(() => {
        // the chapter the reader saw beats the part's (a part can span chapters; a PDF part only knows its pages)
        result.recipes.forEach((r, i) => storeBookRecipe(book.id, part.seq + i / 1000, r.chapter || part.chapter, r));
        // a part that was read has done its job: drop its text, keep the row
        db.prepare("UPDATE cookbook_parts SET state='done', body='' WHERE id=?").run(part.id);
      })();
      finishIfDone(book.id);
    }
  } finally { bookReaderBusy = false; }
}
function finishIfDone(bookId) {
  const c = db.prepare(`SELECT SUM(state='done') AS done, SUM(state='failed') AS failed, SUM(state='todo') AS todo
    FROM cookbook_parts WHERE cookbook_id=?`).get(bookId);
  db.prepare("UPDATE cookbooks SET parts_done=?, parts_failed=? WHERE id=?").run(c.done || 0, c.failed || 0, bookId);
  if (!c.todo) {
    const n = db.prepare("SELECT COUNT(*) AS n FROM cookbook_recipes WHERE cookbook_id=?").get(bookId).n;
    const why = c.failed ? "The book couldn't be read just now — try again in a while." : "No recipes were found in this book.";
    db.prepare("UPDATE cookbooks SET status=?, error=? WHERE id=? AND status='reading'")
      .run(n ? "ready" : "failed", n ? "" : why, bookId);
  }
}
setTimeout(() => readCookbooks().catch((e) => console.error("[cookbook]", e)), 3000); // resume after a restart

// Turn an uploaded file into a title, an author and parts to read.
async function cookbookFromFile(buf, filename) {
  const name = String(filename || "").replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim();
  const isPdf = buf.slice(0, 5).toString("latin1") === "%PDF-";
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (isZip) {
    let files;
    try { files = unzipSync(new Uint8Array(buf)); } catch { throw new Error("That EPUB file is damaged."); }
    const book = parseEpub(files);
    const parts = splitIntoParts(book.docs).map((p) => ({ ...p, kind: "text", body: p.text }));
    return { title: book.title || name || "Untitled cookbook", author: book.author, parts };
  }
  if (isPdf) {
    let src;
    try { src = await PDFDocument.load(buf); }
    catch (e) { throw new Error(/encrypt/i.test(e.message) ? "That PDF is locked (copy-protected), so it can't be read." : "That PDF file is damaged."); }
    const parts = [];
    for (const [a, b] of pdfRanges(src.getPageCount(), 10)) {
      const out = await PDFDocument.create();
      const pages = await out.copyPages(src, Array.from({ length: b - a }, (_, i) => a + i));
      pages.forEach((pg) => out.addPage(pg));
      parts.push({ chapter: `pages ${a + 1}–${b}`, kind: "pdf", body: toB64(await out.save()) });
    }
    return { title: (src.getTitle() || "").trim() || name || "Untitled cookbook", author: (src.getAuthor() || "").trim(), parts };
  }
  throw new Error("Add an EPUB or a PDF. (Kindle books are copy-protected and can't be read.)");
}

// Store a book and its parts, and wake the reader.
function createCookbook({ title, author = "", addedBy, parts, license = "", libraryKey = "" }) {
  const id = db.transaction(() => {
    const info = db.prepare("INSERT INTO cookbooks (title,author,added_by,created,status,parts_total,license,library_key) VALUES (?,?,?,?, 'reading', ?,?,?)")
      .run(String(title).slice(0, 200), String(author || "").slice(0, 200), addedBy, Date.now(), parts.length, license, libraryKey);
    const ins = db.prepare("INSERT INTO cookbook_parts (cookbook_id,seq,chapter,kind,body) VALUES (?,?,?,?,?)");
    parts.forEach((p, i) => ins.run(info.lastInsertRowid, i, (p.chapter || "").slice(0, 200), p.kind, p.body));
    return info.lastInsertRowid;
  })();
  console.log(`[cookbook ${id}] "${title}" added: ${parts.length} part(s) to read`);
  readCookbooks().catch((e) => console.error("[cookbook]", e));
  return id;
}

// Download a book from a link (EPUB or PDF), at most `max` bytes.
async function fetchBookFile(url, max = 60 * 1024 * 1024) {
  let u;
  try { u = new URL(url); } catch { throw new Error("That isn't a web address."); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("That isn't a web address.");
  // Only the open internet: not this server or the network it sits on.
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host) || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|f[cd][0-9a-f]{2}:)/i.test(host))
    throw new Error("That address can't be fetched.");
  const r = await fetch(u, { headers: { "user-agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`The link answered ${r.status}.`);
  if (Number(r.headers.get("content-length")) > max) throw new Error("That file is over 60 MB — too big.");
  const chunks = []; let size = 0;
  for await (const c of r.body) {
    size += c.length;
    if (size > max) throw new Error("That file is over 60 MB — too big.");
    chunks.push(c);
  }
  const name = decodeURIComponent(u.pathname.split("/").pop() || "");
  return { buf: Buffer.concat(chunks), name };
}

app.post("/api/cookbooks/from-url", requireAuth, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  let book;
  try {
    const { buf, name } = await fetchBookFile(String(req.body.url || "").trim());
    book = await cookbookFromFile(buf, name);
  } catch (e) { return res.status(422).json({ error: e.name === "TimeoutError" ? "That download took too long." : e.message }); }
  if (!book.parts.length) return res.status(422).json({ error: "No text could be found in that book." });
  if (book.parts.length > MAX_PARTS) return res.status(413).json({ error: "That book is too big to read here." });
  const id = createCookbook({ title: book.title, author: book.author, addedBy: req.userId, parts: book.parts });
  res.json({ id, title: book.title, parts: book.parts.length });
});

app.post("/api/cookbooks", requireAuth, express.raw({ type: () => true, limit: "60mb" }), async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length < 100) return res.status(400).json({ error: "No file arrived." });
  let book;
  let filename = req.get("x-filename") || "";
  try { filename = decodeURIComponent(filename); } catch {}
  try { book = await cookbookFromFile(buf, filename); }
  catch (e) { return res.status(422).json({ error: e.message }); }
  if (!book.parts.length) return res.status(422).json({ error: "No text could be found in that book." });
  if (book.parts.length > MAX_PARTS) return res.status(413).json({ error: "That book is too big to read here." });
  const id = createCookbook({ title: book.title, author: book.author, addedBy: req.userId, parts: book.parts });
  res.json({ id, title: book.title, parts: book.parts.length });
});

app.get("/api/cookbooks", requireAuth, (req, res) => {
  res.json(db.prepare(`SELECT b.id,b.title,b.author,b.created,b.status,b.parts_total,b.parts_done,b.parts_failed,b.error,
      b.license, b.library_key <> '' AS is_library,
      u.username AS added_by_name, b.added_by=? AS is_owner,
      (SELECT COUNT(*) FROM cookbook_recipes r WHERE r.cookbook_id=b.id) AS recipe_count
    FROM cookbooks b LEFT JOIN users u ON u.id=b.added_by ORDER BY b.title COLLATE NOCASE`).all(req.userId)
    .map((b) => ({ ...b, is_owner: !!b.is_owner, is_library: !!b.is_library })));
});

// A book's recipes, light: enough to list, search and show "can make".
const bookRecipeRow = (r) => ({ id: r.id, cookbook_id: r.cookbook_id, chapter: r.chapter, title: r.title,
  ingredients: JSON.parse(r.ingredients || "[]"), prep_min: r.prep_min, cook_min: r.cook_min,
  saved_id: r.saved_id || null, book_title: r.book_title });
app.get("/api/cookbooks/:id/recipes", requireAuth, (req, res) => {
  const book = db.prepare("SELECT id FROM cookbooks WHERE id=?").get(req.params.id);
  if (!book) return res.status(404).json({ error: "cookbook not found" });
  res.json(db.prepare(`SELECT r.*, (SELECT s.id FROM recipes s WHERE s.user_id=? AND s.from_book_recipe=r.id LIMIT 1) AS saved_id
    FROM cookbook_recipes r WHERE r.cookbook_id=? ORDER BY r.seq`).all(req.userId, book.id).map(bookRecipeRow));
});

// Search every cookbook at once: recipe titles and ingredient names.
app.get("/api/cookbook-search", requireAuth, (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  if (q.length < 2) return res.json([]);
  const like = `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
  res.json(db.prepare(`SELECT r.*, b.title AS book_title,
      (SELECT s.id FROM recipes s WHERE s.user_id=? AND s.from_book_recipe=r.id LIMIT 1) AS saved_id
    FROM cookbook_recipes r JOIN cookbooks b ON b.id=r.cookbook_id
    WHERE lower(r.title) LIKE ? ESCAPE '\\' OR lower(r.ingredients) LIKE ? ESCAPE '\\'
    ORDER BY (lower(r.title) LIKE ? ESCAPE '\\') DESC, r.title COLLATE NOCASE LIMIT 100`)
    .all(req.userId, like, like, like).map(bookRecipeRow));
});

app.get("/api/cookbook-recipes/:id", requireAuth, (req, res) => {
  const r = db.prepare(`SELECT r.*, b.title AS book_title, b.author AS book_author, b.license AS book_license,
      (SELECT s.id FROM recipes s WHERE s.user_id=? AND s.from_book_recipe=r.id LIMIT 1) AS saved_id
    FROM cookbook_recipes r JOIN cookbooks b ON b.id=r.cookbook_id WHERE r.id=?`).get(req.userId, req.params.id);
  if (!r) return res.status(404).json({ error: "recipe not found" });
  res.json({ id: r.id, cookbook_id: r.cookbook_id, chapter: r.chapter, title: r.title,
    book_title: r.book_title, book_author: r.book_author, book_license: r.book_license || "", source_url: r.source_url || "",
    saved_id: r.saved_id || null, is_book_view: true,
    ingredients: JSON.parse(r.ingredients), steps: JSON.parse(r.steps),
    nutrition: r.nutrition ? JSON.parse(r.nutrition) : null, prep_min: r.prep_min, cook_min: r.cook_min, photos: [] });
});

// Copy a cookbook recipe into your own recipes. Saving twice gives back the
// copy you already have rather than a second one.
app.post("/api/cookbook-recipes/:id/save", requireAuth, (req, res) => {
  const r = db.prepare("SELECT r.*, b.title AS book_title FROM cookbook_recipes r JOIN cookbooks b ON b.id=r.cookbook_id WHERE r.id=?").get(req.params.id);
  if (!r) return res.status(404).json({ error: "recipe not found" });
  const have = db.prepare("SELECT id FROM recipes WHERE user_id=? AND from_book_recipe=?").get(req.userId, r.id);
  if (have) return res.json({ id: have.id, already: true });
  const info = db.prepare(`INSERT INTO recipes (title,source_url,ingredients,steps,created,nutrition,photos,prep_min,cook_min,user_id,from_book_recipe)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(r.title, r.source_url || "", r.ingredients, r.steps, Date.now(), r.nutrition || "", "",
    r.prep_min || 0, r.cook_min || 0, req.userId, r.id);
  res.json({ id: info.lastInsertRowid });
});

// The person who added a book can rename it or take it away. Copies people
// saved to their own recipes stay theirs.
app.patch("/api/cookbooks/:id", requireAuth, (req, res) => {
  const title = String(req.body.title ?? "").trim(), author = String(req.body.author ?? "").trim();
  if (!title) return res.status(400).json({ error: "title required" });
  const info = db.prepare("UPDATE cookbooks SET title=?, author=? WHERE id=? AND added_by=?")
    .run(title.slice(0, 200), author.slice(0, 200), req.params.id, req.userId);
  if (!info.changes) return res.status(404).json({ error: "cookbook not found" });
  res.json({ ok: true });
});
app.delete("/api/cookbooks/:id", requireAuth, (req, res) => {
  const book = db.prepare("SELECT id FROM cookbooks WHERE id=? AND added_by=?").get(req.params.id, req.userId);
  if (!book) return res.status(404).json({ error: "cookbook not found" });
  db.transaction(() => {
    db.prepare("DELETE FROM cookbook_parts WHERE cookbook_id=?").run(book.id);
    db.prepare("DELETE FROM cookbook_recipes WHERE cookbook_id=?").run(book.id);
    db.prepare("DELETE FROM cookbooks WHERE id=?").run(book.id);
  })();
  res.json({ ok: true });
});
// Try the parts that failed again (a network blip, a rate limit).
app.post("/api/cookbooks/:id/retry", requireAuth, (req, res) => {
  const book = db.prepare("SELECT id FROM cookbooks WHERE id=?").get(req.params.id);
  if (!book) return res.status(404).json({ error: "cookbook not found" });
  const n = db.prepare("UPDATE cookbook_parts SET state='todo', tries=0 WHERE cookbook_id=? AND state='failed' AND body<>''").run(book.id).changes;
  if (n) {
    db.prepare("UPDATE cookbooks SET status='reading', error='' WHERE id=?").run(book.id);
    finishIfDone(book.id);
    readCookbooks().catch((e) => console.error("[cookbook]", e));
  }
  res.json({ ok: true, retried: n });
});

// ---------- the free recipe library ----------
// One tap for the server's owner (the first account) fills the Cookbooks tab
// with openly licensed recipes: the Wikibooks Cookbook, sorted into books by
// course, and a few public-domain classics from Project Gutenberg. Each book
// is created once (library_key); running it again only adds what's missing.
// Tests and trials can leave Gutenberg out, or fetch only a few Wikibooks pages.
const gutenbergBooks = () => (process.env.LIBRARY_GUTENBERG === "off" ? [] : GUTENBERG_BOOKS);
const WIKI_LIMIT = Number(process.env.LIBRARY_WIKI_LIMIT) || 6000;
const isServerOwner = (userId) => db.prepare("SELECT MIN(id) AS id FROM users").get().id === userId;
// Wikibooks is imported once: some books may stay empty (no drinks pages, say),
// so "done" is recorded rather than worked out from which books exist.
const wikibooksDone = () => !!db.prepare("SELECT 1 FROM data_fixes WHERE name='library:wikibooks'").get();
let libraryJob = { running: false, stage: "", found: 0, fetched: 0, error: "" };

// Wikimedia asks API users to go one request at a time and to back off when
// told to ("429 Too many requests", or a maxlag error): wait as long as it
// says (Retry-After), or longer each time, and keep going.
const WIKI_GAP_MS = Number(process.env.WIKI_GAP_MS ?? 1000);
// Wikimedia asks automated clients for a way to reach them, and treats those
// that give one better. Off unless the server's owner sets it.
const WIKI_UA = process.env.WIKIMEDIA_CONTACT ? USER_AGENT.replace(/\)$/, `; ${process.env.WIKIMEDIA_CONTACT})`) : USER_AGENT;
const wikiSleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function wikiGet(params) {
  const u = new URL(process.env.WIKIBOOKS_API || WIKIBOOKS_API); // overridable for tests
  for (const [k, v] of Object.entries({ format: "json", formatversion: "2", maxlag: "5", ...params })) u.searchParams.set(k, v);
  for (let attempt = 1; ; attempt++) {
    await wikiSleep(WIKI_GAP_MS);
    let wait = 0, why = "";
    try {
      const r = await fetch(u, { headers: { "user-agent": WIKI_UA }, signal: AbortSignal.timeout(60000) });
      const j = r.ok ? await r.json().catch(() => null) : null;
      if (j && !j.error) return j;
      why = j && j.error ? j.error.info || j.error.code : `Wikibooks answered ${r.status}`;
      wait = (Number(r.headers.get("retry-after")) || 0) * 1000;
    } catch (e) { why = e.message; }
    if (attempt >= 8) throw new Error(why);
    libraryJob.stage = `Wikibooks asked us to slow down — waiting`;
    await wikiSleep(Math.max(wait, Math.min(300000, 15000 * 2 ** (attempt - 1))));
  }
}
// Follow a query's "continue" to the end, merging page data by title.
async function wikiQueryAll(params, into = new Map()) {
  let cont = {};
  do {
    const j = await wikiGet({ action: "query", ...params, ...cont });
    for (const p of (j.query && j.query.pages) || []) {
      const have = into.get(p.title) || { title: p.title, wikitext: "", categories: [] };
      const rev = p.revisions && p.revisions[0];
      const content = rev && (rev.slots ? rev.slots.main && rev.slots.main.content : rev.content);
      if (content) have.wikitext = content;
      if (p.categories) have.categories.push(...p.categories.map((c) => c.title));
      into.set(p.title, have);
    }
    cont = j.continue || null;
  } while (cont);
  return into;
}
// Every recipe page: the members of Category:Recipes and its sub-categories.
async function wikiRecipeTitles(limit = 6000) {
  const seen = new Set(), titles = new Set(), queue = [["Category:Recipes", 0]];
  while (queue.length && titles.size < limit) {
    const [cat, depth] = queue.shift();
    if (seen.has(cat)) continue;
    seen.add(cat);
    let cont = {};
    do {
      const j = await wikiGet({ action: "query", list: "categorymembers", cmtitle: cat, cmtype: "page|subcat", cmlimit: "500", ...cont });
      for (const m of (j.query && j.query.categorymembers) || []) {
        if (m.ns === 14) { if (depth < 3) queue.push([m.title, depth + 1]); }
        else if (m.ns === 102 && /^Cookbook:/.test(m.title)) titles.add(m.title);
      }
      cont = j.continue || null;
      libraryJob.found = titles.size;
    } while (cont && titles.size < limit);
  }
  return [...titles].slice(0, limit);
}

async function importWikibooks(ownerId) {
  if (wikibooksDone()) return;
  const done = new Set(db.prepare("SELECT library_key FROM cookbooks WHERE library_key LIKE 'wikibooks:%'").all().map((r) => r.library_key));
  libraryJob.stage = "Finding Wikibooks recipes";
  const titles = await wikiRecipeTitles(WIKI_LIMIT);
  // Each page's source text and categories, 50 pages a request.
  const pages = new Map();
  for (let i = 0; i < titles.length; i += 50) {
    libraryJob.stage = "Downloading Wikibooks recipes";
    await wikiQueryAll({ prop: "revisions|categories", rvprop: "content", rvslots: "main", cllimit: "max", clshow: "!hidden",
      titles: titles.slice(i, i + 50).join("|"), redirects: "1" }, pages);
    libraryJob.fetched = Math.min(titles.length, i + 50);
  }
  // Sort into books, then store each book (that isn't in yet) for reading.
  const byBook = new Map();
  for (const p of pages.values()) {
    if (!worthReading(p.wikitext)) continue;
    // the summary box's course ("Dessert recipes") is the surest guide to a page's book
    const course = recipeSummary(p.wikitext).category;
    const key = bookFor(p.categories, p.title, course);
    if (!byBook.has(key)) byBook.set(key, []);
    byBook.get(key).push({ chapter: "", text: pageText(p.title, p.wikitext) });
  }
  for (const b of LIBRARY_BOOKS) {
    const docs = byBook.get(b.key);
    if (!docs || done.has(`wikibooks:${b.key}`)) continue;
    docs.sort((x, y) => x.text.localeCompare(y.text));
    const parts = splitIntoParts(docs).map((p) => ({ ...p, kind: "text", body: p.text }));
    createCookbook({ title: bookTitle(b.key), author: "Wikibooks contributors", addedBy: ownerId, parts,
      license: WIKIBOOKS_LICENSE, libraryKey: `wikibooks:${b.key}` });
  }
  db.prepare("INSERT OR REPLACE INTO data_fixes (name, ran_at) VALUES ('library:wikibooks', ?)").run(new Date().toISOString());
}

async function importGutenberg(ownerId) {
  for (const g of gutenbergBooks()) {
    const key = `gutenberg:${g.id}`;
    if (db.prepare("SELECT 1 FROM cookbooks WHERE library_key=?").get(key)) continue;
    libraryJob.stage = `Downloading “${g.title}”`;
    try {
      const { buf } = await fetchBookFile(gutenbergEpubUrl(g.id));
      const book = await cookbookFromFile(buf, g.title);
      createCookbook({ title: g.title, author: g.author || book.author, addedBy: ownerId, parts: book.parts,
        license: GUTENBERG_LICENSE, libraryKey: key });
    } catch (e) { console.error(`[library] ${g.title}:`, e.message); }
  }
}

app.get("/api/library", requireAuth, (req, res) => {
  const have = new Set(db.prepare("SELECT library_key FROM cookbooks WHERE library_key <> ''").all().map((r) => r.library_key));
  const complete = wikibooksDone() && gutenbergBooks().every((g) => have.has(`gutenberg:${g.id}`));
  res.json({ can_import: isServerOwner(req.userId), complete, books: have.size, ...libraryJob });
});
app.post("/api/library/import", requireAuth, (req, res) => {
  if (!isServerOwner(req.userId)) return res.status(403).json({ error: "Only the server's owner can add the library." });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  if (libraryJob.running) return res.json({ ok: true, running: true });
  libraryJob = { running: true, stage: "Starting", found: 0, fetched: 0, error: "" };
  (async () => {
    try { await importGutenberg(req.userId); await importWikibooks(req.userId); libraryJob.stage = "Added — being read"; }
    catch (e) { console.error("[library]", e); libraryJob.error = `Couldn't reach Wikibooks: ${e.message}`; }
    finally { libraryJob.running = false; }
  })();
  res.json({ ok: true, running: true });
});

// Estimate prep/cook time for an existing recipe that predates the feature.
const TIME_PROMPT = (title, ings, steps) => `Estimate hands-on PREP minutes and COOK minutes for this recipe. Return ONLY MINIFIED JSON: {"prep":minutes,"cook":minutes}. cook is 0 for no-cook recipes. Use printed times if the steps mention them, else estimate from the ingredients and method.
TITLE: ${title}
INGREDIENTS: ${ings}
STEPS: ${steps}`;

app.post("/api/recipes/:id/estimate-time", requireAuth, async (req, res) => {
  const row = db.prepare("SELECT * FROM recipes WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!row) return res.status(404).json({ error: "not found" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "no API key" });
  const ings = JSON.parse(row.ingredients || "[]").map((i) => i.name).join(", ");
  const steps = JSON.parse(row.steps || "[]").join(" ");
  let raw;
  try {
    raw = (await callClaude(TIME_PROMPT(row.title, ings, steps), 100)).replace(/```json|```/g, "").trim();
  } catch (e) {
    return res.json({ prep_min: 0, cook_min: 0 }); // best-effort
  }
  let obj;
  try { obj = JSON.parse(raw); }
  catch { const f = raw.indexOf("{"), l = raw.lastIndexOf("}"); try { obj = JSON.parse(raw.slice(f, l + 1)); } catch { return res.json({ prep_min: 0, cook_min: 0 }); } }
  const prep = Math.max(0, Math.round(Number(obj.prep) || 0));
  const cook = Math.max(0, Math.round(Number(obj.cook) || 0));
  db.prepare("UPDATE recipes SET prep_min=?, cook_min=? WHERE id=? AND user_id=?").run(prep, cook, req.params.id, req.userId);
  res.json({ prep_min: prep, cook_min: cook });
});

// Share a saved recipe with another account: copies it into their recipes.
app.post("/api/recipes/:id/share", requireAuth, (req, res) => {
  const to = (req.body.username || "").trim().toLowerCase();
  if (!to) return res.status(400).json({ error: "recipient username required" });
  const src = db.prepare("SELECT * FROM recipes WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!src) return res.status(404).json({ error: "recipe not found" });
  const me = db.prepare("SELECT username FROM users WHERE id=?").get(req.userId);
  if (me && to === me.username) return res.status(400).json({ error: "that's your own account" });
  const recipient = db.prepare("SELECT id FROM users WHERE username=?").get(to);
  if (!recipient) return res.status(404).json({ error: "no account with that username" });
  // Sharing the same recipe twice (or sharing back one they gave you) would
  // leave the recipient with two of the same thing to scroll past, so the copy
  // is skipped rather than renamed. The sender is told, so it isn't a silent no-op.
  const theirs = db.prepare("SELECT id,title,source_url FROM recipes WHERE user_id=?").all(recipient.id);
  const dupe = findDuplicateRecipe(theirs, { title: src.title, source_url: src.source_url });
  if (dupe) return res.json({ ok: true, to, duplicate: true, title: dupe.title });
  // copy the recipe verbatim to the recipient (photos/nutrition/steps/times included)
  db.prepare("INSERT INTO recipes (title,source_url,ingredients,steps,created,nutrition,photos,prep_min,cook_min,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(src.title, src.source_url, src.ingredients, src.steps, Date.now(), src.nutrition || "", src.photos || "", src.prep_min || 0, src.cook_min || 0, recipient.id);
  res.json({ ok: true, to, duplicate: false });
});

// ---------- meal plan ----------
// List planned meals in a date range (inclusive), each enriched with the
// recipe's times and ingredients so the client can compute cook/thaw reminders.
app.get("/api/meals", requireAuth, (req, res) => {
  const from = (req.query.from || "").slice(0, 10);
  const to = (req.query.to || "").slice(0, 10);
  let rows;
  if (from && to) rows = db.prepare("SELECT * FROM meal_plan WHERE user_id=? AND date>=? AND date<=? ORDER BY date, meal_time").all(req.userId, from, to);
  else rows = db.prepare("SELECT * FROM meal_plan WHERE user_id=? ORDER BY date, meal_time").all(req.userId);
  const enriched = rows.map((m) => {
    let recipe = null;
    if (m.recipe_id) {
      const r = db.prepare("SELECT id,title,prep_min,cook_min,ingredients FROM recipes WHERE id=? AND user_id=?").get(m.recipe_id, req.userId);
      if (r) recipe = { id: r.id, title: r.title, prep_min: r.prep_min, cook_min: r.cook_min, ingredients: JSON.parse(r.ingredients || "[]") };
    }
    return { ...m, recipe };
  });
  res.json(enriched);
});
app.post("/api/meals", requireAuth, (req, res) => {
  const date = (req.body.date || "").slice(0, 10);
  const meal_time = (req.body.meal_time || "").slice(0, 5);
  const recipe_id = req.body.recipe_id || null;
  let title = (req.body.title || "").trim();
  if (!date) return res.status(400).json({ error: "date required" });
  if (recipe_id) {
    const r = db.prepare("SELECT title FROM recipes WHERE id=? AND user_id=?").get(recipe_id, req.userId);
    if (!r) return res.status(404).json({ error: "recipe not found" });
    title = r.title;
  }
  if (!title) return res.status(400).json({ error: "a recipe or a meal name is required" });

  // A leftover night eats an earlier cook's spare portions, so it needs one to
  // point at: a night that cooked this same recipe, before this one, with more
  // portions than it ate itself.
  const wantsLeftover = String(req.body.kind || "") === "leftover";
  let kind = "cook", servings = batchSize(req.body.servings), cook_date = "";
  if (wantsLeftover) {
    if (!recipe_id) return res.status(400).json({ error: "leftovers have to be leftovers of a saved recipe" });
    const source = db.prepare(
      "SELECT date, servings FROM meal_plan WHERE user_id=? AND recipe_id=? AND kind='cook' AND date<? ORDER BY date DESC"
    ).get(req.userId, recipe_id, date);
    if (!source) return res.status(400).json({ error: `${title} isn't cooked on an earlier day` });
    const eaten = db.prepare(
      "SELECT COUNT(*) AS n FROM meal_plan WHERE user_id=? AND recipe_id=? AND kind='leftover' AND cook_date=?"
    ).get(req.userId, recipe_id, source.date).n;
    if (eaten >= batchSize(source.servings) - 1)
      return res.status(400).json({ error: `that batch of ${title} is already spoken for — cook a bigger one` });
    kind = "leftover"; servings = 1; cook_date = source.date;
  }

  const info = db.prepare("INSERT INTO meal_plan (user_id,date,meal_time,recipe_id,title,kind,servings,cook_date,created) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(req.userId, date, meal_time, recipe_id, title, kind, servings, cook_date, Date.now());
  res.json({ id: info.lastInsertRowid });
});
app.patch("/api/meals/:id", requireAuth, (req, res) => {
  const m = db.prepare("SELECT * FROM meal_plan WHERE id=? AND user_id=?").get(req.params.id, req.userId);
  if (!m) return res.status(404).json({ error: "not found" });
  const date = req.body.date != null ? String(req.body.date).slice(0, 10) : m.date;
  const meal_time = req.body.meal_time != null ? String(req.body.meal_time).slice(0, 5) : m.meal_time;
  db.prepare("UPDATE meal_plan SET date=?, meal_time=? WHERE id=? AND user_id=?").run(date, meal_time, req.params.id, req.userId);
  res.json({ ok: true });
});
app.delete("/api/meals/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM meal_plan WHERE id=? AND user_id=?").run(req.params.id, req.userId);
  res.json({ ok: true });
});

// ---------- weekly meal planner ----------
// Planning is the one job in this app that's actually reasoning rather than
// extraction — it has to weigh expiry against variety against time against
// budget — so it runs on Sonnet. It happens roughly once a week, so the cost
// difference against Haiku is a rounding error.
const PLAN_MODEL = "claude-sonnet-5";
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Everything the planner needs to know about the kitchen, as compact text.
function planContext(userId, days) {
  const recipes = db.prepare(
    "SELECT id,title,prep_min,cook_min,nutrition,ingredients FROM recipes WHERE user_id=? ORDER BY created DESC LIMIT 60"
  ).all(userId).map((r) => ({
    id: r.id, title: r.title, prep_min: r.prep_min || 0, cook_min: r.cook_min || 0,
    nutrition: r.nutrition ? JSON.parse(r.nutrition) : null,
    ingredients: JSON.parse(r.ingredients || "[]"),
  }));

  const pantry = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(userId)
    .map((p) => ({ ...p, shelf_life: p.shelf_life ? JSON.parse(p.shelf_life) : null }));

  // What's been eaten lately, so the planner doesn't serve chilli three weeks running.
  const since = new Date(Date.parse(days[0] + "T00:00:00Z") - 21 * 86400000).toISOString().slice(0, 10);
  const recent = db.prepare(
    "SELECT DISTINCT title FROM meal_plan WHERE user_id=? AND date>=? AND date<? ORDER BY date DESC LIMIT 25"
  ).all(userId, since, days[0]).map((m) => m.title);

  return { recipes, pantry, recent };
}

// Pantry lines ordered by urgency — what's about to go off has to be the first
// thing the planner sees, since using it up is the whole point.
function pantryLines(pantry, now = Date.now()) {
  return pantry
    .map((p) => ({ p, exp: expiryLabel(p, now) }))
    .sort((a, b) => (a.exp ? a.exp.days : Infinity) - (b.exp ? b.exp.days : Infinity))
    .slice(0, 60)
    .map(({ p, exp }) =>
      `- ${p.name}: ${p.base} ${p.base_unit}${exp ? ` (${exp.text})` : ""}${p.storage === "freezer" ? " [frozen]" : ""}`)
    .join("\n");
}

function recipeLines(recipes) {
  return recipes.map((r) => {
    const mins = (r.prep_min || 0) + (r.cook_min || 0);
    const kcal = r.nutrition && r.nutrition.calories ? `, ${Math.round(r.nutrition.calories)} kcal/serving` : "";
    const ings = r.ingredients.map((i) => i.name).slice(0, 8).join(", ");
    return `${r.id} | ${r.title} | ${mins ? mins + " min" : "time unknown"}${kcal} | ${ings}`;
  }).join("\n");
}

function constraintLines(c = {}) {
  const out = [];
  if (Number(c.budget) > 0) out.push(`- Keep the shopping under about $${Number(c.budget)}.`);
  if (Number(c.maxWeeknightMin) > 0)
    out.push(`- Monday to Friday, nothing that takes longer than ${Number(c.maxWeeknightMin)} minutes total.`);
  if (Number(c.vegetarianNights) > 0)
    out.push(`- Exactly ${Number(c.vegetarianNights)} of the seven meals must be vegetarian (no meat, poultry or fish).`);
  if (Number(c.skipDays) > 0) out.push(`- Leave ${Number(c.skipDays)} day(s) with no meal at all — eating out, or eating elsewhere.`);
  if (c.notes) out.push(`- ${String(c.notes).slice(0, 300)}`);
  return out.length ? out.join("\n") : "- None beyond the general rules.";
}

const PLAN_PROMPT = ({ days, recipes, pantry, recent, constraints }) =>
`Plan a week of dinners for one household. Choose ONLY from the saved recipes listed below, by their id.

Return ONLY MINIFIED JSON, no prose, no markdown:
{"days":[{"d":"YYYY-MM-DD","r":recipe_id,"k":"cook"|"leftover","b":batch,"t":"HH:MM","why":"short reason"}],"note":"one sentence about the week"}

Rules, in priority order:
1. Use up pantry stock that expires soonest. This matters more than anything else — food about to go off should drive the plan.
2. Prefer recipes the pantry already covers, so the shopping trip stays small.
3. Don't cook the same recipe twice in the week, and avoid anything in RECENTLY EATEN unless the pantry strongly favours it.
4. Vary the protein and the style night to night. Don't serve chicken four times.
5. Obey every constraint exactly.

One meal per day, every day, unless a constraint says otherwise. If a day genuinely shouldn't have a meal, leave it out.
t: when to eat, 24-hour "HH:MM". Use 18:00 unless a constraint suggests otherwise.
why: at most 12 words, the real reason ("uses spinach expiring Tue", "quick after work", "second night of Sunday's chilli").

LEFTOVERS — cook once, eat twice:
k is "cook" (made that night) or "leftover" (eating an earlier night's spare portions). Leave k out for a normal cooked night.
b is how many nights ONE cook feeds, 1 to 4. b:2 means a double batch: that night plus one more.
A "leftover" day must name the SAME recipe id as a "cook" day EARLIER in the week whose b left room for it — b:2 gives one leftover night, b:3 gives two. A leftover day needs no b.
Use this where it genuinely helps, not everywhere:
- Long-cooking dishes worth making once — stews, braises, chilli, soup, roasts, curry, bakes, big grains.
- Weeknights the constraints say are short on time. Leftovers take no cooking at all, so they beat a fast recipe on the worst night of the week.
- Leave a night or two between a cook and its leftovers rather than the same dish twice running, and don't stretch one dish past three nights.
Things that don't keep or reheat — crisp things, fried fish, salads, pasta dressed to order, anything at its best straight out of the pan — should be cooked fresh, b:1.

WEEK:
${days.map((d) => `${d} (${WEEKDAY[new Date(d + "T00:00:00Z").getUTCDay()]})`).join("\n")}

CONSTRAINTS:
${constraints}

PANTRY, most urgent first:
${pantry || "(empty)"}

RECENTLY EATEN (last 3 weeks):
${recent || "(nothing recorded)"}

SAVED RECIPES — id | title | total time | calories | ingredients:
${recipes}`;

app.post("/api/plan/generate", requireAuth, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not set on the server" });
  const weekStart = String(req.body.weekStart || "").slice(0, 10);
  const days = weekDates(weekStart);
  if (!days.length) return res.status(400).json({ error: "a valid weekStart (YYYY-MM-DD) is required" });

  const { recipes, pantry, recent } = planContext(req.userId, days);
  if (recipes.length < 3)
    return res.status(422).json({ error: "Save at least 3 recipes first — the planner picks from your saved ones." });

  let raw;
  try {
    raw = (await callClaude(PLAN_PROMPT({
      days,
      recipes: recipeLines(recipes),
      pantry: pantryLines(pantry),
      recent: recent.join(", "),
      constraints: constraintLines(req.body.constraints),
    }), 2000, PLAN_MODEL)).replace(/```json|```/g, "").trim();
  } catch (e) {
    return res.status(422).json({ error: "Couldn't build a plan just now. Try again in a moment." });
  }

  const obj = looseJson(raw);
  const { meals, dropped, empty } = normalizeProposal(obj, { recipes, weekStart });
  if (!meals.length)
    return res.status(422).json({ error: "The planner didn't return anything usable. Try again." });

  // What this plan would cost you at the shop, and what it needs you to buy.
  // Cook nights only, scaled to their batch — a leftover night's food was
  // bought once already, on the night it was cooked.
  const shopping = planShoppingList(cookedRecipes(meals, recipes), pantry);
  const purchases = db.prepare("SELECT name,price,packages FROM purchases WHERE user_id=?").all(req.userId);

  res.json({
    weekStart,
    meals,
    dropped,
    empty,
    note: String((obj && obj.note) || "").slice(0, 300),
    summary: summarizePlan(meals, recipes),
    shopping,
    cost: estimateListCost(shopping, purchases),
  });
});

// Write an accepted plan. Nothing here trusts the client either — every meal is
// re-checked against the user's own recipes and the week it claims to be in.
app.post("/api/plan/apply", requireAuth, (req, res) => {
  const weekStart = String(req.body.weekStart || "").slice(0, 10);
  const days = weekDates(weekStart);
  if (!days.length) return res.status(400).json({ error: "a valid weekStart is required" });

  const recipes = db.prepare("SELECT id,title,ingredients FROM recipes WHERE user_id=?").all(req.userId)
    .map((r) => ({ ...r, ingredients: JSON.parse(r.ingredients || "[]") }));
  const { meals } = normalizeProposal({ days: req.body.meals || [] }, { recipes, weekStart });
  if (!meals.length) return res.status(400).json({ error: "no valid meals to save" });

  const replace = req.body.replace !== false; // default: this plan owns the week
  const addToList = !!req.body.addToList;

  const result = db.transaction(() => {
    if (replace)
      db.prepare("DELETE FROM meal_plan WHERE user_id=? AND date>=? AND date<=?")
        .run(req.userId, days[0], days[6]);
    const ins = db.prepare("INSERT INTO meal_plan (user_id,date,meal_time,recipe_id,title,kind,servings,cook_date,created) VALUES (?,?,?,?,?,?,?,?,?)");
    for (const m of meals)
      ins.run(req.userId, m.date, m.meal_time, m.recipe_id, m.title, m.kind, m.servings, m.cook_date, Date.now());

    if (!addToList) return { added: 0 };
    const pantry = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(req.userId);
    const r = putOnList(req.userId, planShoppingList(cookedRecipes(meals, recipes), pantry));
    return { added: r.added + r.raised };
  })();

  res.json({ ok: true, saved: meals.length, listItems: result.added });
});

// Make sure the list has what these meals need. It tops up rather than adds
// (see topUpList), so doing it twice changes nothing the second time. Call it
// inside a transaction.
function putOnList(userId, needed) {
  const list = db.prepare("SELECT * FROM list WHERE user_id=?").all(userId);
  const { add, raise, covered } = topUpList(list, needed);
  for (const r of raise) db.prepare("UPDATE list SET packages=? WHERE id=? AND user_id=?").run(r.packages, r.id, userId);
  for (const item of add)
    db.prepare("INSERT INTO list (name,packages,base_unit,pkg_label,pkg_base,checked,user_id) VALUES (?,?,?,?,?,0,?)")
      .run(item.name, item.packages, item.base_unit, item.pkg_label, item.pkg_base, userId);
  return { added: add.length, raised: raise.length, covered };
}

// The groceries for a week that's already on the Plan tab — one planned by
// hand, or changed since it was accepted. Same sums as accepting a proposal:
// every cook night's ingredients, batches multiplied, leftover nights free,
// pantry stock taken off once for the whole week.
//
// `from` is the phone's own today. Nights before it are left out: they've been
// cooked, and what they used has already come off the pantry.
app.post("/api/plan/shop", requireAuth, (req, res) => {
  const days = weekDates(String(req.body.weekStart || "").slice(0, 10));
  if (!days.length) return res.status(400).json({ error: "a valid weekStart is required" });
  const today = String(req.body.from || "");
  const from = /^\d{4}-\d{2}-\d{2}$/.test(today) && today > days[0] ? today : days[0];

  const meals = db.prepare("SELECT * FROM meal_plan WHERE user_id=? AND date>=? AND date<=? ORDER BY date")
    .all(req.userId, from, days[6]);
  const recipes = db.prepare("SELECT id,title,ingredients FROM recipes WHERE user_id=?").all(req.userId)
    .map((r) => ({ ...r, ingredients: JSON.parse(r.ingredients || "[]") }));
  const cooking = cookedRecipes(meals, recipes);
  if (!cooking.length) return res.status(422).json({ error: "No recipes planned for the rest of this week yet." });

  const pantry = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(req.userId);
  const needed = planShoppingList(cooking, pantry);
  const result = db.transaction(() => putOnList(req.userId, needed))();
  res.json({ ok: true, meals: cooking.length, ...result });
});

// ---------- web push ----------
// Reminders go out as *payload-free* pushes: the notification text lives in
// push_queue, and the service worker fetches it when the push wakes it up. That
// skips the RFC 8291 payload encryption entirely — all we have to sign is the
// VAPID auth header — while the notification itself still says something useful.
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:pantry@example.com";
const pushEnabled = () => !!(VAPID_PUBLIC && VAPID_PRIVATE);

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// The VAPID keys are raw EC values (65-byte uncompressed point, 32-byte scalar).
// Node signs with a KeyObject, so rebuild the JWK form those two encode.
function vapidPrivateKey() {
  const pub = Buffer.from(VAPID_PUBLIC, "base64url");
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 point");
  return crypto.createPrivateKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)), d: VAPID_PRIVATE },
  });
}

// Signed JWT proving to the push service who is sending. `aud` is the origin of
// the subscription endpoint, so it's per-push-service, not per-subscription.
function vapidToken(audience) {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: VAPID_SUBJECT,
  }));
  const signature = crypto.sign("sha256", Buffer.from(`${header}.${claims}`),
    { key: vapidPrivateKey(), dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${b64url(signature)}`;
}

// Ring one device. Returns false if the subscription is dead and should be dropped.
async function sendPush(endpoint) {
  const audience = new URL(endpoint).origin;
  const r = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${vapidToken(audience)}, k=${VAPID_PUBLIC}`,
      TTL: "3600",
      "Content-Length": "0",
    },
  });
  // 404/410 mean the browser threw the subscription away (uninstalled, cleared data).
  if (r.status === 404 || r.status === 410) return false;
  if (!r.ok) console.error(`[push] ${r.status} from ${audience}: ${(await r.text()).slice(0, 200)}`);
  return true;
}

// Queue a notification for a user and wake their devices.
async function notify(userId, { title, body, tag }) {
  db.prepare("INSERT INTO push_queue (user_id,title,body,tag,created) VALUES (?,?,?,?,?)")
    .run(userId, title, body || "", tag || "", Date.now());
  for (const s of db.prepare("SELECT * FROM push_subs WHERE user_id=?").all(userId)) {
    try {
      if (!(await sendPush(s.endpoint))) db.prepare("DELETE FROM push_subs WHERE id=?").run(s.id);
    } catch (e) {
      console.error("[push] send failed:", e.message);
    }
  }
}

// Real push services are always https; plain http is allowed on loopback so the
// whole flow can be exercised locally against a stub.
function validPushEndpoint(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

app.get("/api/push/key", (_, res) => res.json({ key: VAPID_PUBLIC, enabled: pushEnabled() }));

app.post("/api/push/subscribe", requireAuth, (req, res) => {
  const endpoint = String(req.body.endpoint || "");
  if (!validPushEndpoint(endpoint)) return res.status(400).json({ error: "a valid https push endpoint is required" });
  const tz = Number(req.body.tz_offset);
  // Re-subscribing refreshes the timezone (and re-homes a device to this account).
  db.prepare(`INSERT INTO push_subs (user_id,endpoint,tz_offset,created) VALUES (?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, tz_offset=excluded.tz_offset`)
    .run(req.userId, endpoint, Number.isFinite(tz) ? tz : 0, Date.now());
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", requireAuth, (req, res) => {
  db.prepare("DELETE FROM push_subs WHERE endpoint=? AND user_id=?").run(String(req.body.endpoint || ""), req.userId);
  res.json({ ok: true });
});

app.get("/api/push/status", requireAuth, (req, res) => {
  const endpoint = String(req.query.endpoint || "");
  const row = endpoint ? db.prepare("SELECT 1 FROM push_subs WHERE endpoint=? AND user_id=?").get(endpoint, req.userId) : null;
  res.json({ enabled: pushEnabled(), subscribed: !!row });
});

// Called by the service worker when a push arrives. Identified by the endpoint,
// which only that browser and the push service know — the SW has no cookie
// guarantee of its own. Reminders older than 6 hours are dropped rather than
// popping up long after they were useful.
app.post("/api/push/pending", (req, res) => {
  const endpoint = String(req.body.endpoint || "");
  const sub = db.prepare("SELECT * FROM push_subs WHERE endpoint=?").get(endpoint);
  if (!sub) return res.status(404).json({ error: "unknown subscription" });
  const cutoff = Date.now() - 6 * 3600 * 1000;
  const rows = db.prepare("SELECT * FROM push_queue WHERE user_id=? AND delivered=0 AND created>=? ORDER BY id").all(sub.user_id, cutoff);
  db.prepare("UPDATE push_queue SET delivered=1 WHERE user_id=? AND delivered=0").run(sub.user_id);
  res.json({ items: rows.map((r) => ({ title: r.title, body: r.body, tag: r.tag })) });
});

// ---------- reminder scheduler ----------
// Server-side twin of the client's mealReminders(): work out when to start
// cooking and when to pull things out of the freezer. The client renders these
// as text in the Plan tab; here they become notifications that arrive on time.
function fmtClock(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const ap = h < 12 ? "AM" : "PM";
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${ap}`;
}
function minutesText(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

// Every reminder a user's upcoming meals imply, as {key, at, title, body, tag}.
function dueReminders(userId, tzOffset, now) {
  const out = [];
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  // Look a few days either side so timezone skew can't clip the edges.
  const from = day(now - 86400000), to = day(now + 4 * 86400000);
  const meals = db.prepare("SELECT * FROM meal_plan WHERE user_id=? AND date>=? AND date<=?").all(userId, from, to);
  if (!meals.length) return out;

  const pantry = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(userId)
    .map((p) => ({ ...p, shelf_life: p.shelf_life ? JSON.parse(p.shelf_life) : null }));

  for (const m of meals) {
    if (!m.meal_time || !m.recipe_id) continue;
    // Leftovers are reheated, not cooked: no start time to warn about, and the
    // freezer was raided days ago.
    if (m.kind === "leftover") continue;
    const r = db.prepare("SELECT * FROM recipes WHERE id=? AND user_id=?").get(m.recipe_id, userId);
    if (!r) continue;
    // The stored date/time is local to the shopper; tz_offset converts it to real time.
    const t = mealTimes({ date: m.date, time: m.meal_time, tzOffset,
      prepMin: r.prep_min, cookMin: r.cook_min });
    if (!t) continue;
    const { eatAt, cookStart, totalMin } = t;
    if (cookStart) {
      out.push({
        key: `${m.id}:cook:${cookStart}`, at: cookStart,
        title: `Start cooking: ${r.title}`,
        body: `Eating at ${fmtClock(m.meal_time)} · ${minutesText(totalMin)} to go`,
        tag: `cook-${m.id}`,
      });
    }

    // Thaw: ingredients we hold only as frozen stock, pulled out early enough to
    // be ready when cooking starts.
    const deadline = cookStart || eatAt;
    for (const ing of JSON.parse(r.ingredients || "[]")) {
      const batches = pantry.filter((p) => norm(p.name) === norm(ing.name));
      if (!batches.length) continue;
      const stateOf = (b) => b.storage || (b.shelf_life && b.shelf_life.where) || "";
      if (!batches.every((b) => stateOf(b) === "freezer")) continue; // something unfrozen is on hand
      const hours = batches.map((b) => b.shelf_life && b.shelf_life.thaw_hours).find((v) => typeof v === "number" && v > 0);
      if (!hours) continue;
      const at = thawAtMs(deadline, hours);
      out.push({
        key: `${m.id}:thaw:${ing.name}:${at}`, at,
        title: `Take out to thaw: ${ing.name}`,
        body: `For ${r.title} · needs about ${hours >= 24 ? Math.round(hours / 24) + " days" : hours + "h"}`,
        tag: `thaw-${m.id}-${ing.name}`,
      });
    }
  }
  return out;
}

// The once-a-day "this is about to go off" nudge.
//
// Meal reminders fire at a moment the meal itself decides. This one has no such
// moment, so it gets one: 9am where the shopper is, once, whether or not
// anything is planned. The key is the local date, so a phone that changes
// timezone mid-week still gets exactly one a day.
function expiryReminder(userId, tzOffset, now) {
  const today = localDay(now, tzOffset);
  const at = eatAtMs(today, DIGEST_HOUR, tzOffset);
  if (at == null || !isDue(at, now, REMINDER_WINDOW_MS)) return null;

  const pantry = db.prepare("SELECT * FROM pantry WHERE user_id=?").all(userId)
    .map((p) => ({ ...p, shelf_life: p.shelf_life ? JSON.parse(p.shelf_life) : null }));
  if (!pantry.length) return null;
  const recipes = db.prepare("SELECT id,title,ingredients FROM recipes WHERE user_id=?").all(userId)
    .map((r) => ({ ...r, ingredients: JSON.parse(r.ingredients || "[]") }));

  // Anything a meal in the week ahead already uses is a decision that's been
  // made. The digest is for food nothing is going to happen to.
  const planned = [];
  const upcoming = db.prepare("SELECT recipe_id FROM meal_plan WHERE user_id=? AND date>=? AND date<=?")
    .all(userId, today, localDay(now + 7 * 86400000, tzOffset));
  for (const m of upcoming) {
    const r = recipes.find((x) => x.id === m.recipe_id);
    if (r) for (const ing of r.ingredients) planned.push(ing.name);
  }

  const digest = expiryDigest({ pantry, recipes, planned, now });
  if (!digest) return null;
  return {
    key: `expiry:${today}`,
    at,
    title: digest.title,
    body: digest.body,
    tag: "expiry",
  };
}

async function runReminderSweep() {
  if (!pushEnabled()) return;
  const now = Date.now();
  // One row per subscribed user; a user's devices should agree on the timezone,
  // so the most recently registered one wins.
  const users = db.prepare("SELECT user_id, MAX(id) AS newest, tz_offset FROM push_subs GROUP BY user_id").all();
  for (const u of users) {
    let due;
    try {
      due = dueReminders(u.user_id, u.tz_offset, now);
    } catch (e) {
      console.error("[push] reminder build failed:", e.message);
      continue;
    }
    try {
      const digest = expiryReminder(u.user_id, u.tz_offset, now);
      if (digest) due.push(digest);
    } catch (e) {
      // A broken digest must not cost someone their "start cooking" reminder.
      console.error("[push] expiry digest failed:", e.message);
    }
    for (const rem of due) {
      if (!isDue(rem.at, now, REMINDER_WINDOW_MS)) continue;
      const claimed = db.prepare("INSERT OR IGNORE INTO sent_reminders (key,user_id,sent) VALUES (?,?,?)")
        .run(rem.key, u.user_id, now).changes;
      if (!claimed) continue; // already sent on an earlier sweep
      await notify(u.user_id, rem);
      console.log(`[push] sent "${rem.title}" to user ${u.user_id}`);
    }
  }
  // Housekeeping: delivered notifications and old dedupe keys aren't needed.
  db.prepare("DELETE FROM push_queue WHERE delivered=1 AND created < ?").run(now - 86400000);
  db.prepare("DELETE FROM sent_reminders WHERE sent < ?").run(now - 30 * 86400000);
}

if (pushEnabled()) {
  setInterval(() => { runReminderSweep().catch((e) => console.error("[push] sweep:", e.message)); }, 60000);
  console.log("[push] reminders enabled");
} else {
  console.log("[push] reminders off — set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to turn them on (npm run vapid)");
}

// ---------- export & restore ----------
// All of this lives in one SQLite file on one disk. A recipe book worth two
// years of typing shouldn't depend on that disk still being there, so it can be
// downloaded whole and put back.
//
// The JSON goes out in the shape the tables are in, minus the ids and the
// user_id — ids are meaningless in someone else's database, and an import
// re-links a meal to its recipe by title instead.
app.get("/api/export", requireAuth, (req, res) => {
  const rows = (sql) => db.prepare(sql).all(req.userId);
  const payload = {
    app: "pantry-list",
    version: BACKUP_VERSION,
    exported: Date.now(),
    // The JSON columns go out parsed, so the file is readable and portable
    // rather than JSON wrapped in strings. The import side takes either.
    recipes: rows("SELECT title,source_url,ingredients,steps,nutrition,photos,prep_min,cook_min,created FROM recipes WHERE user_id=? ORDER BY created")
      .map((r) => ({ ...r, ingredients: parseJson(r.ingredients, []), steps: parseJson(r.steps, []),
        nutrition: parseJson(r.nutrition, null), photos: parseJson(r.photos, []) })),
    pantry: rows("SELECT name,base,base_unit,pkg_label,pkg_base,added,storage,shelf_life FROM pantry WHERE user_id=? ORDER BY id")
      .map((p) => ({ ...p, shelf_life: parseJson(p.shelf_life, null) })),
    list: rows("SELECT name,packages,base_unit,pkg_label,pkg_base,checked FROM list WHERE user_id=? ORDER BY id"),
    meals: rows("SELECT date,meal_time,title,kind,servings,cook_date,created FROM meal_plan WHERE user_id=? ORDER BY date"),
    purchases: rows("SELECT name,price,packages,ym,bought,source FROM purchases WHERE user_id=? ORDER BY bought"),
    walmart: rows("SELECT name,item_id,title FROM walmart_items WHERE user_id=? ORDER BY name"),
  };
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Disposition", `attachment; filename="pantry-backup-${day}.json"`);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.send(JSON.stringify(payload, null, 2));
});

// Read a backup back in. Two-step by design: `dryRun` says what would happen,
// so the confirmation the user is given is the real answer rather than a guess.
app.post("/api/import", requireAuth, (req, res) => {
  const { data, error } = readBackup(req.body && req.body.backup);
  if (error) return res.status(400).json({ error });

  const mode = req.body.mode === "replace" ? "replace" : "merge";
  const existing = {
    recipes: db.prepare("SELECT id,title,source_url FROM recipes WHERE user_id=?").all(req.userId),
    pantry: db.prepare("SELECT name,added FROM pantry WHERE user_id=?").all(req.userId),
    list: db.prepare("SELECT name FROM list WHERE user_id=?").all(req.userId),
    meals: db.prepare("SELECT date,title FROM meal_plan WHERE user_id=?").all(req.userId),
    purchases: db.prepare("SELECT name,price,bought FROM purchases WHERE user_id=?").all(req.userId),
    walmart: db.prepare("SELECT name FROM walmart_items WHERE user_id=?").all(req.userId),
  };
  const plan = planRestore(data, existing, { mode });
  const summary = describeRestore(plan);
  if (req.body.dryRun) return res.json({ dryRun: true, mode, summary, counts: countsOf(plan) });

  const now = Date.now();
  db.transaction(() => {
    if (plan.clear) {
      for (const t of ["recipes", "pantry", "list", "meal_plan", "purchases", "walmart_items"])
        db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(req.userId);
    }
    for (const r of plan.add.recipes) {
      db.prepare("INSERT INTO recipes (title,source_url,ingredients,steps,nutrition,photos,prep_min,cook_min,created,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(str(r.title), str(r.source_url), jsonText(r.ingredients, "[]"), jsonText(r.steps, "[]"),
          jsonText(r.nutrition, ""), jsonText(r.photos, ""), int(r.prep_min), int(r.cook_min),
          int(r.created) || now, req.userId);
    }
    for (const p of plan.add.pantry) {
      db.prepare("INSERT INTO pantry (name,base,base_unit,pkg_label,pkg_base,added,storage,shelf_life,user_id) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(str(p.name), num(p.base), str(p.base_unit) || "count", str(p.pkg_label) || "each",
          num(p.pkg_base) || 1, int(p.added), str(p.storage), jsonText(p.shelf_life, ""), req.userId);
    }
    for (const l of plan.add.list) {
      db.prepare("INSERT INTO list (name,packages,base_unit,pkg_label,pkg_base,checked,user_id) VALUES (?,?,?,?,?,?,?)")
        .run(str(l.name), num(l.packages) || 1, str(l.base_unit) || "count", str(l.pkg_label) || "each",
          num(l.pkg_base) || 1, l.checked ? 1 : 0, req.userId);
    }
    // Meals point at a recipe by title, since the backup's ids mean nothing
    // here. A meal whose recipe is gone keeps its title and reads as a note.
    for (const m of plan.add.meals) {
      const r = db.prepare("SELECT id FROM recipes WHERE user_id=? AND title=?").get(req.userId, str(m.title));
      db.prepare("INSERT INTO meal_plan (user_id,date,meal_time,recipe_id,title,kind,servings,cook_date,created) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(req.userId, str(m.date).slice(0, 10), str(m.meal_time).slice(0, 5), r ? r.id : null,
          str(m.title), m.kind === "leftover" ? "leftover" : "cook", batchSize(m.servings),
          str(m.cook_date).slice(0, 10), int(m.created) || now);
    }
    for (const p of plan.add.purchases) {
      db.prepare("INSERT INTO purchases (user_id,name,price,packages,ym,bought,source) VALUES (?,?,?,?,?,?,?)")
        .run(req.userId, str(p.name), num(p.price), num(p.packages) || 1, str(p.ym),
          int(p.bought) || now, str(p.source) || "backup");
    }
    // The item number is checked again on the way in: it ends up in a link.
    for (const w of plan.add.walmart) {
      const read = readWalmartLink(str(w.item_id));
      if (!read.id || !str(w.name).trim()) continue;
      db.prepare("INSERT OR REPLACE INTO walmart_items (user_id,key,name,item_id,title,updated) VALUES (?,?,?,?,?,?)")
        .run(req.userId, productKey(str(w.name)), str(w.name).trim().slice(0, 200), read.id, str(w.title).slice(0, 120), now);
    }
  })();

  res.json({ ok: true, mode, summary, counts: countsOf(plan) });
});

const countsOf = (plan) => Object.fromEntries(
  Object.keys(plan.add).map((k) => [k, { added: plan.add[k].length, skipped: plan.skipped[k] || 0 }]));

// Restoring means writing a file the server didn't produce, so every field is
// coerced to the type its column expects rather than trusted.
const str = (v) => (v == null ? "" : String(v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v) => Math.round(num(v));
// JSON columns hold text. A backup carries them already parsed (they went out
// through res.json) or, from an older file, still as strings.
const parseJson = (v, fallback) => {
  if (!v) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const jsonText = (v, fallback) => {
  if (v == null || v === "") return fallback;
  return typeof v === "string" ? v : JSON.stringify(v);
};

// ---------- natural voice (OpenAI text-to-speech) ----------
// Phones only let web apps use their basic voices, which sound robotic. With
// OPENAI_API_KEY set, cook mode's "read steps aloud" plays a natural voice
// made here instead: GET /api/tts?t=<step text>&v=<voice> answers with an MP3.
// Each clip is saved to disk (next to the database, so on Railway it lives on
// the volume) and keyed by its exact text and voice, so a step is only ever
// paid for once. The phone falls back to its own voice if this fails.
const OPENAI_BASE = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const TTS_MODEL = process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts";
const TTS_VOICES = ["coral", "nova", "sage", "shimmer", "ballad", "alloy", "ash", "echo", "fable", "onyx", "verse"];
const TTS_VOICE = TTS_VOICES.includes(process.env.OPENAI_TTS_VOICE) ? process.env.OPENAI_TTS_VOICE : "coral";
const TTS_INSTRUCTIONS =
  "You're reading one step of a recipe to someone cooking in their kitchen. Speak warmly and clearly, " +
  "at a relaxed, natural pace, like a friend reading it out for them. Say numbers and measurements naturally.";
const TTS_DAILY_LIMIT = Number(process.env.TTS_DAILY_LIMIT) || 300; // new clips per account per day
const TTS_DIR = join(dirname(DB_PATH), "tts-cache");
const ttsInflight = new Map();  // clip key -> promise, so two requests for one step make one clip
const ttsToday = new Map();     // userId -> { day, n }
// After OpenAI turns us away (bad key, out of credit, rate limit), stop asking
// for a few minutes: the phone then falls back to its own voice at once
// instead of waiting on a doomed request for every step.
let ttsPausedUntil = 0;

app.get("/api/tts/status", requireAuth, (req, res) =>
  res.json({ enabled: !!process.env.OPENAI_API_KEY, voices: TTS_VOICES, voice: TTS_VOICE }));

async function makeClip(text, voice, file) {
  const r = await fetch(`${OPENAI_BASE}/audio/speech`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: TTS_MODEL, voice, input: text, instructions: TTS_INSTRUCTIONS, response_format: "mp3" }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    const detail = (await r.text().catch(() => "")).slice(0, 300);
    if (r.status === 401 || r.status === 403 || r.status === 429) ttsPausedUntil = Date.now() + 5 * 60 * 1000;
    throw new Error(`OpenAI speech ${r.status}: ${detail}`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error("OpenAI speech returned no audio");
  mkdirSync(TTS_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, file); // never leave a half-written clip under the real name
}

app.get("/api/tts", requireAuth, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: "natural voice is off (no OPENAI_API_KEY)" });
  const text = speakable(String(req.query.t || "")).slice(0, 2000);
  if (!text) return res.status(400).json({ error: "nothing to read" });
  const voice = TTS_VOICES.includes(req.query.v) ? req.query.v : TTS_VOICE;
  const key = crypto.createHash("sha256").update([TTS_MODEL, voice, TTS_INSTRUCTIONS, text].join("\n")).digest("hex");
  const file = join(TTS_DIR, `${key}.mp3`);
  // sendFile answers byte-range requests, which Safari insists on for audio.
  const send = () => res.sendFile(file, { maxAge: "365d", immutable: true, headers: { "Content-Type": "audio/mpeg" } });
  if (existsSync(file)) return send();
  if (Date.now() < ttsPausedUntil) return res.status(503).json({ error: "natural voice paused — check the OpenAI account" });

  let job = ttsInflight.get(key), started = false;
  if (!job) {
    started = true;
    const day = new Date().toISOString().slice(0, 10);
    const used = ttsToday.get(req.userId);
    const n = used && used.day === day ? used.n : 0;
    if (n >= TTS_DAILY_LIMIT) return res.status(429).json({ error: "daily natural-voice limit reached" });
    ttsToday.set(req.userId, { day, n: n + 1 });
    job = makeClip(text, voice, file).finally(() => ttsInflight.delete(key));
    ttsInflight.set(key, job);
  }
  try { await job; }
  catch (e) {
    console.error("[tts]", e.message);
    const used = ttsToday.get(req.userId);
    if (started && used && used.n > 0) used.n--; // a clip that failed doesn't count against the day
    return res.status(502).json({ error: "couldn't make the voice clip" });
  }
  send();
});

app.get("/api/version", (_, res) => { res.setHeader("Cache-Control", "no-store"); res.json({ version: VERSION }); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Pantry running on ${PORT} [${VERSION}]`));
