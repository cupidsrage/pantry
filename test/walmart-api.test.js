// /api/walmart against a real server: a pick is kept per account and per item
// name, a bad paste is refused with a reason, and picks survive a backup.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("walmart picks: saved, replaced, refused, private, and backed up", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pantry-wm-"));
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
  const login = async (username) => {
    const reg = await fetch(base + "/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: "secret1" }),
    });
    const cookie = reg.headers.get("set-cookie").split(";")[0];
    return async (path, method = "GET", body) => {
      const res = await fetch(base + path, {
        method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };
  };
  const call = await login("shopper");

  assert.deepEqual((await call("/walmart")).body, []);

  const milk = "https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114?from=/search";
  let r = await call("/walmart", "PUT", { name: "Milk", link: milk });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.products, [{ key: "milk", name: "Milk", item_id: "10450114", title: "Great Value Whole Milk Gallon" }]);

  // Picking again for the same item — however it's spelled — replaces the pick.
  r = await call("/walmart", "PUT", { name: "milks", link: "660768274" });
  assert.equal(r.body.products.length, 1);
  assert.equal(r.body.products[0].item_id, "660768274");

  // Refused, with something to show, and nothing changes.
  for (const link of ["https://www.walmart.com/search?q=eggs", "https://example.com/ip/Eggs/145051970", ""]) {
    r = await call("/walmart", "PUT", { name: "eggs", link });
    assert.equal(r.status, 400, link);
    assert.ok(r.body.error, link);
  }
  assert.equal((await call("/walmart", "PUT", { name: " ", link: milk })).status, 400);
  assert.equal((await call("/walmart")).body.length, 1);

  // Someone else's account sees none of it.
  const other = await login("neighbour");
  assert.deepEqual((await other("/walmart")).body, []);

  // The picks are in the backup, and restoring into an account that already
  // has one for "milk" keeps the one that's there.
  await call("/walmart", "PUT", { name: "eggs", link: "https://www.walmart.com/ip/Eggs-12-ct/145051970" });
  const backup = (await call("/export")).body;
  assert.deepEqual(backup.walmart.map((w) => [w.name, w.item_id]), [["eggs", "145051970"], ["milks", "660768274"]]);

  await other("/walmart", "PUT", { name: "milk", link: "10450114" });
  // An item number from a file is checked like any other before it's kept.
  backup.walmart.push({ name: "butter", item_id: "1&items=999", title: "x" });
  r = await other("/import", "POST", { backup });
  assert.equal(r.status, 200);
  assert.match(r.body.summary, /1 Walmart pick\b/);
  assert.deepEqual((await other("/walmart")).body.map((w) => [w.key, w.item_id]), [["egg", "145051970"], ["milk", "10450114"]]);

  // Forgetting one.
  r = await call("/walmart", "DELETE", { name: "Eggs" });
  assert.deepEqual(r.body.products.map((w) => w.key), ["milk"]);
});
