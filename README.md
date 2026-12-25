# Pantry & List

Recipe -> grocery list -> pantry stock tracker. Node/Express + SQLite (better-sqlite3), static frontend.

## Deploy to Railway

1. Push this folder to a GitHub repo.
2. In Railway: **New Project -> Deploy from GitHub repo**, pick the repo.
3. Under the service **Variables**, add:
   - `ANTHROPIC_API_KEY` = your key (used server-side to parse recipes)
4. Railway auto-detects Node, runs `npm install`, then `npm start`. `PORT` is injected automatically.

### Persistent storage (recommended)
The container filesystem resets on every redeploy, so the default SQLite file is wiped.
To keep your pantry/list across deploys:
1. Add a **Volume** to the service, mount path e.g. `/data`.
2. Add variable `DB_PATH=/data/pantry.db`.

## Local dev
```
npm install
ANTHROPIC_API_KEY=sk-ant-... npm start
# http://localhost:3000
```

## Tests
```
npm test
```
Runs `node --test` — no framework, no dev dependencies.

The logic worth testing is the arithmetic: unit conversion, expiry day
boundaries, drawing down pantry batches oldest-first, matching item names,
recipe coverage, spend aggregation, reminder timing, reading durations out of
recipe steps, interleaving several recipes into one cooking schedule, deciding
what's about to go off and what to cook with it, checking a leftover night
against the pot it claims to come from, reading a pasted Walmart address and
building the cart link from it, and merging a restored backup into an
account that isn't empty. All of
it lives in `lib/`, which the server imports directly and the browser loads from
`/lib`, so there is one copy of each rule rather than one per side. That matters
most for `norm()` in `lib/units.js` — the browser uses it to decide whether a
recipe shows "✓ can make", and the server uses it to decide which batch to
subtract when you cook. If those two ever disagreed, nothing would break loudly.
The same goes for `lib/durations.js`: the countdown a step offers you and the
minutes the cook-along schedule reserves for it are the same number by
construction, so a timer can't disagree with the plan it came from.

`test/client.test.js` also checks that the inline `<script>` in `index.html`
parses, that everything it imports from `/lib` is really exported, and that the
service worker precaches those modules. The front end is one large inline script
with no build step, so a stray bracket would otherwise ship as a blank page.

## Plan my week

On the **Plan** tab, once you have at least three saved recipes, **✨ Plan my
week** builds the whole week in one go.

