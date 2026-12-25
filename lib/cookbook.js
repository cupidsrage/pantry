// Turning an ebook cookbook into text the recipe reader can work through.
//
// An EPUB is a zip of XHTML pages plus a manifest (the OPF) that says which
// pages make up the book and in what order (the "spine"). parseEpub() takes the
// unzipped files (name -> bytes, as fflate's unzipSync gives them), follows the
// spine, and turns each page into plain text that keeps what matters for
// reading a recipe: headings, list items and paragraph breaks.
// splitIntoParts() then cuts the book into parts small enough for one request
// each, cutting at headings where it can so a recipe stays in one piece.
//
// Nothing here touches the network or the database, so it is all testable.

const td = new TextDecoder("utf-8");
const text = (bytes) => (bytes ? td.decode(bytes) : "");

export const PART_CHARS = 14000;   // about 3,500 tokens of book per request
export const MAX_PARTS = 250;      // a 3-million-character book; anything bigger is refused

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  frac12: "½", frac14: "¼", frac34: "¾", deg: "°", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  eacute: "é", egrave: "è", ccedil: "ç", ntilde: "ñ", uuml: "ü", ouml: "ö", auml: "ä", times: "×" };
export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

// One XHTML page -> readable text. Headings become "## Heading" lines (the
// split below looks for them), list items "- item", blocks their own lines.
export function htmlToBookText(html) {
  let s = String(html)
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<(script|style|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, inner) =>
    `\n\n## ${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`);
  // A list item starts its own line; a paragraph starts and ends one, so two
  // paragraphs have a blank line between them but list items don't.
  s = s.replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<(p|div|tr|blockquote|dd|dt|figcaption)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|tr|section|blockquote|dd|dt|figcaption|table|ul|ol)>/gi, "\n")
    .replace(/<(td|th)\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s)
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? (m[2] ?? m[3]) : "";
};
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");
// Resolve "../Text/ch1.xhtml" against the OPF's folder, as zip paths.
function resolvePath(base, href) {
  const parts = (dirOf(base) + href.split("#")[0]).split("/");
  const out = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== "." && p !== "") out.push(p);
  }
  return out.join("/");
}
const plainTag = (xml, tag) => {
  const m = xml.match(new RegExp(`<(?:[a-z]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[a-z]+:)?${tag}>`, "i"));
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim() : "";
};

// Many EPUBs scramble their embedded fonts (font "obfuscation"), which is
// harmless. A book is copy-protected when anything other than a font is
// encrypted — then its pages can't be read.
const FONT_OBFUSCATION = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"];
export function isCopyProtected(encryptionXml) {
  if (!encryptionXml) return false;
  for (const m of encryptionXml.matchAll(/<(?:[a-z]+:)?EncryptedData\b[\s\S]*?<\/(?:[a-z]+:)?EncryptedData>/gi)) {
    const block = m[0];
    const method = (block.match(/EncryptionMethod\b[^>]*Algorithm\s*=\s*"([^"]*)"/i) || [])[1] || "";
    const uri = (block.match(/CipherReference\b[^>]*URI\s*=\s*"([^"]*)"/i) || [])[1] || "";
    const isFont = FONT_OBFUSCATION.includes(method) || /\.(otf|ttf|woff2?)$/i.test(uri);
    if (!isFont) return true;
  }
  return false;
}

