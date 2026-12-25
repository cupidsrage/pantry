import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, unzipSync, strToU8 } from "fflate";
import { parseEpub, htmlToBookText, splitText, splitIntoParts, halve, titleKey, fuller, usableRecipe,
  pdfRanges, isCopyProtected, decodeEntities, PART_CHARS } from "../lib/cookbook.js";

// A tiny but realistic EPUB: OPF in a subfolder, spine order differing from
// manifest order, an encoded file name, a cover page with no text.
export function makeEpub({ encryption } = {}) {
  const page = (title, body) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><style>p{}</style></head><body>${title ? `<h1>${title}</h1>` : ""}${body}</body></html>`;
  const files = {
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8(`<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
    "OEBPS/content.opf": strToU8(`<package><metadata><dc:title>Sunday Suppers &amp; More</dc:title><dc:creator>Ada Cook</dc:creator></metadata>
      <manifest>
        <item id="soup" href="Text/soup%20page.xhtml" media-type="application/xhtml+xml"/>
        <item id="cover" href="Text/cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="intro" href="Text/intro.xhtml" media-type="application/xhtml+xml"/>
        <item id="css" href="Styles/s.css" media-type="text/css"/>
      </manifest>
      <spine><itemref idref="cover"/><itemref idref="intro"/><itemref idref="soup"/></spine></package>`),
    "OEBPS/Text/cover.xhtml": strToU8(page("", `<img src="c.jpg"/>`)),
    "OEBPS/Text/intro.xhtml": strToU8(page("Introduction", "<p>We cook every Sunday, and these are the dishes we come back to most often.</p>")),
    "OEBPS/Text/soup page.xhtml": strToU8(page("Tomato Soup", `<h2>Ingredients</h2><ul><li>2&#160;tbsp butter</li><li>1&frac12; lb tomatoes</li></ul><p>Melt the butter.<br/>Add tomatoes &amp; simmer 20 min.</p>`)),
    "OEBPS/Styles/s.css": strToU8("p{}"),
  };
  if (encryption) files["META-INF/encryption.xml"] = strToU8(encryption);
  return unzipSync(zipSync(files));
}

test("an EPUB is read in spine order, with title and author, skipping empty pages", () => {
  const book = parseEpub(makeEpub());
  assert.equal(book.title, "Sunday Suppers & More");
  assert.equal(book.author, "Ada Cook");
  assert.deepEqual(book.docs.map((d) => d.chapter), ["Introduction", "Tomato Soup"]);
  const soup = book.docs[1].text;
  assert.match(soup, /^## Tomato Soup/);
  assert.match(soup, /## Ingredients\n- 2 tbsp butter\n- 1½ lb tomatoes/);
  assert.match(soup, /Melt the butter\.\nAdd tomatoes & simmer 20 min\./);
});

test("not an EPUB, or a copy-protected one, is refused with a plain reason", () => {
  assert.throws(() => parseEpub({}), /doesn't look like an EPUB/);
  const drm = `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><CipherData><CipherReference URI="OEBPS/Text/soup.xhtml"/></CipherData></EncryptedData></encryption>`;
  assert.throws(() => parseEpub(makeEpub({ encryption: drm })), /copy-protected/);
  // scrambled fonts alone are fine
  const fonts = `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OEBPS/Fonts/a.otf"/></CipherData></EncryptedData></encryption>`;
  assert.equal(isCopyProtected(fonts), false);
  assert.equal(parseEpub(makeEpub({ encryption: fonts })).docs.length, 2);
});

test("HTML becomes readable text: headings, lists, entities", () => {
  assert.equal(htmlToBookText("<h3>Pie <em>crust</em></h3><p>Use &#xBD; cup.</p>"), "## Pie crust\nUse ½ cup.");
  assert.equal(decodeEntities("&amp;&lt;&unknown;&#9731;"), "&<&unknown;☃");
  assert.doesNotMatch(htmlToBookText("<head><title>x</title></head><script>bad()</script><p>ok</p>"), /bad|x/);
});

test("long text is cut at headings where it can, and never over the limit", () => {
  const recipe = (n) => `## Recipe ${n}\n- 1 cup thing\n` + "Stir well and keep going. ".repeat(40);
  const t = Array.from({ length: 30 }, (_, i) => recipe(i)).join("\n\n");
  const pieces = splitText(t, 3000);
  assert.ok(pieces.length > 5);
  for (const p of pieces) { assert.ok(p.length <= 3000); assert.match(p, /^## Recipe \d+/); }
  // a wall of text with no breaks still splits
  assert.ok(splitText("x".repeat(10000), 3000).every((p) => p.length <= 3000));
  assert.equal(halve(t).length, 2);
});

test("short pages are packed together, each part remembering its chapter", () => {
  const docs = [{ chapter: "A", text: "a".repeat(100) }, { chapter: "B", text: "b".repeat(100) },
    { chapter: "C", text: "## C\n" + "c ".repeat(PART_CHARS) }];
  const parts = splitIntoParts(docs);
  assert.equal(parts[0].chapter, "A");
  assert.match(parts[0].text, /a+\n\nb+/);
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.text.length <= PART_CHARS));
});

test("the same recipe read twice is recognised, and the fuller reading kept", () => {
  assert.equal(titleKey("The Best Mac & Cheese!"), titleKey("best mac and cheese"));
  assert.notEqual(titleKey("Apple Pie"), titleKey("Apple Crumble"));
  const a = { title: "x", ingredients: [1, 2], steps: [1] }, b = { title: "x", ingredients: [1, 2, 3], steps: [1, 2] };
  assert.equal(fuller(a, b), b);
  assert.equal(fuller(b, a), b);
  assert.equal(usableRecipe(b), true);
  assert.equal(usableRecipe({ title: "Index", ingredients: [], steps: [] }), false);
});

test("PDF pages are read in overlapping windows that cover every page", () => {
  assert.deepEqual(pdfRanges(5, 10), [[0, 5]]);
  const r = pdfRanges(30, 10);
  assert.deepEqual(r[0], [0, 10]);
  assert.equal(r[1][0], 9);                       // starts on the last page of the one before
  assert.equal(r.at(-1)[1], 30);
  for (let i = 1; i < r.length; i++) assert.equal(r[i][0], r[i - 1][1] - 1);
});
