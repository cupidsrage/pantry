// The free recipe library: openly licensed recipes, added to the Cookbooks tab
// as books so they're browsed, searched and saved like any other cookbook.
//
// - Wikibooks Cookbook (CC BY-SA): every page in its recipe categories,
//   sorted into books by course, each recipe linking back to its page as the
//   licence asks.
// - A few public-domain classics from Project Gutenberg, read as EPUBs.
//
// The fetching lives in server.js; this file is the part that can be tested
// without the network: which book a page belongs in, how a page is written out
// for the recipe reader, and where each recipe came from.

export const WIKIBOOKS_API = "https://en.wikibooks.org/w/api.php";
export const WIKIBOOKS_LICENSE = "Recipes from the Wikibooks Cookbook, shared under CC BY-SA 4.0. Each recipe links to its page and contributors.";
export const GUTENBERG_LICENSE = "A public-domain book from Project Gutenberg.";
export const USER_AGENT = "PantryAndList/1.0 (self-hosted recipe app; free recipe library import)";

// Books, in the order the library lists them. A page goes in the first book
// whose words match one of its categories (or, failing that, its title).
export const LIBRARY_BOOKS = [
  { key: "breakfast", title: "Breakfast & Brunch", words: ["breakfast", "brunch", "pancake", "waffle", "omelet", "porridge"] },
  { key: "soups", title: "Soups & Stews", words: ["soup", "stew", "chowder", "chili", "broth", "bisque", "gumbo"] },
  { key: "salads", title: "Salads", words: ["salad"] },
  { key: "breads", title: "Breads & Doughs", words: ["bread", "yeast", "dough", "flatbread", "biscuit", "muffin", "scone", "pizza"] },
  { key: "desserts", title: "Desserts & Baking", words: ["dessert", "cake", "cookie", "pie", "pastry", "pastries", "pudding", "candy", "confection", "sweet", "chocolate", "frozen dessert", "ice cream", "tart"] },
  { key: "drinks", title: "Drinks", words: ["beverage", "drink", "cocktail", "smoothie", "punch", "tea", "coffee", "wine", "beer", "liqueur"] },
  { key: "sauces", title: "Sauces, Dips & Preserves", words: ["sauce", "condiment", "dressing", "dip", "spread", "jam", "jelly", "preserve", "pickle", "relish", "chutney", "salsa", "marinade", "spice mix", "seasoning"] },
  { key: "starters", title: "Starters & Snacks", words: ["appetizer", "starter", "snack", "finger food", "hors d", "tapas", "mezze"] },
  { key: "vegetables", title: "Vegetables & Sides", words: ["side dish", "vegetable", "potato", "rice", "grain", "bean", "legume", "lentil"] },
  { key: "pasta", title: "Pasta & Noodles", words: ["pasta", "noodle", "dumpling"] },
  { key: "seafood", title: "Fish & Seafood", words: ["fish", "seafood", "shellfish", "shrimp", "salmon", "tuna", "crab"] },
  { key: "mains", title: "Main Dishes", words: ["main", "meat", "beef", "pork", "lamb", "poultry", "chicken", "turkey", "casserole", "curry", "entree", "vegetarian", "vegan", "egg"] },
  { key: "more", title: "More Recipes", words: [] },
];
export const bookTitle = (key) => `Wikibooks Cookbook: ${LIBRARY_BOOKS.find((b) => b.key === key).title}`;

const has = (text, word) => new RegExp(`(^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(s|es)?($|[^a-z])`, "i").test(text);
// Category names describe a page better than its title ("Cookbook:Grandma's
// Special" is in "Recipes for dessert"), so they're tried first. Only course
// and dish categories count: a page is also in "Recipes using bread" or
// "Recipes using egg", which say what's in it, not what it is — a meatloaf
// with breadcrumbs is not a bread.
export function bookFor(categories, title = "", course = "") {
  const cats = (categories || []).map((c) => String(c).replace(/^Category:/i, "").toLowerCase())
    .filter((c) => !/^recipes using\b/.test(c) && !/^(easy|difficult|inexpensive|expensive|boiled|baked|fried|grilled) recipes$/.test(c));
  // the page's own course (its summary box) first, then its categories, then its name
  for (const source of [String(course).toLowerCase(), cats.join(" | "), String(title).toLowerCase()]) {
    if (!source) continue;
    for (const b of LIBRARY_BOOKS) if (b.words.some((w) => has(source, w))) return b.key;
  }
  return "more";
}

