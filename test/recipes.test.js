import test from "node:test";
import assert from "node:assert/strict";
import { recipeCoverage, recipeSoonestExpiry, recipeMatch, recipeKey, recipeSourceKey, findDuplicateRecipe } from "../lib/recipes.js";

const DAY = 86400000;
const NOW = new Date(2026, 7, 3, 12, 0, 0).getTime();

const parm = {
  title: "Chicken Parm",
  ingredients: [
    { name: "chicken breast", use_base: 500 },
    { name: "tomatoes", use_base: 400 },
    { name: "mozzarella", use_base: 200 },
  ],
};
const stock = (name, base, over = {}) =>
  ({ id: 1, name, base, base_unit: "g", added: NOW, storage: "fridge", shelf_life: null, ...over });

test("coverage counts ingredients the pantry can actually cover", () => {
  const pantry = [stock("chicken breast", 600), stock("tomato", 100)];
  assert.deepEqual(recipeCoverage(parm, pantry), { have: 1, total: 3 });
});

test("coverage sums multiple batches of the same ingredient", () => {
  // 300 + 250 clears the 500 the recipe wants; neither batch would alone.
  const pantry = [stock("chicken breast", 300), { ...stock("chicken breast", 250), id: 2 }];
  assert.equal(recipeCoverage(parm, pantry).have, 1);
});

test("coverage matches a plural ingredient to singular stock", () => {
  // The recipe says "tomatoes", the pantry says "tomato".
  const pantry = [stock("tomato", 500)];
  assert.equal(recipeCoverage(parm, pantry).have, 1);
});

test("an empty pantry covers nothing, and an empty recipe is not 'can make'", () => {
  assert.deepEqual(recipeCoverage(parm, []), { have: 0, total: 3 });
  assert.deepEqual(recipeCoverage({ ingredients: [] }, [stock("egg", 12)]), { have: 0, total: 0 });
});

test("a fully covered recipe reports have === total", () => {
  const pantry = [stock("chicken breast", 500), stock("tomatoes", 400), stock("mozzarella", 999)];
  const cov = recipeCoverage(parm, pantry);
  assert.equal(cov.have, cov.total);
});

test("soonest expiry finds the most urgent ingredient the recipe uses", () => {
  const sl = { where: "fridge", fridge: 10 };
  const pantry = [
    stock("chicken breast", 500, { shelf_life: sl, added: NOW - 8 * DAY }), // 2 days left
    stock("tomatoes", 400, { shelf_life: sl, added: NOW }),                 // 10 days left
  ];
  assert.equal(recipeSoonestExpiry(parm, pantry, NOW), 2);
});

test("soonest expiry ignores stock the recipe doesn't call for", () => {
  const pantry = [
    stock("chicken breast", 500, { shelf_life: { where: "fridge", fridge: 10 }, added: NOW }),
    stock("yogurt", 500, { shelf_life: { where: "fridge", fridge: 1 }, added: NOW }),
  ];
  assert.equal(recipeSoonestExpiry(parm, pantry, NOW), 10, "yogurt isn't in this recipe");
});

test("a recipe using nothing perishable sinks to the bottom", () => {
  assert.equal(recipeSoonestExpiry(parm, [stock("chicken breast", 500)], NOW), Infinity);
  assert.equal(recipeSoonestExpiry(parm, [], NOW), Infinity);
});

test("an empty search matches everything", () => {
  assert.deepEqual(recipeMatch(parm, ""), { hit: true, via: "" });
  assert.deepEqual(recipeMatch(parm, "   "), { hit: true, via: "" });
});

test("search matches on the title", () => {
  assert.equal(recipeMatch(parm, "chicken").hit, true);
  assert.equal(recipeMatch(parm, "PARM").hit, true);
  assert.equal(recipeMatch(parm, "lasagne").hit, false);
});

test("search matches on ingredients and says which one carried it", () => {
  const m = recipeMatch(parm, "mozzarella");
  assert.equal(m.hit, true);
  assert.equal(m.via, "mozzarella");
});

test("every word typed has to match something", () => {
  // "chicken" hits the title, "mozzarella" an ingredient — both needed.
  assert.equal(recipeMatch(parm, "chicken mozzarella").hit, true);
  assert.equal(recipeMatch(parm, "chicken anchovy").hit, false);
});

test("a word found in the title contributes no 'has' hint", () => {
  assert.equal(recipeMatch(parm, "chicken").via, "", "title match, not an ingredient find");
});

// ---------- duplicates ----------

const book = [
  { id: 1, title: "Chicken Parm", source_url: "https://www.allrecipes.com/recipe/8805/chicken-parm/" },
  { id: 2, title: "Weeknight Dal", source_url: "" },
];

