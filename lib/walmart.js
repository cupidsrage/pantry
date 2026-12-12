// From the grocery list to a Walmart cart in one tap.
//
// Walmart has a link that puts products straight into a cart:
//
//   https://www.walmart.com/sc/cart/addToCart?items=945193065,660768274_2
//
// — item numbers, comma-separated, with _N for more than one. Opened in a
// browser (or the Walmart app) that's signed in, it fills that person's own
// cart. Nothing is ordered and no Walmart password or API key comes near this
// app: it is only a link.
//
// The link needs Walmart's item numbers, though, and a list says "milk". So
// the app remembers, per item name, "the one we buy" — taken from the product's
// own page address, which carries the number:
//
//   https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114
//
// You pick each product once; from then on that item goes in the cart on its
// own. This file reads those addresses and builds the cart links. It is pure,
// so the page (to check a paste before sending it) and the server (to refuse a
// bad one) run the same rules.

import { norm } from "./units.js";

// What a remembered product is filed under. The same crude singular the rest
// of the app matches names with, so "tomatoes" next week finds "tomato".
export const productKey = (name) => norm(name);

const ID = /^\d{5,15}$/;
// Walmart's own link shorteners. The server follows these to the product
// they point at, and never asks any other host.
const SHORT_HOSTS = new Set(["walmrt.us", "w-mt.co"]);
const isWalmartHost = (h) => h === "walmart.com" || h.endsWith(".walmart.com");

const NOT_A_PRODUCT =
  "There's no Walmart product link in that. Open the exact product on Walmart, use Share → Copy, and paste what it gives you.";
const ONLY_WORDS =
  "Only the words came through, not the link. On the product's page tap Share → Copy again and use the Paste button here; or open the product in your browser and copy its address.";
const SEARCH_PAGE =
  "That's a search page, not a product. Tap the one you buy first, then copy its link.";