// files: { "path/in/zip": Uint8Array }. Returns { title, author, docs: [{ chapter, text }] }.
export function parseEpub(files) {
  const names = Object.keys(files);
  const find = (p) => files[p] ?? files[names.find((n) => n.toLowerCase() === p.toLowerCase())];
  const container = text(find("META-INF/container.xml"));
  if (!container) throw new Error("That doesn't look like an EPUB file.");
  const rootTag = container.match(/<rootfile\b[^>]*>/i);
  const opfPath = rootTag ? attr(rootTag[0], "full-path") : "";
  const opf = text(find(opfPath));
  if (!opf) throw new Error("That EPUB's table of contents is missing.");
  if (isCopyProtected(text(find("META-INF/encryption.xml"))))
    throw new Error("That book is copy-protected (DRM), so it can't be read. Use a DRM-free copy.");

  const manifest = {};
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const id = attr(m[0], "id"), href = attr(m[0], "href");
    if (id && href) manifest[id] = { href: decodeURIComponent(href), type: attr(m[0], "media-type") };
  }
  let order = [...opf.matchAll(/<itemref\b[^>]*>/gi)].map((m) => attr(m[0], "idref")).filter((id) => manifest[id]);
  if (!order.length) order = Object.keys(manifest).filter((id) => /html/i.test(manifest[id].type));

  const docs = [];
  for (const id of order) {
    const item = manifest[id];
    if (!/html|xml/i.test(item.type || "html")) continue;
    const html = text(find(resolvePath(opfPath, item.href)));
    if (!html) continue;
    const body = htmlToBookText(html);
    if (body.replace(/\s/g, "").length < 40) continue;   // covers, blank pages, image-only pages
    const head = body.match(/^## (.+)$/m);
    docs.push({ chapter: head ? head[1].slice(0, 120) : "", text: body });
  }
  return { title: plainTag(opf, "title"), author: plainTag(opf, "creator"), docs };
}

// Cut one long text into pieces of at most `max` characters: at a heading if
// there is one in the back half of the window (recipes start at headings), else
// at a blank line, else at a line break, else wherever it has to.
export function splitText(t, max = PART_CHARS) {
  const out = [];
  let rest = t;
  while (rest.length > max) {
    const win = rest.slice(0, max);
    let cut = win.lastIndexOf("\n## ");
    if (cut < max / 2) cut = win.lastIndexOf("\n\n");
    if (cut < max / 2) cut = win.lastIndexOf("\n");
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}

// Whole book -> parts for the reader. Short pages are packed together; long
// ones are split. Each part remembers the chapter it starts in.
export function splitIntoParts(docs, max = PART_CHARS) {
  const parts = [];
  let cur = null;
  for (const d of docs) {
    for (const piece of splitText(d.text, max)) {
      if (cur && cur.text.length + piece.length + 2 <= max) cur.text += "\n\n" + piece;
      else { if (cur) parts.push(cur); cur = { chapter: d.chapter, text: piece }; }
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

// Halve a part that produced more recipes than one reply could hold.
export const halve = (t) => splitText(t, Math.ceil(t.length / 2) + 200);

// The same recipe can be read twice (a recipe on the page where two PDF parts
// overlap, or printed again in a menu chapter). Two recipes are "the same" when
// their titles match, ignoring case, punctuation and a leading "The"/"A".
export const titleKey = (t) => String(t || "").toLowerCase()
  .replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ").replace(/^\s*(the|a|an)\s+/, "").replace(/\s+/g, " ").trim();

// Of two readings of one recipe, keep the fuller one.
export const fuller = (a, b) =>
  ((b.ingredients || []).length + (b.steps || []).length > (a.ingredients || []).length + (a.steps || []).length ? b : a);

// Does a reading look like a usable recipe? Needs a title, some ingredients
// and some method — anything less is a fragment or an index entry.
export const usableRecipe = (r) => !!(r && titleKey(r.title) && (r.ingredients || []).length >= 2 && (r.steps || []).length >= 1);

// Page ranges for reading a PDF a few pages at a time. Each range starts on the
// last page of the one before it, so a recipe that runs over a page break is
// seen whole in one of them (and read twice at most — see titleKey).
export function pdfRanges(pageCount, per = 10) {
  const out = [];
  for (let start = 0; start < pageCount; start += per - 1) {
    const end = Math.min(pageCount, start + per);
    out.push([start, end]);
    if (end === pageCount) break;
  }
  return out;
}