export const pageName = (title) => String(title).replace(/^Cookbook:/, "").trim();
export const pageUrl = (title) => `https://en.wikibooks.org/wiki/${encodeURIComponent(String(title).replace(/ /g, "_")).replace(/%2F/g, "/").replace(/%3A/g, ":")}`;

// Remove every {{template}} (they nest), keeping what a keep() callback
// returns for each one.
function stripTemplates(t, keep = () => "") {
  let out = "", depth = 0, start = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "{" && t[i + 1] === "{") { if (depth === 0) start = i; depth++; i++; }
    else if (t[i] === "}" && t[i + 1] === "}" && depth > 0) {
      depth--; i++;
      if (depth === 0) out += keep(t.slice(start + 2, i - 1));
    } else if (depth === 0) out += t[i];
  }
  return out;
}
// Remove [[File:…]] / [[Image:…]] / [[Category:…]] links, which nest links inside.
function stripFileLinks(t) {
  let out = "", i = 0;
  while (i < t.length) {
    const m = t.slice(i).match(/^\[\[\s*(File|Image|Category|Media)\s*:/i);
    if (!m) { out += t[i++]; continue; }
    let depth = 0, j = i;
    for (; j < t.length; j++) {
      if (t[j] === "[" && t[j + 1] === "[") { depth++; j++; }
      else if (t[j] === "]" && t[j + 1] === "]") { depth--; j++; if (depth === 0) break; }
    }
    i = j + 1;
  }
  return out;
}
// The recipe summary box at the top of a page: its course category, servings
// and time, as a plain line the reader can use.
export function recipeSummary(wikitext) {
  let found = null;
  stripTemplates(String(wikitext || ""), (inner) => {
    const [name, ...params] = inner.split("|");
    if (found || !/^\s*recipe\s*summary\s*$/i.test(name.replace(/_/g, " "))) return "";
    found = {};
    for (const p of params) {
      const eq = p.indexOf("=");
      if (eq > 0) found[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, "$1").trim();
    }
    return "";
  });
  return found || {};
}
// A page's wikitext, as plain text: headings, "- " list items, link labels.
export function wikitextToText(wikitext) {
  let t = String(wikitext || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*\/>/gi, "").replace(/<ref[\s\S]*?<\/ref>/gi, "")
    .replace(/<gallery[\s\S]*?<\/gallery>/gi, "");
  t = stripFileLinks(stripTemplates(t));
  t = t.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, "$1")          // [[Cookbook:Butter|butter]] -> butter
    .replace(/\[https?:\/\/\S+\s+([^\]]*)\]/g, "$1")                // [http://x label] -> label
    .replace(/'{2,}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/^[*#:;]+\s*/gm, "- ")                                   // * item / # step -> - item
    .replace(/^={2,}\s*(.*?)\s*={2,}\s*$/gm, (m, h) => `### ${h}`)  // == Ingredients == -> ### Ingredients
    .replace(/^\s*\|.*$/gm, "")                                       // what's left of a navigation box: "| Cuisine | Cake"
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

// A recipe page, as plain text the reader can work from. It starts with the
// recipe's name and its source line, which the reader hands back with the
// recipe so the recipe can link to its page.
export function pageText(title, wikitext) {
  const sum = recipeSummary(wikitext);
  const facts = [sum.servings && `Servings: ${sum.servings}`, sum.time && `Time: ${sum.time}`].filter(Boolean).join(" · ");
  return `## ${pageName(title)}\nSource: ${pageUrl(title)}\n${facts ? facts + "\n" : ""}${wikitextToText(wikitext)}`;
}

// Which source lines a part of text carries — the only links its recipes may claim.
export const sourcesIn = (text) => [...String(text).matchAll(/^Source: (https:\/\/\S+)$/gm)].map((m) => m[1]);

// A page worth reading: it mentions ingredients and has some substance. Stubs,
// redirects and "how to boil water" pages without a list are skipped before any
// money is spent reading them.
export const worthReading = (wikitext) => {
  const t = String(wikitext || "");
  return t.length >= 200 && /ingredient/i.test(t) && !/^#REDIRECT/i.test(t.trim());
};

// Public-domain cookbooks from Project Gutenberg, by ebook number.
export const GUTENBERG_BOOKS = [
  { id: 65061, title: "The Boston Cooking-School Cook Book", author: "Fannie Merritt Farmer" },
  { id: 12519, title: "The Virginia Housewife", author: "Mary Randolph" },
];
export const gutenbergEpubUrl = (id) => `https://www.gutenberg.org/cache/epub/${id}/pg${id}.epub`;
