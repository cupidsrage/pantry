import test from "node:test";
import assert from "node:assert/strict";
import {
  readWalmartLink, resolveShortLink, cartUrl, planCart, productFor, productKey, CART_LINK_SIZE,
} from "../lib/walmart.js";

test("a product page address gives its item number and a readable name", () => {
  assert.deepEqual(
    readWalmartLink("https://www.walmart.com/ip/Great-Value-Whole-Vitamin-D-Milk-Gallon-128-fl-oz/10450114"),
    { id: "10450114", title: "Great Value Whole Vitamin D Milk Gallon 128 fl oz" });
});

test("tracking parameters, anchors and a trailing slash don't matter", () => {
  const r = readWalmartLink("https://www.walmart.com/ip/Bananas-each/44390948/?athbdg=L1200&from=/search#reviews");
  assert.equal(r.id, "44390948");
  assert.equal(r.title, "Bananas each");
});

test("the short form with no name, and a bare item number, both work", () => {
  assert.deepEqual(readWalmartLink("https://www.walmart.com/ip/945193065"), { id: "945193065", title: "" });
  assert.deepEqual(readWalmartLink("  660768274 "), { id: "660768274", title: "" });
});

test("a link typed without https:// is still read", () => {
  assert.equal(readWalmartLink("walmart.com/ip/Eggs-12-ct/145051970").id, "145051970");
});

test("the text a share sheet wraps round the link is ignored", () => {
  const r = readWalmartLink("Check out this item at Walmart! https://www.walmart.com/ip/Butter-Sticks/10315394. So good");
  assert.equal(r.id, "10315394");
});

test("the whole of what Share → Copy gives is accepted, wherever the link sits in it", () => {
  const link = "https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114?sid=abc-123";
  for (const pasted of [
    `Check out what I found at Walmart!\n${link}`,
    `Check out what I found at Walmart! ${link}`,
    `Great Value Whole Milk, 1 gal\n\n${link}\n\nSent from my iPhone`,
    `I found this on Walmart:${link}`,                     // no space before it
    `“Great Value Milk” — ${link}.`,
    `Look: www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114 (the big one)`,
    // a one-line box drops the line breaks, gluing the next words on
    "Found this! https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114Sent from my iPhone",
  ]) {
    const r = readWalmartLink(pasted);
    assert.equal(r.id, "10450114", pasted);
    assert.equal(r.title, "Great Value Whole Milk Gallon", pasted);
  }
});

test("the pieces of an iPhone copy — words, link and markup as separate things — read as one", () => {
  // What the page joins together from the clipboard: the link as its own item,
  // the message with no link in it, and the HTML form of the same thing.
  const joined = [
    "https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114?sid=abc",
    "Check out what I found at Walmart!",
    '<meta charset="utf-8"><a href="https://www.walmart.com/ip/Great-Value-Whole-Milk-Gallon/10450114?sid=abc&amp;x=1">Great Value Whole Milk</a>',
  ].join("\n");
  assert.deepEqual(readWalmartLink(joined), { id: "10450114", title: "Great Value Whole Milk Gallon" });
  // The link only in the markup, a long way in.
  const html = "<div>" + "x".repeat(5000) + '</div><a href="https://www.walmart.com/ip/Eggs-12-ct/145051970">Eggs</a>';
  assert.equal(readWalmartLink("Look at these\n" + html).id, "145051970");
});

test("words with no link at all say that the link didn't come through", () => {
  const r = readWalmartLink("Check out what I found at Walmart!");
  assert.equal(r.id, undefined);
  assert.match(r.error, /Only the words/);
});

test("a message whose link is one of Walmart's short ones is handed to the server", () => {
  assert.deepEqual(readWalmartLink("Check this out!\nhttps://w-mt.co/g/AbC123"), { short: "https://w-mt.co/g/AbC123" });
  assert.deepEqual(readWalmartLink("Check this out! walmrt.us/3AbCdEf"), { short: "https://walmrt.us/3AbCdEf" });
});

test("a link to somewhere else says where it went, so it can be put right", () => {
  const r = readWalmartLink("Check this out! https://www.example.com/p/10450114");
  assert.equal(r.id, undefined);
  assert.match(r.error, /example\.com/);
});

test("an affiliate link is read through to the product inside it", () => {
  const inner = encodeURIComponent("https://www.walmart.com/ip/Olive-Oil/10315012?x=1");
  assert.equal(readWalmartLink(`https://goto.walmart.com/c/123/456/789?u=${inner}`).id, "10315012");
});

test("a short link is handed back for the server to follow", () => {
  assert.deepEqual(readWalmartLink("https://walmrt.us/3AbCdEf"), { short: "https://walmrt.us/3AbCdEf" });
});

test("a search page is refused, and says why", () => {
  const r = readWalmartLink("https://www.walmart.com/search?q=milk");
  assert.equal(r.id, undefined);
  assert.match(r.error, /search page/);
});

test("anything that isn't Walmart is refused", () => {
  for (const bad of ["", "milk", "https://example.com/ip/Milk/10450114", "https://notwalmart.com/ip/10450114",
    "https://www.walmart.com/cp/food/976759", "https://www.walmart.com.evil.example/ip/Milk/10450114", "12"]) {
    const r = readWalmartLink(bad);
    assert.equal(r.id, undefined, bad);
    assert.equal(r.short, undefined, bad);
    assert.ok(r.error, bad);
  }
});

