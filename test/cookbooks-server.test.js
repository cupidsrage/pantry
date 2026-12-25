// Cookbooks end to end against a real server, with a fake Claude that "reads"
// each part: ## headings with "- " lines become recipes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync, strToU8 } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function epub(recipes) {
  const page = (body) => `<html><body>${body}</body></html>`;
  const files = {
    "META-INF/container.xml": strToU8(`<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>`),
    "book.opf": strToU8(`<package><metadata><dc:title>Family Favourites</dc:title><dc:creator>Gran</dc:creator></metadata>
      <manifest>${recipes.map((_, i) => `<item id="p${i}" href="p${i}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest>
      <spine>${recipes.map((_, i) => `<itemref idref="p${i}"/>`).join("")}</spine></package>`),
  };
  recipes.forEach((r, i) => {
    files[`p${i}.xhtml`] = strToU8(page(`<h2>${r.title}</h2><ul>${r.ings.map((x) => `<li>${x}</li>`).join("")}</ul><p>${r.method}</p>`));
  });
  return Buffer.from(zipSync(files));
}

async function pdf(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage().drawText(`Page ${i + 1}`, { x: 50, y: 700, font, size: 14 });
  return Buffer.from(await doc.save());
}

test("cookbooks: add, read in the background, browse, search, save, and only the adder deletes", async (t) => {
  const asked = [];
  let failNext = 0, tooBigOnce = true;
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body).messages[0].content;
      const isPdf = Array.isArray(msg);
      const prompt = isPdf ? msg.at(-1).text : msg;
      asked.push(isPdf ? "pdf" : "text");
      const reply = (obj, stop = "end_turn") => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(obj) }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } }));
      };
      if (failNext > 0) { failNext--; res.writeHead(529, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { type: "overloaded_error", message: "busy" } })); }
      if (isPdf) return reply({ r: [{ t: "Overlap Cake", i: [{ n: "flour" }, { n: "egg" }], s: ["Bake."] }] });
      const text = prompt.split("BOOK TEXT")[1] || "";
      const blocks = text.split("\n## ").slice(1);
      // the first long part is "too big" once, so it gets halved and read again
      if (blocks.length > 3 && tooBigOnce) { tooBigOnce = false; return reply({ r: [] }, "max_tokens"); }
      reply({ r: blocks.map((b) => {
        const [title, ...lines] = b.split("\n");
        return { t: title.trim(), srv: 2, i: lines.filter((l) => l.startsWith("- ")).map((l) => ({ n: l.slice(2), q: 1, u: "cup", b: "g", ub: 100, pl: "bag", pb: 1000 })),
          s: lines.filter((l) => l && !l.startsWith("- ")) };
      }) });
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  t.after(() => fake.close());

  const dir = mkdtempSync(join(tmpdir(), "pantry-books-"));
  const port = 31000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, "t.db"), ANTHROPIC_API_KEY: "sk-test",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.address().port}` },
  });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
    child.stdout.on("data", (c) => { if (String(c).includes("Pantry running")) { clearTimeout(timer); resolve(); } });
    child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  const base = `http://127.0.0.1:${port}/api`;
  const login = async (username) => {
    const r = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "secret1" }) });
    return r.headers.get("set-cookie").split(";")[0];
  };
  const alice = await login("alice"), bob = await login("bob");
  const call = async (cookie, path, method = "GET", body, headers = {}) => {
    const r = await fetch(base + path, { method, headers: { cookie, ...headers }, body });
    return { status: r.status, body: await r.json() };
  };
  const json = (o) => [JSON.stringify(o), { "content-type": "application/json" }];
  const waitReady = async (id) => {
    for (let i = 0; i < 100; i++) {
      const b = (await call(alice, "/cookbooks")).body.find((x) => x.id === id);
      if (b && b.status !== "reading") return b;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("book never finished");
  };

  // Not a book.
  assert.equal((await call(alice, "/cookbooks", "POST", Buffer.from("hello there, not a book at all".repeat(10)), { "x-filename": "x.txt" })).status, 422);

  // An EPUB of 6 recipes, padded so they span more than one part.
  const pad = "Stir, taste, and keep stirring until it looks right. ".repeat(60);
  const recipes = Array.from({ length: 6 }, (_, i) => ({ title: `Dish ${i + 1}`, ings: ["1 cup rice", "2 eggs"], method: `Cook dish ${i + 1}. ${pad}` }));
  failNext = 1; // the first request fails, and is tried again
  const up = await call(alice, "/cookbooks", "POST", epub(recipes), { "x-filename": "family.epub", "content-type": "application/octet-stream" });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.title, "Family Favourites");
  const book = await waitReady(up.body.id);
  assert.equal(book.status, "ready");
  assert.equal(book.author, "Gran");
  assert.equal(book.recipe_count, 6);
  assert.equal(book.added_by_name, "alice");
  assert.ok(asked.length >= 3, "retried and halved");

  // Bob sees it too, recipes in book order, none saved yet.
  const list = (await call(bob, `/cookbooks/${book.id}/recipes`)).body;
  assert.deepEqual(list.map((r) => r.title), recipes.map((r) => r.title));
  assert.ok(list.every((r) => r.saved_id === null));
  assert.deepEqual(list[0].ingredients.map((i) => i.name), ["1 cup rice", "2 eggs"]);

  // Search across every book.
  const found = (await call(bob, "/cookbook-search?q=dish 3")).body;
  assert.equal(found[0].title, "Dish 3");
  assert.equal(found[0].book_title, "Family Favourites");
  assert.ok((await call(bob, "/cookbook-search?q=rice")).body.length === 6);

  // Open one and save it: it lands in Bob's recipes only, once.
  const one = (await call(bob, `/cookbook-recipes/${list[2].id}`)).body;
  assert.equal(one.is_book_view, true);
  assert.ok(one.steps.length >= 1);
  const saved = await call(bob, `/cookbook-recipes/${one.id}/save`, "POST");
  assert.ok(saved.body.id);
  assert.equal((await call(bob, `/cookbook-recipes/${one.id}/save`, "POST")).body.already, true);
  const bobs = (await call(bob, "/recipes")).body;
  assert.equal(bobs.length, 1);
  assert.equal(bobs[0].title, "Dish 3");
  assert.equal((await call(alice, "/recipes")).body.length, 0);
  assert.equal((await call(bob, `/cookbook-recipes/${one.id}`)).body.saved_id, saved.body.id);

  // A PDF of 25 pages: read in overlapping windows; a recipe seen twice is kept once.
  const p = await call(alice, "/cookbooks", "POST", await pdf(25), { "x-filename": "cakes.pdf" });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.parts, 3);
  const pbook = await waitReady(p.body.id);
  assert.equal(pbook.recipe_count, 1);
  assert.equal(pbook.title, "cakes");

  // Only the person who added a book can rename or delete it; saved copies stay.
  assert.equal((await call(bob, `/cookbooks/${book.id}`, "DELETE")).status, 404);
  assert.equal((await call(alice, `/cookbooks/${book.id}`, "PATCH", ...json({ title: "Gran's Book", author: "Gran" }))).status, 200);
  assert.equal((await call(bob, "/cookbooks")).body.find((b) => b.id === book.id).title, "Gran's Book");
  assert.equal((await call(alice, `/cookbooks/${book.id}`, "DELETE")).status, 200);
  assert.equal((await call(bob, `/cookbooks/${book.id}/recipes`)).status, 404);
  assert.equal((await call(bob, "/recipes")).body.length, 1);
});
