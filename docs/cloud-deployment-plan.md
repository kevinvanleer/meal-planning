# Cumin: Production Plan (GCP)

Supersedes the earlier AWS plan (Lambda + Aurora + VPC). That plan deployed the single-family prototype; this one builds a multi-household product.

## Goal

Turn the `www/` prototype into an invite-only, multi-household meal planning app on Google Cloud.

## Product scope (v1)

- **Onboarding**: pick cuisines and dietary restrictions per household member; optional free-text taste description.
- **Recipes**: suggested recipes matching the household profile; import your own from links, screenshots, and PDFs.
- **Weekly plan**: generated plan (Monday to Sunday) with a grocery list. A household chooses which meals to plan (breakfast, lunch, dinner; dinner by default), and each recipe lists the meals it suits. Drag to rearrange, swap a slot for another suggestion, mark dates as non-cooking (date night, eating out, party).
- **Week template**: per weekday `free | pegged tag | pegged recipe | off`, plus per-date overrides. "Taco Tuesday" pegs a tag, not a recipe.
- **Ratings**: 1 to 5 per recipe per household; drives how often a recipe is picked. `active = false` means never again.
- **Meal status**: planned, made, deferred (carried over from the prototype).
- **Grocery list**: aggregated from structured ingredients; manual items; pantry staples excluded; shared live between phones; usable offline in the store; "shopped" lock so later plan edits show as a diff.
- **Use what you bought**: when a meal is skipped, recommend how to use its perishables.
- **Instacart**: "Shop" button sends the week's list.
- **Access**: invite-only. Paywall can be added later without schema change.

Out of scope for v1: snacks, per-meal servings, full pantry inventory, offline plan editing, public sign-up, billing.

## Principles

1. **AI runs at import time, once per recipe. Never in the planning path.** Plans, swaps, grocery lists, and use-what-you-bought are deterministic code and SQL.
2. **Parse before you prompt.** Links: schema.org `Recipe` JSON-LD first. PDFs: text layer first. An LLM is the fallback, not the default.
3. **Enrichment is typed questions** (yes/no, choice, score), so the answering model is swappable (Gemini structured output now; a classifier such as Jev later).
4. **Real recipes over generated ones.** Suggestions are real URLs found by an LLM with search grounding, then run through the normal import path. Pure generation is the fallback.
5. **Tenant is the household**, not the user.

## Architecture

```
Browser (PWA)
   │  Firebase Auth (Google sign-in) → ID token
   ▼
Cloud Run: one service, API + static frontend
   ├── Cloud SQL (PostgreSQL), via the built-in Cloud SQL connection, no VPC
   ├── Vertex AI Gemini (extraction, enrichment, recipe finding)
   ├── Secret Manager (Instacart key)
   └── Instacart Developer Platform API
```

- **Compute**: one Cloud Run service, scale to zero, request-based billing.
- **Database**: Cloud SQL for PostgreSQL, `db-f1-micro`, single zone.
- **Auth**: Firebase Authentication, Google sign-in. The API verifies the ID token and checks the email against an invite allowlist.
- **Frontend**: single-page PWA served by the same container. Service worker caches the app shell, the current week's plan, its recipes, and the grocery list.
- **IaC**: Terraform, `google` provider. The old AWS `terraform/` is discarded.
- **Local dev**: Dockerized Postgres.
- **Uploads**: screenshots and PDFs are posted to the API (10 MB limit) and passed to the model; nothing is stored.
- **Domain**: `cumin.kevinvanleer.com`, mapped to the Cloud Run service (CNAME to `ghs.googlehosted.com`). `cumin.com` is listed for sale at $495,000 and is not an option.

## Data model (PostgreSQL)

| Table | Purpose |
|-------|---------|
| `households` | Tenant. Default servings. |
| `users` | Firebase UID, email, `household_id`. |
| `invites` | Allowlisted emails, optional target household. |
| `members` | People who eat (not logins): name, dietary restrictions, `usually_eats`. |
| `ingredients` | Canonical ingredient catalog: name, aisle, `perishable`, allergen flags. Shared across households. |
| `recipes` | Per household: name, source URL, servings, instructions, prep steps, tips, rating, `active`, `complete_meal`. |
| `recipe_ingredients` | `recipe_id`, `ingredient_id`, quantity, unit, original text. |
| `recipe_tags` | Cuisine, protein, method (crockpot, grill), effort, diet tags, each with model confidence. |
| `import_cache` | Parsed and enriched recipe keyed by URL or content hash, shared across households. |
| `week_templates` | Per household, weekday and meal type: `free`, `tag`, `recipe`, or `off`. |
| `meals` | `household_id`, `date`, `meal_type` (default `dinner`), `recipe_id` or off reason, status, notes, headcount. Unique on `(household_id, date, meal_type)`. |
| `grocery_lists` | Per household and week: `shopped_at`. |
| `grocery_list_items` | Ingredient or manual item, quantity, unit, aisle, `checked`, `checked_by`, `checked_at`, source meal dates. |
| `pantry_staples` | Per household ingredients to leave off lists. |

Every household-owned table carries `household_id`; every query filters on it.

## Planner (no AI)

Fill each open slot by weighted random pick over the household's active recipes.