It reads your pantry (ordered by what expires soonest), your saved recipes with
their times and nutrition, what you've eaten in the last three weeks, and what
you've paid for things before. You can set a budget, a weeknight time limit, a
number of vegetarian nights, nights off, and free-text notes ("no fish, kids eat
early Wednesday") — or leave it all blank and let it decide.

You get a proposal, not a fait accompli: seven days with a one-line reason for
each pick, the week's cooking time and calories, an estimated shop cost from your
own price history, and the list of what you'd need to buy. Accept it and it
writes the meal plan, adds exactly the missing ingredients to your grocery list,
and the existing cook and thaw reminders pick it up automatically.

Two things worth knowing:

- **It only picks from recipes you've saved.** It won't invent meals.
- **Nothing the model returns is trusted.** Every suggestion is checked against
  your real recipe ids and the real week before it can become a row —
  hallucinated recipes, duplicate days, and invented times are dropped, and the
  review panel tells you how many were skipped.

Shopping quantities are totalled across the whole week *before* pantry stock is
subtracted. Adding recipes to the list one at a time doesn't do that, so 500g of
chicken appears to cover both Monday and Thursday and you come home short.

This is the one feature that runs on Sonnet rather than Haiku — it's weighing
expiry against variety against time against budget, which is reasoning rather
than extraction. It runs about once a week, so the difference is negligible.

A week you fill in yourself with **+ meal** gets the same shop. Once the week
shown has a recipe still to cook, **🛒 Add these meals' groceries to my list**
appears under the week's dates. It does the sums the proposal does — batches
multiplied, leftover nights free, pantry stock taken off once for the whole
week — and leaves out nights that have already gone by, since those are cooked
and off the pantry.

Both routes *top the list up* rather than add to it: a line that already covers
what the week needs is left alone, one that falls short is raised by the
difference. So pressing the button again after planning one more meal brings
only the new shortfall, and accepting a second proposal doesn't double the shop
(`topUpList()` in `lib/shopping.js`). The cost of that rule: milk you'd already
jotted down for something else counts towards the week's milk.

## Cook once, eat twice

A pot of chilli that feeds four is barely more work than one that feeds two, and
the second night is free. The plan knows that now.

Any night on the **Plan** tab can be cooked in a batch — pick a recipe and say
how many nights it's for, up to four. The shopping list buys the ingredients
once, multiplied: a double batch is 400g of lentils on one line, not 200g twice.
A later night in the same week can then be marked as leftovers instead of a
meal, and it costs nothing — nothing to buy, nothing to cook, no "start cooking"
reminder, no thawing. The cook night says which nights it also feeds; the
leftover night says which pot it came from.

The offer only appears where it's real. A recipe that isn't cooked earlier in
the week has no leftovers to eat, and a batch that's already spoken for can't
stretch further, so the checkbox simply isn't there. Both the page and the
server check that — the server owns the plan, and another phone may have changed
the week since this one drew it.

**Plan my week** uses it too. It's told to batch the things worth batching —
stews, braises, roasts, big grains — and to spend the leftovers on the nights
your constraints say are short on time, since a leftover night beats even the
fastest recipe when it takes no time at all. Things that don't reheat well are
left alone. The review panel then reports the honest number: *5 nights at the
stove for 7 dinners*.

The rules live in `normalizeProposal()` and `cookedRecipes()` in
`lib/planner.js`, so a hallucinated leftover night — one whose meal is never
cooked, or is cooked afterwards, or was only ever a single portion — is dropped
with a reason before it can become a row.

## Straight into the Walmart cart

Planning the week already ends with a grocery list. This is the last step: the
list goes into your Walmart cart without retyping it.

On the **List** tab, **🛒 Walmart cart** shows two groups. Items you've picked a
product for go in with one button — **Put 12 items in my Walmart cart** — which
opens Walmart (the site, or the app if your phone hands the link to it) with
them already in the cart, at the quantities on the list. You sign in there and
choose pickup or delivery as usual. Items you haven't picked a product for yet
each get **Find ↗**, which opens a Walmart search, and **📋 Paste**: open
the exact one you buy, Share → Copy, come back and tap Paste. Whatever message
the Walmart app puts round the link is ignored — paste all of it. That choice
is remembered for that item from then on, on every phone signed in to the
account, so the first week is mostly picking and the weeks after are one tap.
Accepting a plan on the **Plan** tab offers the same button straight away.

Afterwards it asks whether they landed, and ticks them off when you say yes.
Each line also has its own ↗ that adds just that product, and ✎ to pick a
different one.

How it works, and what it doesn't do:

- **It's only a link.** Walmart's add-to-cart address takes item numbers
  (`…/sc/cart/addToCart?items=10450114_2,145051970`), and a product's page
  address ends in its number. The app never sees your Walmart login, never
  places an order, and needs no API key.
- **Walmart can't be shown inside this app**, and nothing here drives a browser
  for you. Walmart refuses to be embedded in another site, and a robot signing
  in on a server would need your password and gets stopped by Walmart's bot
  checks. The link runs in your own signed-in browser instead.
- **Quantities are packages.** Two on the list is two of the product you picked,
  whatever its size — adjust in the cart if the pack is bigger than the recipe
  assumed.
- **A product Walmart has stopped selling is reported to break the whole
  link**, so a long list goes in parts of 20 and each line can be added on its
  own to find the culprit.
- A product is matched to a list item by name, the same way the pantry matches
  names, so "tomatoes" finds the pick made for "tomato" but "cherry tomatoes"
  is its own item with its own pick.

The rules — reading a pasted address, building the link, splitting the list —
are `lib/walmart.js`; the picks live in the `walmart_items` table and are part
of the backup file. Turn the whole thing off under **Settings → Shopping list**.

## Cook together

Cooking two dishes is not twice one dish — the hard part is the interleaving,
and doing it in your head is what makes it stressful. On the **Saved** tab,
**🍳 Cook several recipes at once** takes the dishes you're making and gives you
one timeline instead of three.

Pick the recipes (and how many servings of each), say when you want to eat — or
start now and be told when dinner lands — and you get a single ordered list of
what to do when: *6:23 preheat the oven, 6:29 parboil the potatoes, 6:39 chop the
onion for the curry.* Tick steps off as you go; the "now" line moves down the
list on its own.

**From the Plan tab**, any night with two or more meals on it gets a
**🍳 Cook these together** button, which hands the whole evening to the scheduler
without asking you to pick the same recipes again. The serve time comes from the
meals themselves — if they were planned for different times it aims at the
earliest and says so, and if the mealtime has already gone by it starts from now
instead. Tapping a dish's name in the timeline opens its full recipe, at the
servings the session is cooking, and leaves a **Resume** banner to come back to.

What the schedule is actually doing:

- **It works backwards from dinner**, so every dish finishes at the same moment
  rather than one going cold while the other cooks.
- **There is one cook.** Two steps that need your hands never overlap. Steps that
  cook without you — anything that bakes, simmers, rests, chills, proofs — are
  allowed to overlap freely, and that's where the time comes from.
- **Food that has to be made early says so.** When two dishes want your hands at
  once, one goes first, and its step reads "holds 6m" rather than silently
  pretending it comes out at serving time.
- **Two dishes wanting the oven at different temperatures** is the one clash it
  can't fix by moving things around, so it's flagged with the window where they
  collide instead of being quietly planned.

Above the timeline is everything the whole session needs, totalled across the
dishes with each one's servings applied — so the onion gets chopped once, and
you find out before you start that there isn't enough of it. Finishing subtracts
every dish's ingredients from the pantry in one go.

Timers are per step and several run at once, because two pots are on the clock
at once. The session survives a reload — a phone locks itself halfway through
dinner — and stepping out to look something up leaves a **Resume** banner on the
Saved tab.

Step times come from the steps themselves ("simmer 25 minutes"). Steps that don't
name a time share out whatever is left of the recipe's own prep+cook estimate, so
a recipe that says 35 minutes still adds up to about 35. Nothing here calls the
model — it's arithmetic, in `lib/cookalong.js`, and it's the most-tested file in
the project for that reason.

If you fall behind, **Push dinner later** moves the whole schedule rather than
leaving every remaining step marked late.

## One copy of each recipe

A recipe book fills up with the same dish twice more easily than it sounds: Save
gets double-tapped, a link that was imported in March gets imported again in
August, or something typed in by hand turns out to already be there. Saving
checks the book first and stops rather than filing a second copy.

Two recipes are the same one when either their titles match — ignoring case,
punctuation, accents and a leading "the" — or they came from the same page,
which is compared with the protocol, `www.`, trailing slash, `#anchor` and
campaign parameters stripped, so a link shared from Pinterest matches the same
link typed in plainly. A matching URL counts even when the titles differ, since
sites rename recipes.

Two different dishes really can share a name, so nothing is ever refused
outright: the save is held and you're offered the recipe you already have, or
**Save it anyway** to keep both. The parsed recipe card also says "Already saved
as…" next to the Save button, so most of the time the question never comes up.
Sharing a recipe to someone who already has it is skipped rather than copied,
and the sender is told.

The matching itself is `findDuplicateRecipe()` in `lib/recipes.js`, which both
sides run — the server to refuse the insert, the page to warn before you press
Save — so the warning and the refusal can't disagree.

## Reminders (optional)

The Plan tab already works out when to start cooking and when to pull something
out of the freezer. Turn these on and they arrive as phone notifications instead
of waiting for you to open the app.

Three kinds arrive: **start cooking**, **take something out to thaw**, and a
once-a-day **use it up** digest (see below) at 9am local time.

1. Generate a keypair:
   ```
   npm run vapid
   ```
2. Add the three lines it prints to the service **Variables**
   (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`).
3. Redeploy, open the **Plan** tab, and tap **Turn on** next to "Cook & thaw
   reminders". You'll be asked to allow notifications.

Reminders fire per device, so turn them on wherever you want them. Times use the
timezone of whichever device most recently enabled them. Leave the variables
unset and the whole feature stays hidden — nothing else changes.

> Keep the keypair. Regenerating it invalidates every existing subscription, and
> everyone has to tap **Turn on** again.

## Use it up

Food goes off in the back of a fridge because nothing ever mentions it. The
**Pantry** tab now leads with whatever is about to turn — what it is, how long
is left, and which of your saved recipes would use it up tonight. Tap one and it
opens.

If you've turned reminders on, the same thing arrives once a day at 9am, wherever
you are: *spinach — 2d left · you could make Spinach Soup tonight*.

Three things keep it from becoming noise:

- **It only speaks when there's something to say.** Nothing expiring, no strip
  and no notification.
- **It ignores food the week already accounts for.** If Thursday's dinner uses
  the chicken, that decision has been made, and being reminded of it is how a
  reminder becomes something you swipe away without reading.
- **It only promises what the pantry can deliver.** A recipe you could cook
  tonight is offered as tonight's dinner; one that needs a shop is offered as an
  idea.

Just-expired stock is still mentioned for a day — it may well be fine, and it's
the last moment to look — but last month's is not. The window is three days
ahead, which is far enough to plan a meal around and near enough to matter.

The strip and the notification both come from `expiryDigest()` in
`lib/waste.js`, so what the page says and what your phone says can't disagree.

## Backing up your data

All of this lives in one SQLite file on one server's disk. **⬇ Download a
backup** at the bottom of the Pantry tab writes the lot to a JSON file you keep
— every recipe, your pantry, the list, the plan, and your price history — in
readable JSON rather than a database dump.

**⬆ Restore** reads one back. It says what it would do before it does anything,
and it only ever adds: a recipe already in the book is left alone, stock isn't
doubled, and history isn't duplicated. Restoring the same file twice changes
nothing the second time, which means restoring into an account that's half
re-typed does the sensible thing rather than leaving you with two of everything.
Recipes are matched the same way the Save button matches them, and a restored
meal is re-linked to its recipe by title, since ids from another database mean
nothing here.

The matching rules are `planRestore()` in `lib/backup.js`, and they're tested
against a full round trip.

## Scanning barcodes

On the Pantry tab, **🏷️ Barcode** takes a photo of a product barcode and looks it
up in [Open Food Facts](https://world.openfoodfacts.org). Browsers that support
`BarcodeDetector` (Chrome, Android) decode the photo on the phone for free;
everywhere else (iOS Safari) the photo goes to the server and the model reads the
digits printed under the bars. You can also tap **type a barcode number** and
enter it by hand.

The product name comes back branded ("Great Value 2% Reduced Fat Milk"), so it
gets rewritten to a plain name ("milk") that matches your recipe ingredients.

## Grocery spending

Prices are read off receipts along with the items, and you can correct any of
them before adding. **💵 Spending** at the bottom of the Pantry tab shows monthly
totals, your biggest-spend items, and per-item price changes — compared by unit
price, so buying two of something doesn't read as a price hike. Items with no
price are still added to the pantry; they just don't count toward spending.

## Cookbooks

The **📚 Cookbooks** tab holds ebook cookbooks that anyone on the app has
added, shared with every account. Nothing from them lands in your own recipes
until you choose it:

- **➕ Add a cookbook** takes an **EPUB** or a **PDF** that isn't
  copy-protected (Kindle books are, and can't be read). The server reads it in
  the background — a few minutes for a whole book — and its recipes appear as
  they're found, in the same shape as a pasted recipe: ingredients with
  shopping packages, steps, times, nutrition. Only the recipes are kept; the
  book file itself is never stored.
- **Browse** a book in its own order under its chapters, A–Z, or by what you
  can make from your pantry; **search** every book at once by dish or
  ingredient.
- **Open** any recipe to scale it, add what's missing to the list, or cook it
  step by step — straight from the book.
- **★ Save to my recipes** copies it into your own Saved recipes, where you can
  plan it, share it or change it like any other. Saving twice doesn't make a
  second copy, and a ★ marks the ones you've saved.
- Whoever added a book can rename it or remove it for everyone; copies people
  saved stay theirs.

How it's built: `lib/cookbook.js` opens the EPUB (a zip of web pages, read in
the book's own order), turns each page into text that keeps headings and
ingredient lists, and cuts the book into ~14,000-character parts, at headings
where it can. A PDF is cut into 10-page parts that overlap by a page, so a
recipe running over a page break is seen whole. Parts are stored in the
database and read one at a time by Claude (`TEXT_MODEL`), so a restart resumes
where it stopped; a part whose recipes don't fit in one reply is halved and
read again, a failed part is retried, and a recipe read twice keeps its fuller
reading. Reading a typical cookbook costs around a dollar of Claude usage (a long PDF a little more); it is read once, however many people use it.

### The free recipe library

The server's owner (the first account created) sees **🌍 Add the library** at
the top of the Cookbooks tab. One tap fills the tab with openly licensed
recipes, for everyone:

- **Wikibooks Cookbook** — every page in its recipe category, sorted into
  books by course (Breakfast, Soups & Stews, Salads, Breads, Desserts & Baking,
  Drinks, Sauces, Starters, Vegetables & Sides, Pasta, Fish & Seafood, Main
  Dishes, More Recipes). Shared under CC BY-SA 4.0: each recipe links to its
  page and contributors, and keeps that link when someone saves it.
- **Project Gutenberg classics** — *The Boston Cooking-School Cook Book*
  (Fannie Farmer) and *The Virginia Housewife* (Mary Randolph), in the public
  domain.

It runs in the background: fetching takes a few minutes (Wikibooks is asked
politely — one request at a time, backing off whenever it says "too many
requests"), then the books are read like any other cookbook over a few hours.
It costs roughly $10–20 of Claude credit, once. Running it again only adds what
is missing. If Wikibooks keeps refusing, set `WIKIMEDIA_CONTACT` (an email or a
web address) in the server's variables: Wikimedia asks automated tools for a
contact and treats those that give one better.

Any signed-in account can also add a book from a link (**…or paste a link to
an EPUB or PDF**), for example any other free cookbook on Project Gutenberg.

## Look & settings

The ⚙️ button beside the title opens **Settings**, where each choice applies as
you make it and is remembered on that phone (`localStorage`; nothing about the
look is stored on the server, so each phone/browser picks its own):

- **Theme** — Dark, Light, Auto (follows the phone's dark mode), or
  **🎄 Christmas**: evergreen and cranberry with gold, a string of twinkling
  lights under the title, snow falling behind the cards, and Santa's sleigh and
  reindeer flying across the top every so often. Choosing it also switches the
  wording to *Festive* (Santa's List, Larder, Cookbook, Feasts, Village) and
  leaving it switches back. From 20 November to 6 January a small card offers
  the theme, once a season. The lights, snow and sleigh follow the
  Decorations and Reduce motion settings.
- **Accent colour** — the theme's own, or crimson, green, blue, violet, orange,
  pink. Each is tuned for both themes and tested for readable contrast.
- **Text size** — Small to Huge. The whole page scales, and its width shrinks
  to match, so nothing runs off the side of the screen.
- **Wording** — Plain, Festive, or Spooky: the pantry is the **Cellar**, saved recipes
  the **Grimoire**, the list the **Hunt**, the week **Nights**, and parsing a
  recipe bleeds it. Independent of the theme.
- **Decorations** — dripping title, cobwebs, film grain, candle flicker and glow.
- **Tab bar** at the bottom (in reach of your thumb, the default) or the top;
  which tabs show, in what order; which tab the app opens on (or the last used).
- **Spacing** (comfortable/compact), **bigger buttons**, **reduce motion**,
  **ask before deleting**, **vibrate when ticking**.
- **Shopping list** — group by store section, move ticked items to the bottom,
  the Walmart cart.
- **Account** — backup and restore, reset settings, log out.

On the list, each row keeps the tick, the name (tap it to tick) and − / +;
store section, Walmart and remove are behind **⋯**. **🗑 Empty the list** at the
bottom clears every item at once, ticked or not, after asking; nothing goes to
the pantry.

How it's built:

- `lib/prefs.js` holds the defaults, the accent palettes and
  `normalizePrefs()`, which turns whatever is stored into a complete, valid set
  — so an old or broken value can't break the page. The old one-switch theme
  (`pantry.theme`) is carried over the first time.
- **Colour** goes through CSS custom properties: `:root` holds the dark theme,
  `:root[data-theme="daylight"]` the light one, and a chosen accent overrides
  the accent tokens. The other settings are attributes on `<html>`
  (`data-density`, `data-big`, `data-decor`, `data-motion`, `data-tabs`) with
  CSS for each, and text size is a `--zoom` factor.
- **Copy** goes through `G(gothic, plain)`, which picks a voice based on the
  Wording setting. Any string with a spooky version is wrapped in it.

## Install on your phone (PWA)

The app is a Progressive Web App — no app store needed.

**iPhone/iPad (Safari):** open your Railway URL, tap the Share button, then "Add to Home Screen."

**Android (Chrome):** open your Railway URL, tap the ⋮ menu, then "Install app" (or "Add to Home Screen").

It then launches full-screen from your home screen with its own icon. Your data lives on the server, so it's the same list across every device you install it on. The phone keeps its own copy too, so the app opens and the list works without a signal (see below).

## The list without signal

Stores are where phone signal is worst, so the grocery list doesn't need it.
The list, pantry and saved recipes are kept on the phone as well
(`localStorage`, per account; recipe photos are left out to stay small). Every
change to the list — ticking, quantities, deleting, adding a recipe's
ingredients, "mark as purchased" — shows at once and waits in an outbox, then
goes to `POST /api/list/sync` as soon as the server answers. A strip under the
tabs says when you're offline and how many changes are waiting.

- **Weak signal counts as none.** Requests give up after a few seconds, and the
  service worker serves the cached app if the network hasn't answered in 3 s,
  so one bar doesn't leave you staring at a blank screen.
- **Opening the app offline works** once you've logged in on that phone with a
  signal at least once.
- **Sending a batch twice is harmless.** An item added offline carries the
  phone's own id (`client_id`), so if the reply is lost and the phone sends the
  batch again, nothing is added twice and nothing is bought twice.
- **"Mark as purchased" moves only what that phone ticked**, not something
  another device ticked in the meantime. Bought items reach the pantry when the
  sync lands.
- Logging out takes the copy off the phone; if changes haven't synced yet it
  asks first.

The rules — applying a change, cleaning what a phone sends — are in
`lib/offline.js`, shared by the page and the server.

## Store sections

The list is grouped by where things are in a store — produce, bakery, meat,
dairy, pantry, baking & spices, snacks, drinks, frozen, household — in the
order you'd walk it. The section is worked out on the phone from the item's
name (`lib/aisles.js`), so it's free and works offline. If it's wrong for your
store, tap **⇅** on the item and pick another; that's saved on the item, and
the phone remembers it for the next time that item is added.

## Hands-free cooking

While cook mode or a cook-together session is on screen, the phone's screen
stays on (the Screen Wake Lock API — Chrome on Android, Safari on iOS 16.4+),
and lets go as soon as you leave. **🔊 Read steps aloud** reads each step as you
reach it, using the phone's own voice, so you don't need to touch the screen
with messy hands. **↻ Read this step** says it again. The setting is remembered
on that phone.

Recipe shorthand is rewritten into what a person would say before it's read
(`lib/speech.js`): "1 1/2 cups" → "1 and a half cups", "1/2 tsp" → "half a
teaspoon", "350°F" → "350 degrees", "25-30 min" → "25 to 30 minutes". Steps are
read a sentence at a time, because Chrome cuts off a single long utterance.

**🎙 Voice** picks the voice and speed. Left on "Best available", the app
chooses the most natural voice installed — natural/premium/enhanced voices
first, the phone's novelty voices never. The best voices usually need a
one-time download on the phone itself:

- **iPhone:** Settings → Accessibility → Spoken Content → Voices → English →
  download an *Enhanced* voice (Zoe, Ava or Evan), then close the app fully and
  reopen it. Apple keeps *Premium* voices for its own apps; websites and
  home-screen apps can't use them, so they won't appear in the list.
- **Android:** Settings → Text-to-speech → engine *Speech Services by Google*,
  and install its voice data.

The voice panel says so when the best voice on the phone is a robotic one.

### Natural voice (optional, OpenAI)

Phones only let web apps use their basic voices, so the best-sounding option
is a voice made on the server. Add **`OPENAI_API_KEY`** to Railway's Variables
(the OpenAI account needs credit) and cook mode reads steps in a natural voice
by default; **🎙 Voice** switches between it and the phone's own voice and picks
from OpenAI's voices (Coral by default).

- `GET /api/tts?t=<text>&v=<voice>` turns a step into an MP3 with
  `gpt-4o-mini-tts`. Each clip is saved in `tts-cache/` next to the database
  (on the Railway volume when `DB_PATH` points there), keyed by its exact text
  and voice, so a step is paid for once. Roughly 1–3¢ for a whole recipe the
  first time it's read; nothing after that.
- The next step is fetched while the current one plays, so **Next** doesn't wait.
- No signal, no key, OpenAI out of credit, or anything else failing: the phone's
  own voice reads instead. After OpenAI refuses a request (bad key, no credit,
  rate limit) the server stops asking for 5 minutes, so the fallback is instant.
- Safety net: at most `TTS_DAILY_LIMIT` (default 300) new clips per account per day.
- Optional: `OPENAI_TTS_VOICE` (default `coral`), `OPENAI_TTS_MODEL` (default `gpt-4o-mini-tts`).

## Link fetching from protected sites (optional)

The app fetches recipe links directly by default. That works on most food blogs,
but big sites (allrecipes, NYT Cooking, etc.) block automated reads and will ask
you to paste the recipe instead. To make links work everywhere, add a scraper —
the app tries the free direct fetch first and only calls the scraper when a site
blocks it, so a paid/limited plan lasts a long time.

**Easiest — ScraperAPI** (free tier: 1,000 requests/month, no card required for
the free plan; a 7-day trial adds 5,000 one-time credits on top):
1. Sign up at https://www.scraperapi.com and copy your API key.
2. In Railway -> service -> Variables, add `SCRAPER_KEY=your_key`.

**Any other provider** (ScrapingBee, ChocoData, a self-hosted proxy, etc.):
set both variables, using a URL template with `{url}` and optional `{key}`:
```
SCRAPER_KEY=your_key
SCRAPER_URL=https://app.scrapingbee.com/api/v1/?api_key={key}&url={url}
```
The target URL is inserted automatically (URL-encoded). No code changes needed to
switch providers — just change the variables and redeploy.
