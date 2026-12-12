// /api/plan/shop against a real server: a week planned by hand goes onto the
// list with the pantry taken off, and pressing it again doesn't double it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("plan shop: the week's shortfall, once, from today on", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pantry-shop-"));
  const port = 31000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, "test.db") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("Pantry running")) { clearTimeout(timer); resolve(); }
    });
    child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
  });

  const base = `http://127.0.0.1:${port}/api`;
  const reg = await fetch(base + "/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "planner", password: "secret1" }),
  });
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const call = async (path, method = "GET", body) => {
    const res = await fetch(base + path, {
      method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const ing = (name, use_base, pkg_base) => ({ name, use_base, base_unit: "g", pkg_label: `${pkg_base} g pack`, pkg_base });
  const save = async (title, ingredients) =>
    (await call("/recipes", "POST", { title, ingredients, steps: ["Cook."] })).body.id;
  const curry = await save("Curry", [ing("chicken thighs", 600, 500), ing("rice", 300, 1000)]);
  const stirfry = await save("Stir fry", [ing("chicken thighs", 500, 500), ing("broccoli", 300, 300)]);
  const pasta = await save("Pasta", [ing("spaghetti", 400, 500)]);

  // A week starting Sunday 2030-06-02. Sunday's pasta is in the past by "today".
  const week = "2030-06-02";
  const plan = (date, recipe_id, extra = {}) => call("/meals", "POST", { date, meal_time: "18:00", recipe_id, ...extra });
  await plan("2030-06-02", pasta);
  await plan("2030-06-04", curry);
  await plan("2030-06-06", stirfry);

  // 1 kg of rice at home covers the curry; one pack of chicken doesn't cover both nights.
  await call("/pantry", "POST", { name: "rice", base: 1000, base_unit: "g", pkg_label: "1000 g pack", pkg_base: 1000 });
  await call("/pantry", "POST", { name: "chicken thighs", base: 500, base_unit: "g", pkg_label: "500 g pack", pkg_base: 500 });
  // Already jotted on the list: one broccoli (enough) and nothing else.
  await call("/list", "POST", { name: "Broccoli", packages: 1, pkg_label: "300 g pack", pkg_base: 300, base_unit: "g" });

  let r = await call("/plan/shop", "POST", { weekStart: week, from: "2030-06-03" });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.meals, r.body.added, r.body.raised, r.body.covered], [2, 1, 0, 1]);
  const names = (rows) => rows.map((l) => `${l.name}:${l.packages}`).sort();
  // 1100 g needed across both nights, 500 g at home -> 600 g short -> 2 packs.
  // No rice (covered), no spaghetti (Sunday has gone), broccoli untouched.
  assert.deepEqual(names((await call("/list")).body), ["Broccoli:1", "chicken thighs:2"]);

  // Again: nothing changes.
  r = await call("/plan/shop", "POST", { weekStart: week, from: "2030-06-03" });
  assert.deepEqual([r.body.added, r.body.raised, r.body.covered], [0, 0, 2]);
  assert.deepEqual(names((await call("/list")).body), ["Broccoli:1", "chicken thighs:2"]);

  // One more meal planned, then pressed again: only the new shortfall arrives.
  await plan("2030-06-07", pasta);
  r = await call("/plan/shop", "POST", { weekStart: week, from: "2030-06-03" });
  assert.deepEqual([r.body.added, r.body.raised], [1, 0]);
  assert.deepEqual(names((await call("/list")).body), ["Broccoli:1", "chicken thighs:2", "spaghetti:1"]);

  // Viewed before the week starts, every night counts.
  r = await call("/plan/shop", "POST", { weekStart: week, from: "2030-05-20" });
  assert.equal(r.body.meals, 4);
  assert.deepEqual(names((await call("/list")).body), ["Broccoli:1", "chicken thighs:2", "spaghetti:2"]);

  // Nothing left to cook, or no week at all, says so rather than doing nothing quietly.
  assert.equal((await call("/plan/shop", "POST", { weekStart: "2030-06-09" })).status, 422);
  assert.equal((await call("/plan/shop", "POST", { weekStart: "nope" })).status, 400);
});
