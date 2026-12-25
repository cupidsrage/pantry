// The free recipe library against a fake Wikibooks and a fake Claude.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const recipePage = (name, course) => `{{Recipe summary\n| category = ${course}\n| servings = 4\n}}\n{{recipe}} | [[Cookbook:Cuisine|Cuisine]]\n${name} is lovely.\n\n== Ingredients ==\n* 2 cups [[Cookbook:Flour|flour]]\n* 1 egg\n* 1 cup milk\n\n== Procedure ==\n# Mix everything.\n# Cook it for 10 minutes until golden on both sides. Serve warm with bread, and keep any leftovers covered in the fridge.\n[[Category:Recipes using egg]]`;
// Category:Recipes -> a sub-category with two soups and a dessert, plus a stub and a page outside the Cookbook namespace.
const WIKI = {
  "Category:Recipes": [{ ns: 14, title: "Category:Soup recipes" }, { ns: 102, title: "Cookbook:Chocolate Cake" }, { ns: 0, title: "Help:Editing" }],
  "Category:Soup recipes": [{ ns: 102, title: "Cookbook:Leek Soup" }, { ns: 102, title: "Cookbook:Pea Soup" }, { ns: 102, title: "Cookbook:Stub" }, { ns: 14, title: "Category:Recipes" }],
};
const CATS = { "Cookbook:Leek Soup": ["Category:Recipes using bread"], "Cookbook:Pea Soup": ["Category:Soup recipes"], "Cookbook:Chocolate Cake": ["Category:Recipes using egg"], "Cookbook:Stub": [] };
const COURSE = { "Cookbook:Leek Soup": "Soup recipes", "Cookbook:Pea Soup": "Soup recipes", "Cookbook:Chocolate Cake": "Dessert recipes" };

test("library: the owner adds Wikibooks once; books carry licence and every recipe its page", async (t) => {
  const wikiCalls = [];
  const wiki = createServer((req, res) => {
    const q = new URL(req.url, "http://x").searchParams;
    wikiCalls.push(q.get("list") || q.get("prop"));
    let body;
    if (q.get("list") === "categorymembers") body = { query: { categorymembers: WIKI[q.get("cmtitle")] || [] } };
    else {
      const titles = q.get("titles").split("|");
      assert.equal(q.get("prop"), "revisions|categories");
      body = { query: { pages: titles.map((title) => ({ title,
        revisions: [{ slots: { main: { content: title === "Cookbook:Stub" ? "Tiny." : recipePage(title.slice(9), COURSE[title]) } } }],
        categories: (CATS[title] || []).map((c) => ({ title: c })) })) } };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  // fake Claude: one recipe per "## Name" + "Source:" pair, handing the source back
  const claude = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const text = JSON.parse(b).messages[0].content.split("BOOK TEXT")[1] || "";
      const r = [...text.matchAll(/## (.+)\nSource: (\S+)/g)].map(([, t, src]) => ({ t, src, ch: "", i: [{ n: "flour" }, { n: "egg" }, { n: "milk" }], s: ["Mix.", "Cook."] }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ r }) }], stop_reason: "end_turn", usage: {} }));
    });
  });
  await Promise.all([wiki, claude].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  t.after(() => { wiki.close(); claude.close(); });

  const dir = mkdtempSync(join(tmpdir(), "pantry-lib-"));
  const port = 31000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["server.js"], { cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, "t.db"), ANTHROPIC_API_KEY: "sk-test", WIKI_GAP_MS: "0", LIBRARY_GUTENBERG: "off",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.address().port}`, WIKIBOOKS_API: `http://127.0.0.1:${wiki.address().port}/w/api.php` } });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
    child.stdout.on("data", (c) => { if (String(c).includes("Pantry running")) { clearTimeout(timer); resolve(); } });
    child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  const base = `http://127.0.0.1:${port}/api`;
  const login = async (username) => (await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "secret1" }) })).headers.get("set-cookie").split(";")[0];
  const owner = await login("owner"), guest = await login("guest");
  const call = async (cookie, path, method = "GET", body) => {
    const r = await fetch(base + path, { method, headers: { cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };

  // Everyone can see who the server's owner is; only the owner is told it's them.
  assert.deepEqual([(await call(owner, "/me")).body.is_owner, (await call(owner, "/me")).body.owner], [true, "owner"]);
  assert.deepEqual([(await call(guest, "/me")).body.is_owner, (await call(guest, "/me")).body.owner], [false, "owner"]);
  assert.equal((await call(guest, "/library")).body.can_import, false);
  assert.equal((await call(guest, "/library/import", "POST")).status, 403);
  assert.equal((await call(owner, "/library")).body.can_import, true);
  assert.equal((await call(owner, "/library/import", "POST")).status, 200);

  let books = [];
  for (let i = 0; i < 100; i++) {
    books = (await call(guest, "/cookbooks")).body;
    const lib = (await call(owner, "/library")).body;
    if (!lib.running && books.length && books.every((b) => b.status !== "reading")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(books.map((b) => b.title).sort(), ["Wikibooks Cookbook: Desserts & Baking", "Wikibooks Cookbook: Soups & Stews"]);
  assert.ok(books.every((b) => b.is_library && /CC BY-SA/.test(b.license) && b.author === "Wikibooks contributors"));
  const soups = books.find((b) => /Soups/.test(b.title));
  assert.equal(soups.recipe_count, 2, "the stub was skipped");
  const list = (await call(guest, `/cookbooks/${soups.id}/recipes`)).body;
  assert.deepEqual(list.map((r) => r.title), ["Leek Soup", "Pea Soup"]);
  const leek = (await call(guest, `/cookbook-recipes/${list[0].id}`)).body;
  assert.equal(leek.source_url, "https://en.wikibooks.org/wiki/Cookbook:Leek_Soup");
  assert.match(leek.book_license, /CC BY-SA/);
  // a saved copy keeps the link to its page
  const saved = (await call(guest, `/cookbook-recipes/${leek.id}/save`, "POST")).body;
  assert.equal((await call(guest, `/recipes/${saved.id}`)).body.source_url, leek.source_url);

  // Running it again adds nothing and doesn't even ask Wikibooks.
  const before = wikiCalls.length;
  await call(owner, "/library/import", "POST");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await call(guest, "/cookbooks")).body.length, 2);
  assert.equal(wikiCalls.length, before);
  // A book can't be fetched from the server's own network.
  assert.equal((await call(guest, "/cookbooks/from-url", "POST", { url: "http://127.0.0.1:9/book.epub" })).status, 422);
  assert.equal((await call(guest, "/cookbooks/from-url", "POST", { url: "file:///etc/passwd" })).status, 422);
});