test("a short link is followed to its product without fetching anything else", async () => {
  const asked = [];
  const fake = async (url, opt) => {
    asked.push(url);
    assert.equal(opt.redirect, "manual", "the answer is read, never followed");
    return { status: 301, headers: new Map([["location", "https://www.walmart.com/ip/Great-Value-Butter/10315394?sharedId=1"]]) };
  };
  const r = await resolveShortLink("https://walmrt.us/3AbCdEf", fake);
  assert.deepEqual(r, { id: "10315394", title: "Great Value Butter" });
  assert.deepEqual(asked, ["https://walmrt.us/3AbCdEf"]);
});

test("a short link that leads somewhere else, or nowhere, is an error — and only the short host is contacted", async () => {
  const asked = [];
  const to = (location, status = 302) => async (url) => {
    asked.push(url);
    return { status, headers: new Map(location ? [["location", location]] : []) };
  };
  assert.ok((await resolveShortLink("https://walmrt.us/x", to("https://example.com/ip/Milk/10450114"))).error);
  assert.ok((await resolveShortLink("https://walmrt.us/x", to("", 200))).error);
  assert.ok((await resolveShortLink("https://walmrt.us/x", async () => { throw new Error("down"); })).error);
  // Never asked to fetch a host that isn't the short-link one.
  assert.ok((await resolveShortLink("https://example.com/x", to("https://www.walmart.com/ip/1/10450114"))).error);
  assert.ok((await resolveShortLink("http://walmrt.us/x", to("https://www.walmart.com/ip/1/10450114"))).error);
  assert.ok(asked.every((u) => u.startsWith("https://walmrt.us/")), asked.join(" "));
  // A short link that only ever points at another short link gives up.
  let n = 0;
  const loop = async () => { n++; return { status: 301, headers: new Map([["location", "https://walmrt.us/again"]]) }; };
  assert.ok((await resolveShortLink("https://walmrt.us/x", loop)).error);
  assert.equal(n, 3);
});

test("the cart link lists item numbers, with _N only when there's more than one", () => {
  assert.equal(
    cartUrl([{ id: "945193065", qty: 1 }, { id: "660768274", qty: 2 }]),
    "https://www.walmart.com/sc/cart/addToCart?items=945193065,660768274_2");
});

test("the cart link leaves out anything that isn't an item number", () => {
  assert.equal(cartUrl([{ id: "abc", qty: 1 }, { id: "10450114&x=1", qty: 1 }]), "");
  assert.equal(cartUrl([]), "");
  assert.equal(cartUrl([{ id: 10450114, qty: 2.6 }, null]), "https://www.walmart.com/sc/cart/addToCart?items=10450114_3");
});

const row = (id, name, packages = 1, checked = 0) => ({ id, name, packages, checked });
const pick = (name, item_id, title = "") => ({ key: productKey(name), name, item_id, title });

test("linked items are ready, the rest are still to pick, ticked ones are left out", () => {
  const list = [row(1, "milk", 2), row(2, "eggs"), row(3, "butter", 1, 1), row(4, "dragonfruit")];
  const products = [pick("milk", "10450114", "Whole Milk"), pick("butter", "10315394")];
  const plan = planCart(list, products);
  assert.deepEqual(plan.ready.map((r) => [r.id, r.qty, r.title]), [["10450114", 2, "Whole Milk"]]);
  assert.deepEqual(plan.missing.map((r) => r.name), ["eggs", "dragonfruit"]);
  assert.deepEqual(plan.links, [{ url: "https://www.walmart.com/sc/cart/addToCart?items=10450114_2", count: 1 }]);
});

test("a pick made for 'tomato' is found by 'Tomatoes' next week", () => {
  const plan = planCart([row(1, "Tomatoes", 3)], [pick("tomato", "44390949")]);
  assert.equal(plan.ready.length, 1);
  assert.equal(productFor("TOMATOES ", [pick("tomato", "44390949")]).item_id, "44390949");
  assert.equal(productFor("onion", [pick("tomato", "44390949")]), null);
});

test("two list lines pointing at one product go in the cart once, added up", () => {
  const products = [pick("butter", "10315394"), pick("unsalted butter", "10315394")];
  const plan = planCart([row(1, "butter", 1), row(2, "unsalted butter", 2)], products);
  assert.equal(plan.ready.length, 1);
  assert.equal(plan.ready[0].qty, 3);
  assert.deepEqual(plan.ready[0].rows.map((r) => r.id), [1, 2]);
  assert.match(plan.links[0].url, /items=10315394_3$/);
});

test("a long list is split into parts", () => {
  const list = [], products = [];
  for (let i = 0; i < CART_LINK_SIZE + 5; i++) {
    list.push(row(i + 1, `item ${i}x`));
    products.push(pick(`item ${i}x`, String(10000000 + i)));
  }
  const plan = planCart(list, products);
  assert.deepEqual(plan.links.map((l) => l.count), [CART_LINK_SIZE, 5]);
  assert.equal(plan.links[0].url.split(",").length, CART_LINK_SIZE);
});

test("an empty or fully ticked list has nothing to send", () => {
  assert.deepEqual(planCart([], []), { ready: [], missing: [], links: [] });
  assert.deepEqual(planCart([row(1, "milk", 1, 1)], [pick("milk", "10450114")]).links, []);
});

test("a remembered pick with a broken item number is treated as not picked", () => {
  const plan = planCart([row(1, "milk")], [pick("milk", "not-a-number")]);
  assert.equal(plan.ready.length, 0);
  assert.equal(plan.missing.length, 1);
});
