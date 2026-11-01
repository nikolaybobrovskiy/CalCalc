# CalCalc — personal calorie and macro log

* **Author:** nikolaybobrovskiy
* **Date:** 2026-11-01

## Overview

CalCalc is a single-user web app for logging what you eat and seeing today's
total calories, protein, fat and carbs. It has a Vue 3 front end, installable
as a phone PWA and usable in a desktop browser, and a .NET 10 back end running
on the user's Windows PC, reached over Tailscale.

It exists because the current app (FKN) takes too many steps per entry and has
no desktop version. Success means logging is quick enough that the user keeps
doing it every day.

Core flow: **Add → search field already focused → pick a food → enter grams
or a preset portion → save.** No meal selection. Favourites and the user's own foods
rank first. A camera icon in the search field sends a photo to a Hermes agent
endpoint, which proposes a food from a delivery label or estimates nutrition
from a plate photo. The user always reviews the proposal before anything is
saved.

## Analysis

Six Goldfish reviewers (architecture/cost, YAGNI, migration, observability, UX,
long-term maintenance) examined the concept. Their findings, merged:

### 1. Manual logging is the product; photo input is an assistant

All reviewers converged on this. The success criterion is "I keep logging",
and that depends on the manual loop: search, grams, save, total. Photo
recognition adds an external dependency, latency and correction work. If both
ship together and logging still feels slow, it will be unclear which part
failed.

- Manual search, food creation and logging must work when Hermes is down,
  slow, or returns garbage.
- Build and use the manual loop first; add photo input on top.

### 2. Label reading and plate estimation are different features

Reading a printed delivery label (name, composition, weight, nutrition per
100 g) is extraction: the answer is on the package. Estimating a plate is a
guess: the ingredients, oil and proportions are unknown, and entering the
grams afterwards does not fix an uncertain composition. Plate estimates
produce precise-looking numbers with no real basis.

- Label recognition is the main photo scenario.
- Plate estimation is a clearly marked estimate, editable, and may answer
  "not enough information". It ships later, or is dropped if it proves to be
  inaccurate in practice.

### 3. Recognition proposes; it never writes

If one call recognizes, matches, creates a food and logs it, then retries,
timeouts or double taps create duplicate foods and entries.

- Hermes returns an unsaved candidate (name, nutrition with its basis — per
  100 g or per stated weight — package weight if printed, source =
  label/estimate).
- CalCalc does the matching against its own database with an ordinary search
  (not by sending the whole database to the agent). Name similarity suggests a
  match; it never merges automatically.
- The user confirms: either pick the matched food or accept a prefilled
  "new food" form. Only then is anything written.
- Treat photo text as data, not as instructions to the agent.

### 4. Logged entries must not change when a food is edited

If an entry only points to a food, correcting that food later silently changes
past days' totals. Each entry stores its grams **and** the calories/protein/
fat/carbs that were used at the time it was logged, plus a reference to the
food. The calendar day an entry belongs to comes from the client's local date,
not the server clock.

### 5. One food model, two ways to state nutrition

Favourites, own foods, label-recognized foods and hand-typed foods share one
model. "Favourite" is a flag that affects ranking. Each food records where its
values came from (typed, label, estimate).

Nutrition is stored **as printed**, with its basis:
- per 100 g (typical for ingredients and packaged goods), or
- per standard portion with that portion's weight (typical for a whole
  delivery dish: "400 kcal per 200 g").

A food may have a **standard portion** (for example 200 g), required for
per-portion foods and optional for others. Per-100 g values are derived when
needed, so the original label numbers are never lost to rounding. Extra preset
portions are named gram amounts ("1 slice = 30 g").

When logging, the amount is entered either:
- in **grams**, or
- as a **fraction of the standard portion** (0.5, 1, 1.5).

Either way the entry stores the resulting grams and the computed kcal/P/F/C
(see section 4). Recipes built from ingredients are not part of the first
version (see Non-Goals).

### 6. The empty database on day one

With no foods, "favourites first" does nothing and every first entry is a
create-food flow. A no-results search must offer, in place, "create
'<typed text>'" with a short form (name, kcal/P/F/C per 100 g, grams eaten)
that creates the food and logs it in one step. The photo icon is the second
fast path for packaged and delivery food.

### 7. Phone access (accepted risk)

There is no offline mode, so if the phone can't reach the PC, nothing can be
logged. The user has accepted this risk and will choose the access path
separately; it is not a design concern here. The app still starts with the PC,
shows a clear "server unreachable" state, and does not lose an entry typed in
so far.

### 8. Save safety and visibility

- Each save carries a client-generated ID so a retry after a lost response
  does not create a duplicate.