// "Great-Value-Whole-Milk-Gallon" -> "Great Value Whole Milk Gallon"
function titleFromSlug(slug) {
  if (!slug) return "";
  let s = slug;
  try { s = decodeURIComponent(slug); } catch {}
  return s.replace(/[-_+]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function fromUrl(u, depth = 0) {
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (SHORT_HOSTS.has(host)) return { short: u.href };
  if (!isWalmartHost(host)) return null;
  // /ip/<name>/<number> or /ip/<number>
  // Not anchored at the end: pasted into a one-line box, the words after a
  // link can arrive glued onto it ("…/10450114Sent from my iPhone").
  const m = u.pathname.match(/\/ip\/(?:([^/]+)\/)?(\d{5,15})(?!\d)/);
  if (m) return { id: m[2], title: titleFromSlug(m[1]) };
  // An affiliate or tracking link carries the real address as a parameter.
  if (depth < 2) {
    for (const v of u.searchParams.values()) {
      if (!/^https?:\/\//i.test(v)) continue;
      try { const inner = fromUrl(new URL(v), depth + 1); if (inner) return inner; } catch {}
    }
  }
  if (/^\/search/.test(u.pathname)) return { error: SEARCH_PAGE };
  return { error: NOT_A_PRODUCT };
}

// Read whatever was pasted: a product address, a bare item number, or the
// whole of what a phone's Share → Copy hands over — a line of "Check out what
// I found at Walmart!" with the link somewhere in it. The words are ignored;
// only the link is kept.
//
// Returns { id, title } for a product, { short: url } for one of Walmart's
// short links (the server has to follow those to see where they go), or
// { error } with something worth showing.
export function readWalmartLink(text) {
  // Room for the HTML form of a copied link, which arrives wrapped in markup.
  const raw = String(text == null ? "" : text).trim().slice(0, 20000);
  if (!raw) return { error: "Paste the product's Walmart link first." };
  if (ID.test(raw)) return { id: raw, title: "" };

  const candidates = raw.match(/https?:\/\/[^\s<>"']+/gi) || [];
  // A link written without the https:// — on its own or in among the words.
  for (const m of raw.match(/(?:^|[^\w./:-])((?:[\w-]+\.)+[a-z]{2,}\/[^\s<>"']+)/gi) || [])
    candidates.push("https://" + m.replace(/^[^\w]+/, ""));
  let firstError = null, elsewhere = "";
  for (const c of candidates) {
    let u;
    try { u = new URL(c.replace(/[),.;!]+$/, "")); } catch { continue; }
    const r = fromUrl(u);
    if (!r) { elsewhere = elsewhere || u.hostname.replace(/^www\./, ""); continue; }
    if (r.error) { firstError = firstError || r; continue; }
    return r;
  }
  if (firstError) return firstError;
  // Naming the site is what makes this fixable: it says which link was read.
  if (elsewhere) return { error: `The link in that goes to ${elsewhere}, not to a Walmart product. Copy it from the product's own page on Walmart.` };
  return { error: candidates.length ? NOT_A_PRODUCT : ONLY_WORDS };
}

// Follow a short link (walmrt.us/abc) to the product it points at. Only the
// short-link host is ever contacted, and its answer is read, not followed — so
// this can't be talked into fetching anything else. `fetchImpl` is passed in
// so the tests don't need the network.
export async function resolveShortLink(url, fetchImpl, { hops = 3, timeoutMs = 6000 } = {}) {
  let next = url;
  for (let i = 0; i < hops; i++) {
    let u;
    try { u = new URL(next); } catch { break; }
    if (u.protocol !== "https:" || !SHORT_HOSTS.has(u.hostname.toLowerCase())) break;
    let res;
    try {
      res = await fetchImpl(u.href, {
        method: "GET", redirect: "manual",
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    } catch { break; }
    const loc = res && res.status >= 300 && res.status < 400 && res.headers ? res.headers.get("location") : "";
    if (!loc) break;
    let target;
    try { target = new URL(loc, u.href).href; } catch { break; }
    const r = readWalmartLink(target);
    if (r.id) return r;
    if (!r.short) break;
    next = r.short;
  }
  return { error: "Couldn't follow that short link. Open it, then copy the full walmart.com address from the product page instead." };
}

const qtyOf = (packages) => Math.min(99, Math.max(1, Math.round(Number(packages) || 1)));

// The address that adds these to a cart. `items` are { id, qty }.
export function cartUrl(items) {
  const parts = (items || [])
    .filter((it) => it && ID.test(String(it.id)))
    .map((it) => (qtyOf(it.qty) > 1 ? `${it.id}_${qtyOf(it.qty)}` : String(it.id)));
  return parts.length ? `https://www.walmart.com/sc/cart/addToCart?items=${parts.join(",")}` : "";
}

// One product Walmart no longer sells is reported to fail the whole link it
// is in, so a long list is split: a bad product then costs one part, not the
// trip. This is a precaution, not a limit Walmart documents.
export const CART_LINK_SIZE = 20;

// What the list can send to the cart right now.
//
// `list` is the grocery list rows; `products` the remembered picks
// ({ key, item_id, title }). Ticked rows are already dealt with and left out.
// Returns
//   ready   — [{ id, title, qty, rows }]  one per Walmart product; two list
//             lines that point at the same product become one, added up
//   missing — list rows with no product picked yet
//   links   — [{ url, count }]  ready, in parts of CART_LINK_SIZE
export function planCart(list, products, size = CART_LINK_SIZE) {
  const picked = new Map();
  for (const p of products || []) if (p && p.key && ID.test(String(p.item_id))) picked.set(p.key, p);

  const byId = new Map();
  const missing = [];
  for (const row of list || []) {
    if (!row || row.checked) continue;
    const p = picked.get(productKey(row.name));
    if (!p) { missing.push(row); continue; }
    const id = String(p.item_id);
    if (!byId.has(id)) byId.set(id, { id, title: p.title || "", qty: 0, rows: [] });
    const r = byId.get(id);
    r.qty = Math.min(99, r.qty + qtyOf(row.packages));
    r.rows.push(row);
  }
  const ready = [...byId.values()];
  const links = [];
  const n = Math.max(1, Math.floor(size) || CART_LINK_SIZE);
  for (let i = 0; i < ready.length; i += n) {
    const part = ready.slice(i, i + n);
    links.push({ url: cartUrl(part), count: part.length });
  }
  return { ready, missing, links };
}

// The product a list row is linked to, or null.
export function productFor(name, products) {
  const key = productKey(name);
  return (products || []).find((p) => p && p.key === key) || null;
}

export const productUrl = (id) => `https://www.walmart.com/ip/${encodeURIComponent(String(id))}`;
