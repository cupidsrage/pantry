// What a recipe needs versus what's on the shelf, and searching saved recipes.

import { norm, isTapWater } from "./units.js";
import { expiryLabel } from "./expiry.js";

// How many of a recipe's ingredients the pantry can cover right now.
// Batches of the same ingredient are summed before comparing.
export function recipeCoverage(recipe, pantry) {
  const ings = recipe.ingredients || [];
  let have = 0;
  for (const ing of ings) {
    if (isTapWater(ing.name)) { have++; continue; } // always on hand
    const total = pantry.filter((x) => norm(x.name) === norm(ing.name))
      .reduce((s, x) => s + x.base, 0);
    if (total >= (ing.use_base || 0)) have++;
  }
  return { have, total: ings.length };
}

// Soonest expiry (in days) among pantry items this recipe uses — for the
// "Use soon" sort, so recipes that use up aging stock rank first. Infinity when
// the recipe uses nothing perishable, which sinks it to the bottom.
export function recipeSoonestExpiry(recipe, pantry, now = Date.now()) {
  let best = Infinity;
  for (const ing of (recipe.ingredients || [])) {
    for (const b of pantry.filter((x) => norm(x.name) === norm(ing.name))) {
      const lbl = expiryLabel(b, now);
      if (lbl && lbl.days < best) best = lbl.days;
    }
  }
  return best;
}

// Does a recipe match a search box? Every word typed has to turn up in the title
// or in an ingredient name, so "chicken rice" finds a recipe with both. `via`
// names the ingredients that carried the match, for a "has chicken" hint.
export function recipeMatch(recipe, query) {
  const needle = (query || "").toLowerCase().trim();
  if (!needle) return { hit: true, via: "" };
  const title = (recipe.title || "").toLowerCase();
  const ings = (recipe.ingredients || []).map((i) => (i.name || "").toLowerCase());
  const via = [];
  for (const word of needle.split(/\s+/).filter(Boolean)) {
    if (title.includes(word)) continue;
    const ing = ings.find((n) => n.includes(word));
    if (!ing) return { hit: false, via: "" };
    if (!via.includes(ing)) via.push(ing);
  }
  return { hit: true, via: via.join(", ") };
}

// ---------- duplicates ----------
//
// The same dish gets saved twice more easily than it looks: a double tap on
// Save, the same link fetched again next week, a recipe typed in that was
// already imported months ago. These two keys decide whether a recipe about to
// be added is one that's already in the book. Both sides use them — the server
// to refuse the insert, the page to warn before you even press Save — so the
// warning and the refusal always agree.