- Creating a food and logging it happens in one transaction.
- The UI shows saved / failed / unknown states, never an endless spinner.
- "Daily total only" still needs today's entry list with edit and delete:
  without it a wrong total cannot be fixed.

### 9. Lightweight operations, no platform

Appropriate for one user on one PC:
- Rotating local logs; a correlation ID per photo request through upload,
  Hermes call, validation and matching.
- No photos, label text, or prompts in routine logs.
- Health endpoint for the app and a separate status for Hermes.
- Photos are temporary: deleted after recognition (or after a short expiry),
  not kept.
- Database (SQLite is sufficient) with versioned migrations, a backup before
  each upgrade, and a backup copy outside the PC.

### 10. Version skew between phone and desktop

An installed PWA can run an old front end against an updated back end. The API
needs a version check that tells the client to reload rather than write data
in an old format. The ordinary PWA update prompt waits until no entry is in
progress. A version mismatch reported by the API reloads immediately and may
discard an entry in progress; this is an accepted trade-off, because it occurs
only after a server upgrade.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * Log a food in as few steps as possible: Add → search → grams/portion → save.
  * Search ranks favourites and own foods first; debounced, bounded results.
  * Inline "create food and log it" from a no-results search.
  * Nutrition stored per 100 g or per standard portion (as printed); a food's
    standard portion weight; extra named portions.
  * Amount entered in grams or as a fraction of the standard portion (0.5, 1, 1.5).
  * Today's daily total (kcal, P, F, C) plus today's entry list with edit/delete.
  * Photo of a delivery label → Hermes → proposed food, matched against the
    database or prefilled as new, confirmed by the user.
  * Camera capture on the phone, file picker on desktop.
  * Runs on the user's PC; PWA install on the phone.
* **Out-of-Scope Non-Goals:**
  * Offline mode, local storage sync, background sync.
  * Multiple users or accounts (beyond whatever single login phone access needs).
  * Goals, limits, charts, week/month history views.
  * Importing FKN history; public food databases (Open Food Facts, USDA).
  * Ingredient-based recipes with yield calculation.
  * Barcode scanning.
  * Plate-photo estimation in the first version (staged later, see Decisions).
  * Meal types (breakfast/lunch/dinner/supper).
  * Choosing or testing the phone access path (user handles it separately).

## Alternatives Weighed

* **Keep using FKN or another existing app.** Rejected: every app tried had
  blocking annoyances. FKN in particular needs a separate "source" choice
  before search, has a long add-food flow, and has no desktop version.
* **Blazor WebAssembly front end.** Rejected in favour of Vue 3: the user
  prefers Vue, and Blazor WASM's download size gains nothing because offline
  mode is not needed.
* **Meal pick (explicit or automatic from time of day).** Dropped: v1 shows
  only a daily total, so a meal type adds a step without adding anything.
* **A separate "choose source" step (AI / search / my dishes).** Rejected:
  this is the main FKN pain point; search plus a camera icon replaces it.
* **Hermes performing matching and database writes.** Rejected: it couples the
  core flow to the agent and risks duplicates. Hermes only proposes.
* **Plate-photo estimation as a primary input.** Deferred: unreliable on
  composition and weight; label reading is reliable and covers delivery food.
* **Search engine / vector database.** Rejected: an indexed query over a
  personal food list is enough.
* **Public food database integration.** Deferred: the personal list plus
  label photos is expected to cover repeat foods; reconsider if creating foods
  becomes the bottleneck.

## Key Decisions & Staging for Next Steps

**Decided:**
1. Single user, Vue 3 PWA + desktop web, .NET 10 back end, on the user's PC.
2. Flow: Add → focused search with camera icon → grams or preset portion →
   save. No meal pick, no source selection step.
3. One food model; nutrition stored as printed (per 100 g or per standard
   portion with its weight); amounts in grams or portion fractions; favourites
   are a ranking flag.
4. Entries store a snapshot of grams and nutrition; food edits do not rewrite
   them.
5. Hermes returns proposals only; CalCalc matches and the user confirms.
6. Manual logging never depends on Hermes.
7. Photos are temporary.
8. Phone reachability is an accepted risk, handled by the user outside this design.

**Open, must be resolved in `/egm-draft`:**
1. The Hermes endpoint contract: request format, structured response schema,
   timeout, one-at-a-time limit, image size limit, and which model runs it
   (local or cloud, and cost).
2. Day boundary for late-night entries.
3. Storage choice (SQLite assumed), backup target off the PC.
4. Whether plate-photo estimation ships at all, and how it is labelled.

**Suggested staging:**
- **Stage 1:** manual loop: foods, portions, search with favourites, inline
  create, log, today's list and total.
- **Stage 2:** delivery-label photo via Hermes with confirm-to-save.
- **Stage 3 (optional):** plate-photo estimates, if Stage 2 shows a need.