test("the same title saved again is a duplicate, however it's typed", () => {
  for (const title of ["Chicken Parm", "chicken parm", "  CHICKEN   PARM  ", "Chicken Parm!", "The Chicken Parm"]) {
    const hit = findDuplicateRecipe(book, { title, source_url: "" });
    assert.equal(hit && hit.id, 1, `"${title}" should have found the saved one`);
  }
});

test("the title key keeps the words that name the dish", () => {
  assert.equal(recipeKey("  The Best-Ever Chicken Parm!  "), "best ever chicken parm");
  assert.equal(recipeKey(""), "");
  assert.equal(recipeKey(undefined), "");
});

test("accents don't hide a duplicate", () => {
  const saved = [{ id: 7, title: "Sauté Potatoes" }];
  assert.equal(findDuplicateRecipe(saved, { title: "Saute Potatoes" }).id, 7);
});

test("a genuinely new recipe is not a duplicate", () => {
  assert.equal(findDuplicateRecipe(book, { title: "Chicken Parm Sandwich" }), null);
  assert.equal(findDuplicateRecipe([], { title: "Chicken Parm" }), null);
});

test("an untitled recipe with no source matches nothing", () => {
  // Otherwise every blank-titled save would collide with the last blank one.
  assert.equal(findDuplicateRecipe([{ id: 3, title: "" }], { title: "" }), null);
  assert.equal(findDuplicateRecipe(book, {}), null);
});

test("the same page saved twice is a duplicate even when the title changed", () => {
  // Sites rename recipes; the URL still points at the one dish.
  const hit = findDuplicateRecipe(book, {
    title: "Best Ever Chicken Parmesan",
    source_url: "http://allrecipes.com/recipe/8805/chicken-parm",
  });
  assert.equal(hit && hit.id, 1);
});

test("a link's tracking noise is not a difference", () => {
  const hit = findDuplicateRecipe(book, {
    title: "Something Else",
    source_url: "https://allrecipes.com/recipe/8805/chicken-parm/?utm_source=pinterest&fbclid=abc#ingredients",
  });
  assert.equal(hit && hit.id, 1);
});

test("a different page with the same host is not a duplicate", () => {
  assert.equal(findDuplicateRecipe(book, {
    title: "Something Else",
    source_url: "https://www.allrecipes.com/recipe/9999/lasagne/",
  }), null);
});

test("a blank source_url never matches the recipes that have none", () => {
  // Dal has no URL; a new recipe with no URL must fall through to the title.
  const hit = findDuplicateRecipe(book, { title: "Weeknight Dal", source_url: "" });
  assert.equal(hit && hit.id, 2);
  assert.equal(findDuplicateRecipe(book, { title: "Brand New Thing", source_url: "" }), null);
});

test("source keys ignore protocol, www, and a trailing slash", () => {
  const a = recipeSourceKey("https://www.example.com/r/1/");
  assert.equal(a, recipeSourceKey("http://example.com/r/1"));
  assert.equal(recipeSourceKey(""), "");
  assert.equal(recipeSourceKey(null), "");
});

test("source keys keep query params that pick the page", () => {
  assert.notEqual(recipeSourceKey("example.com/r?id=1"), recipeSourceKey("example.com/r?id=2"));
  // order of params is not a difference
  assert.equal(recipeSourceKey("example.com/r?b=2&a=1"), recipeSourceKey("example.com/r?a=1&b=2"));
});

test("a recipe needing water still counts as makeable from the pantry", async () => {
  const { recipeCoverage } = await import("../lib/recipes.js");
  const r = { ingredients: [{ name: "rice", use_base: 185 }, { name: "water", use_base: 473 }] };
  assert.deepEqual(recipeCoverage(r, [{ name: "rice", base: 900 }]), { have: 2, total: 2 });
});

test("water is rebuilt from a recipe's steps", async () => {
  const { waterFromSteps } = await import("../lib/recipes.js");
  const two = waterFromSteps(["Stir in 1 1/2 cups warm water.", "Add ½ cup more water if dry."]);
  assert.equal(two.name, "water");
  assert.equal(two.use_qty, 2);
  assert.equal(two.use_unit, "cup");
  assert.equal(two.use_base, 473);
  // Mixed units add up, shown in cups.
  assert.equal(waterFromSteps(["Add 1 cup water", "then 4 tbsp water"]).use_qty, 1.25);
  // Used, but no amount given.
  const some = waterFromSteps(["Bring a large pot of water to a boil."]);
  assert.equal(some.use_qty, "");
  assert.equal(some.use_base, 0);
  // Not plain water.
  for (const s of ["Add 1 cup coconut water", "Serve with watermelon", "Top with sparkling water", "Saute the onion"])
    assert.equal(waterFromSteps([s]), null, s);
});