// A title reduced to the words that name the dish: case, accents, punctuation
// and a leading article all vary between two saves of the same thing.
export function recipeKey(title) {
  return String(title || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")  // "sauté" -> "saute"
    .replace(/[^a-z0-9]+/g, " ")                       // punctuation is noise
    .trim()
    .replace(/^(?:the|a|an) /, "")
    .replace(/\s+/g, " ");
}

// A source URL reduced to the page it points at. Protocol, "www.", a trailing
// slash, the #jump-to-ingredients anchor and campaign params all differ between
// two visits to one recipe page, so none of them may count as a difference.
export function recipeSourceKey(url) {
  const raw = String(url || "").trim().toLowerCase();
  if (!raw) return "";
  const bare = raw.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/#.*$/, "");
  const [path, query = ""] = bare.split("?");
  const params = query.split("&")
    .filter((p) => p && !/^(?:utm_[a-z]+|fbclid|gclid|mc_[a-z]+|ref|source)=/.test(p))
    .sort();
  return path.replace(/\/+$/, "") + (params.length ? `?${params.join("&")}` : "");
}

// The saved recipe that `candidate` would duplicate, or null.
//
// A shared source URL is the strongest signal — the very same page, saved
// twice — and it wins even when the titles differ, because a site can rename a
// recipe between visits. Failing that, an identical title counts: two different
// dishes really called the same thing exist, which is why nothing here deletes
// anything. It only flags, and the caller offers a way through.
export function findDuplicateRecipe(saved, candidate) {
  const list = saved || [];
  const src = recipeSourceKey(candidate && candidate.source_url);
  if (src) {
    const bySource = list.find((r) => recipeSourceKey(r.source_url) === src);
    if (bySource) return bySource;
  }
  const key = recipeKey(candidate && candidate.title);
  if (!key) return null;
  return list.find((r) => recipeKey(r.title) === key) || null;
}

// Recipes imported before water was kept lost it from their ingredients, but
// the steps still say "stir in 2 cups warm water". Rebuild the water line from
// those steps: amounts found are added up ("1 cup ... then 1 more cup" -> 2),
// in the steps' own unit when they agree and in cups otherwise. Steps that use
// water without an amount ("bring a pot of water to a boil") give a water line
// with no amount. Null when the steps never use plain water.
const FRACTIONS = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125 };
const WATER_UNITS = [
  // [pattern, unit to show, ml per unit]
  [/^(?:cups?|c\.?)$/, "cup", 236.6],
  [/^(?:tablespoons?|tbsps?|tbs\.?|tbsp\.)$/, "tbsp", 14.79],
  [/^(?:teaspoons?|tsps?|tsp\.)$/, "tsp", 4.93],
  [/^(?:quarts?|qts?\.?)$/, "quart", 946.4],
  [/^(?:pints?|pts?\.?)$/, "pint", 473.2],
  [/^(?:gallons?|gal\.?)$/, "gallon", 3785],
  [/^(?:fl\.?\s*oz\.?|fluid\s+ounces?|ounces?|oz\.?)$/, "fl oz", 29.57],
  [/^(?:ml|milliliters?|millilitres?)$/, "ml", 1],
  [/^(?:l|liters?|litres?)$/, "liter", 1000],
];
const ADJ = "(?:(?:cold|cool|warm|hot|boiling|lukewarm|tepid|tap|filtered|ice[- ]?cold|ice|room[- ]temperature|more|additional|extra|of)\\s+)*";
const QTY = "(\\d+\\s+\\d+\\/\\d+|\\d+\\s*[½¼¾⅓⅔⅛]|\\d+\\/\\d+|\\d*\\.?\\d+|[½¼¾⅓⅔⅛])";
const UNIT = "(cups?|c\\.|tablespoons?|tbsps?|tbs\\.?|teaspoons?|tsps?|quarts?|qts?|pints?|pts?|gallons?|gal|fl\\.?\\s*oz\\.?|fluid\\s+ounces?|ounces?|oz|ml|milliliters?|millilitres?|liters?|litres?|l)";
const AMOUNT_RE = new RegExp(`${QTY}\\s*-?\\s*${UNIT}\\.?\\s+${ADJ}water\\b`, "gi");
// "water" on its own, not a bought water and not part of another word. Bought
// waters are blanked out first (no lookbehind: older iPhones can't parse it).
const BOUGHT_WATER_RE = /\b(?:coconut|sparkling|rose|soda|mineral|tonic|seltzer|orange[- ]blossom)[- ]water\b/gi;
const MENTION_RE = /\bwater\b(?![- ]?(?:melon|cress|chestnut|bath))/i;

function parseQty(s) {
  s = s.trim();
  let m;
  if ((m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/))) return +m[1] + m[2] / m[3];
  if ((m = s.match(/^(\d+)\s*([½¼¾⅓⅔⅛])$/))) return +m[1] + FRACTIONS[m[2]];
  if ((m = s.match(/^(\d+)\/(\d+)$/))) return m[1] / m[2];
  if (FRACTIONS[s]) return FRACTIONS[s];
  return Number(s) || 0;
}

export function waterFromSteps(steps) {
  const text = (Array.isArray(steps) ? steps : []).join("\n");
  const found = [];
  for (const m of text.matchAll(AMOUNT_RE)) {
    const unit = WATER_UNITS.find(([re]) => re.test(m[2].toLowerCase().trim()));
    const qty = parseQty(m[1]);
    if (unit && qty > 0) found.push({ qty, unit: unit[1], ml: qty * unit[2] });
  }
  const base = { name: "water", base_unit: "ml", pkg_label: "tap", pkg_base: 1000 };
  if (found.length) {
    const ml = found.reduce((s, f) => s + f.ml, 0);
    const sameUnit = found.every((f) => f.unit === found[0].unit);
    const use_qty = sameUnit
      ? +found.reduce((s, f) => s + f.qty, 0).toFixed(2)
      : Math.round((ml / 236.6) * 4) / 4 || 0.25;
    return { ...base, use_qty, use_unit: sameUnit ? found[0].unit : "cup", use_base: Math.round(ml) };
  }
  if (MENTION_RE.test(text.replace(BOUGHT_WATER_RE, ""))) return { ...base, use_qty: "", use_unit: "", use_base: 0 };
  return null;
}
