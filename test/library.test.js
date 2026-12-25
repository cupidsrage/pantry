import test from "node:test";
import assert from "node:assert/strict";
import { bookFor, bookTitle, pageText, pageUrl, pageName, sourcesIn, worthReading, wikitextToText, recipeSummary, LIBRARY_BOOKS } from "../lib/library.js";

// What a Wikibooks Cookbook page's source looks like.
const PAGE = `{{Recipe summary
| category = Dessert recipes
| servings = 12
| time = 1 hour
| difficulty = 2
| Image = [[File:Cake.jpg|300px]]
}}
{{recipe}} | [[Cookbook:Cuisine of the United States|United States]] | [[Cookbook:Cake|Cake]]
This is a traditional '''American''' recipe for a [[w:Pound cake|cake]].<ref>A source.</ref>

== Ingredients ==
* 1 cup (240 g) [[Cookbook:Butter|butter]]
* 2 cups [[Cookbook:Sugar|white sugar]]
* 4 [[Cookbook:Egg|eggs]]

== Procedure ==
# [[Cookbook:Preheat|Preheat]] oven to 175 °C (350 °F).
# Cream the butter and sugar together.
[[File:Cake slice.jpg|thumb|A slice, with [[Cookbook:Cream|cream]]]]
<!-- editors: add more -->
[[Category:Recipes using egg]]
[[Category:Recipes using butter]]`;

test("a page's source becomes readable text: headings, list items, link labels", () => {
  const t = wikitextToText(PAGE);
  assert.match(t, /### Ingredients\n- 1 cup \(240 g\) butter\n- 2 cups white sugar\n- 4 eggs/);
  assert.match(t, /### Procedure\n- Preheat oven to 175 °C \(350 °F\)\.\n- Cream the butter and sugar together\./);
  assert.match(t, /This is a traditional American recipe for a cake\./);
  assert.doesNotMatch(t, /\{\{|\}\}|\[\[|File:|Category:|editors|A source|'''/);
});

test("the summary box gives the course, servings and time", () => {
  const s = recipeSummary(PAGE);
  assert.equal(s.category, "Dessert recipes");
  assert.equal(s.servings, "12");
  assert.equal(s.time, "1 hour");
  assert.deepEqual(recipeSummary("no box here"), {});
  const text = pageText("Cookbook:1-2-3-4 Cake", PAGE);
  assert.match(text, /^## 1-2-3-4 Cake\nSource: https:\/\/en\.wikibooks\.org\/wiki\/Cookbook:1-2-3-4_Cake\nServings: 12 · Time: 1 hour\n/);
});

test("pages are sorted by their course first, then categories, then title — never by what they use", () => {
  assert.equal(bookFor(["Category:Recipes using egg"], "Cookbook:1-2-3-4 Cake", "Dessert recipes"), "desserts");
  assert.equal(bookFor(["Category:Recipes for dessert"]), "desserts");
  assert.equal(bookFor(["Category:Main course recipes", "Category:Recipes using bread"], "Cookbook:Meatloaf"), "mains");
  assert.equal(bookFor(["Category:Recipes using bread", "Category:Easy recipes"], "Cookbook:Meatloaf"), "more");
  assert.equal(bookFor(["Category:Nigerian recipes"], "Cookbook:Abak Atama Soup"), "soups");
  assert.equal(bookFor(["Category:Recipes for soup"], "Cookbook:Thing", "Main course recipes"), "mains");
  assert.equal(bookFor(["Category:Salad recipes", "Category:Chicken recipes"]), "salads");
  assert.equal(bookFor(["Category:Thai recipes"], "Cookbook:Green Curry"), "mains");
  assert.equal(bookFor(["Category:Steak recipes"]), "more");           // whole words: "tea" isn't in "steak"
  assert.ok(LIBRARY_BOOKS.every((b) => bookTitle(b.key).startsWith("Wikibooks Cookbook: ")));
});

test("a page is written out with its name and its source link", () => {
  assert.equal(pageName("Cookbook:Pumpkin Pie"), "Pumpkin Pie");
  assert.equal(pageUrl("Cookbook:Mac & Cheese"), "https://en.wikibooks.org/wiki/Cookbook:Mac_%26_Cheese");
  assert.deepEqual(sourcesIn(pageText("Cookbook:A", "x") + "\n\n" + pageText("Cookbook:B C", "y")),
    ["https://en.wikibooks.org/wiki/Cookbook:A", "https://en.wikibooks.org/wiki/Cookbook:B_C"]);
});

test("stubs and redirects are skipped before anything is spent reading them", () => {
  assert.equal(worthReading("Short."), false);
  assert.equal(worthReading("x".repeat(500)), false);
  assert.equal(worthReading("#REDIRECT [[Cookbook:Other]] ingredients " + "x".repeat(300)), false);
  assert.equal(worthReading(PAGE), true);
});