- **Hard constraints**: member dietary restrictions, week template pegs and off days, no repeat within the week, no repeat from the previous week, maximum 2 crockpot meals per week.
- **Soft weights**: rating, weeks since last cooked, variety of protein and cuisine across the week, bonus for using on-hand perishables.
- **Swap** re-runs the picker for one slot. **Rearrange** swaps two rows in a transaction.
- A meal needs a vegetable: a recipe is either `complete_meal` or gets paired with a side.

## Import pipeline

1. **Link**: fetch, parse JSON-LD `Recipe`. If absent, send page text to the LLM for extraction.
2. **PDF**: extract the text layer; LLM extraction on the text. No text layer: treat pages as images.
3. **Screenshot**: vision LLM extraction.
4. **Validate** the extraction against a schema; reject and surface to the user on failure.
5. **Normalize ingredients**: rule-based parse of quantity and unit; match to the canonical `ingredients` catalog, creating entries as needed.
6. **Enrich** with typed questions: cuisine, protein, method, effort, allergens, aisle, perishable. Low-confidence allergen answers are flagged "unverified" for the user to confirm.
7. **Cache** by URL or content hash.

Guardrails: per-household monthly import cap, upload size limit, imported text rendered as text only. Imported recipes stay private to the household and keep their source link.

## Grocery list

- Built by SQL aggregation over `recipe_ingredients` for the week's meals, scaled to headcount, minus pantry staples and on-hand items.
- **Check-off is first writer wins**: `UPDATE ... SET checked = true ... WHERE id = $1 AND checked = false`. Zero rows updated returns `409` with who already picked it; the client shows "already picked by …". A repeat by the same user is treated as success.
- **Live sharing**: clients poll every ~5 seconds while the list is visible, using an ETag.
- **Offline**: check-offs queue locally and replay on reconnect; replays get the same `409` treatment.
- Fallback if polling feels laggy: mirror the active week's check state to Firestore.

## Use what you bought

When a shopped meal is skipped:

1. Orphans = that meal's perishable ingredients not needed by another remaining meal this week.
2. Offer, ranked by total waste (including new orphans a change would create):
   - Move the skipped meal to an open night later in the week.
   - Replace a remaining meal whose ingredients keep or freeze; that meal rolls to next week.
   - A different recipe ranked by orphan overlap and fewest extra items.
3. At week end, orphans become a soft bonus in next week's picker and are subtracted from its grocery list.

## AI usage and models

| Task | When | Model |
|------|------|-------|
| Recipe extraction (no JSON-LD, PDF, screenshot) | Per import | Gemini Flash-Lite, escalate to Flash on validation failure |
| Enrichment (typed questions) | Per import | Gemini structured output; Jev as a later trial |
| Recipe finding (search grounding) | Per "suggest more" | Gemini Flash |
| Free-text taste to tags | Onboarding | Gemini Flash-Lite |

One provider behind one module. A fixture set of recipes from the prototype database is the regression check for any model change. Free hosted models are for development only.

## Cost (list prices checked 2026-12-23, us-central1)

| Item | Monthly |
|------|---------|
| Cloud SQL `db-f1-micro` | $7.67 |
| Cloud SQL storage, 10 GB SSD | $1.70 |
| Cloud SQL backups | under $1 |
| Cloud SQL public IPv4 | $0 to $7.30 (in-use rate not confirmed) |
| Cloud Run, Firebase Auth, Secret Manager, Artifact Registry | about $0 (free tiers) |
| Gemini (about 100 imports) | $0.50 to $2 |
| **Total** | **about $10 to $19** |

## Phases

1. **Foundation**: repo layout, Postgres schema and migrations, local Docker database, migrate prototype data in as the first household.
2. **Core API and planner**: households, recipes, week template, meals, planner, grocery aggregation, check-off, use-what-you-bought. All testable locally with no cloud and no AI.
3. **Frontend PWA**: plan view with drag and swap, recipe library, grocery list with polling and offline queue, onboarding.
4. **Import and AI**: JSON-LD parser, Gemini extraction and enrichment, recipe finder, fixture regression set.
5. **Auth and invites**: Firebase Auth, allowlist, household invites.
6. **Infrastructure and deploy**: Terraform for Cloud Run, Cloud SQL, Storage, Secret Manager, IAM; container build; deploy.
7. **Instacart**: send the week's list.

## Prerequisites

- [x] GCP project with billing enabled (`cumin-meals-6699`)
- [x] `gcloud` authenticated on the build machine
- [x] Firebase project linked to the GCP project, Google sign-in enabled
- [x] Instacart API key in Secret Manager, kept out of git
- [ ] CNAME `cumin` → `ghs.googlehosted.com.` on `kevinvanleer.com`

## Open items

- Jev trial against the fixture set once API access is granted.
- Whether the Instacart key is a development or production key (decides `INSTACART_BASE_URL`).
- Instacart developer terms and fees not yet reviewed.

## Operating it

- Deploy: `scripts/deploy.sh` (builds the image with Cloud Build, applies Terraform, enables Google sign-in on first run).
- Infrastructure only: `scripts/tf.sh plan -var image=<current image>`.
- Load the prototype's recipes and meals as the first household: `scripts/seed.sh`.
- Load USDA food data and compute missing recipe nutrition: `scripts/nutrition.sh` (run after the first deploy with nutrition; safe to repeat).
- Local development: `docker compose up -d`, then in `server/` run `npm run migrate` and `npm start` with `DATABASE_URL` and `DEV_AUTH_EMAIL` set; in `web/` run `npm run dev`.
- Tests: `npm test` in `server/` and in `web/`.
