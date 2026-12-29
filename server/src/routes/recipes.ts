import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { lockHousehold, pool, tx } from '../db.ts';
import { syncGroceryLists, syncUpcomingLists } from '../grocery.ts';
import { callImporter, fail, idSchema, mealTypesSchema, providesSchema, readBody, readParam } from '../http.ts';
import type { AppEnv } from '../http.ts';
import { reserveImport } from '../importCap.ts';
import { COURSES, METHODS, TAG_KINDS } from '../import/types.ts';
import type { BaseRecipe, HouseholdProfile, Importer, MealType, ParsedRecipe, RawRecipe } from '../import/types.ts';
import { updateRecipeNutrition } from '../nutrition/index.ts';
import { getRecipe, listRecipes, ownsRecipe, replaceRecipe, saveRecipe } from '../recipes.ts';
import type { RecipeDetail } from '../recipes.ts';
import { copyRecipe, listSharedWith, recipeIdentity } from '../sharedRecipes.ts';
import { getHousehold, listMembers } from './account.ts';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
const TRACKING_PARAMETER = /^(utm_.*|fbclid|gclid)$/;
const UNIQUE_VIOLATION = '23505';
const MEAL_TYPES_BEFORE_ENRICHMENT: MealType[] = ['dinner'];

type CachedRecipe = Omit<ParsedRecipe, 'mealTypes' | 'course' | 'provides'> &
  Partial<Pick<ParsedRecipe, 'mealTypes' | 'course' | 'provides'>>;

const recipeName = z.string().trim().min(1).max(200);
const tagSchema = z.object({
  kind: z.enum(TAG_KINDS),
  value: z.string().trim().toLowerCase().min(1).max(100),
});
const recipeCreate = z.object({
  name: recipeName,
  servings: z.number().int().min(1).max(100),
  instructions: z.string().max(50_000).default(''),
  ingredientLines: z.array(z.string().trim().min(1).max(500)).min(1).max(100),
  course: z.enum(COURSES).optional(),
});
const recipeEdit = recipeCreate.omit({ course: true }).extend({
  prepSteps: z.array(z.string().trim().min(1).max(2000)).max(50).default([]),
  tips: z.array(z.string().trim().min(1).max(2000)).max(50).default([]),
  method: z.enum(METHODS).optional(),
});
const draftSave = z.object({ version: z.string().length(32), replaceRecipeId: idSchema.optional() });
const recipePatch = z.object({
  name: recipeName.optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  active: z.boolean().optional(),
  completeMeal: z.boolean().optional(),
  shared: z.boolean().optional(),
  weekly: z.boolean().optional(),
  mealTypes: mealTypesSchema.optional(),
  course: z.enum(COURSES).optional(),
  provides: providesSchema.optional(),
  verifyTag: tagSchema.optional(),
  removeTag: tagSchema.optional(),
  householdOk: z.boolean().optional(),
});
const importUrl = z.object({ url: z.url({ protocol: /^https?$/ }).max(2000) });
const generateRequest = z.object({
  request: z.string().trim().min(1).max(500),
  course: z.enum(COURSES).optional(),
});
const draftStart = generateRequest.extend({ fromRecipeId: idSchema.optional() });
const draftAmend = z.object({ request: z.string().trim().min(1).max(500), override: z.boolean().optional() });
const DRAFTS_PER_DAY = 20;
const AMENDMENTS_PER_DRAFT = 10;

const suggestionRequest = z.object({ count: z.number().int().min(1).max(10).default(5) });

const baseOf = ({ name, ingredients, instructions }: RecipeDetail): BaseRecipe => ({
  name,
  ingredientLines: ingredients.map((ingredient) => ingredient.original),
  instructions,
});

const words = (text: string) => text.toLowerCase().match(/[a-z]{3,}/g) ?? [];

async function recipesNamedIn(householdId: number, request: string, fromRecipeId?: number): Promise<BaseRecipe[]> {
  if (fromRecipeId) {
    const recipe = await getRecipe(pool, householdId, fromRecipeId);
    if (!recipe) fail(404, 'not_found');
    return [baseOf(recipe)];
  }
  const asked = new Set(words(request));
  const named = (await listRecipes(pool, householdId))
    .filter((recipe) => {
      const name = words(recipe.name);
      return name.length >= 2 && name.every((word) => asked.has(word));
    })
    .slice(0, 2);
  const found = await Promise.all(named.map((recipe) => getRecipe(pool, householdId, recipe.id)));
  return found.filter((recipe) => recipe !== undefined).map(baseOf);
}

type Draft = { id: number; recipe: RawRecipe; amendments: number; override: boolean; version: string };

const presentDraft = ({ id, recipe, amendments, version }: Omit<Draft, 'override'>, note: string | null = null) => ({
  id,
  recipe,
  version,
  note,
  amendmentsLeft: AMENDMENTS_PER_DRAFT - amendments,
});

async function storeDraft(id: number, recipe: RawRecipe): Promise<string> {
  const { rows } = await pool.query<{ version: string }>(
    'UPDATE recipe_drafts SET recipe = $2 WHERE id = $1 RETURNING md5(recipe::text) AS version',
    [id, JSON.stringify(recipe)],
  );
  if (!rows[0]) fail(404, 'not_found');
  return rows[0].version;
}

async function loadDraft(householdId: number, id: number): Promise<Draft> {
  const { rows } = await pool.query<Draft>(
    'SELECT id, recipe, amendments, override, md5(recipe::text) AS version FROM recipe_drafts WHERE household_id = $1 AND id = $2',
    [householdId, id],
  );
  if (!rows[0]) fail(404, 'not_found');
  return rows[0];
}

export function normalizeUrl(input: string): string {
  const url = new URL(input);
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMETER.test(name)) url.searchParams.delete(name);
  }
  return url.href;
}

async function presentSaved(householdId: number, recipeId: number) {
  try {
    await updateRecipeNutrition(pool, recipeId);
  } catch (error) {
    console.error(error);
  }
  return getRecipe(pool, householdId, recipeId);
}

async function importRecipe(
  householdId: number,
  source: { kind: 'url' | 'file'; cacheKey: string; load: () => Promise<ParsedRecipe> },
) {
  const logId = await reserveImport(householdId, source.kind);
  const cached = await pool.query<{ payload: CachedRecipe }>('SELECT payload FROM import_cache WHERE key = $1', [
    source.cacheKey,
  ]);
  const hit = cached.rows[0]?.payload;
  const parsed: ParsedRecipe = hit
    ? {
        mealTypes: MEAL_TYPES_BEFORE_ENRICHMENT,
        course: 'main',
        provides: hit.completeMeal ? ['veg'] : [],
        ...hit,
      }
    : await callImporter(source.load);
  const recipeId = await tx(async (client) => {
    await lockHousehold(client, householdId);
    await client.query('UPDATE import_log SET used_llm = $2 WHERE id = $1', [logId, !hit && parsed.usedLlm]);
    await client.query('INSERT INTO import_cache (key, payload) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [
      source.cacheKey,
      JSON.stringify(parsed),
    ]);
    return saveRecipe(client, householdId, parsed, {
      shared: source.kind === 'url',
      providesChecked: !hit || hit.provides !== undefined,
    });
  });
  return presentSaved(householdId, recipeId);
}

export async function loadProfile(householdId: number): Promise<HouseholdProfile> {
  const [household, members, recipes] = await Promise.all([
    getHousehold(pool, householdId),
    listMembers(pool, householdId),
    listRecipes(pool, householdId),
  ]);
  return {
    cuisines: household.cuisines,
    restrictions: [...new Set(members.flatMap((member) => member.restrictions))],
    tasteText: household.tasteText,
    excludeNames: recipes.map((recipe) => recipe.name),
    defaultServings: household.defaultServings,
    mealComponents: household.mealComponents,
    preferences: household.preferences,
  };
}

export function recipeRoutes(importer: Importer) {
  const app = new Hono<AppEnv>();

  app.get('/recipes', async (c) => c.json({ recipes: await listRecipes(pool, c.get('householdId')) }));

  app.get('/recipes/shared', async (c) => {
    const householdId = c.get('householdId');
    const [household, members, ownRecipes] = await Promise.all([
      getHousehold(pool, householdId),
      listMembers(pool, householdId),
      listRecipes(pool, householdId),
    ]);
    const { cuisines } = household;
    return c.json({ recipes: await listSharedWith(pool, { householdId, members, cuisines, ownRecipes }) });
  });

  app.post('/recipes/shared/:id/add', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const householdId = c.get('householdId');
    const copyId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rows } = await client.query<{ id: number; name: string; sourceUrl: string | null }>(
        `SELECT id, name, source_url AS "sourceUrl" FROM recipes
         WHERE id = $1 AND shared AND household_id <> $2 FOR SHARE`,
        [id, householdId],
      );
      const source = rows[0];
      if (!source) fail(404, 'not_found');
      const owned = (await listRecipes(client, householdId)).map(recipeIdentity);
      if (owned.includes(recipeIdentity(source))) fail(409, 'already_added');
      return copyRecipe(client, householdId, source);
    });
    return c.json(await presentSaved(householdId, copyId), 201);
  });

  app.get('/recipes/:id', async (c) => {
    const recipe = await getRecipe(pool, c.get('householdId'), readParam(c, 'id', idSchema));
    if (!recipe) fail(404, 'not_found');
    return c.json(recipe);
  });

  app.post('/recipes', async (c) => {
    const body = await readBody(c, recipeCreate);
    const householdId = c.get('householdId');
    await reserveImport(householdId, 'manual');
    const enriched = await callImporter(() =>
      importer.enrich({ ...body, sourceUrl: null, prepSteps: [], tips: [] }),
    );
    const recipeId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      return saveRecipe(client, householdId, { ...enriched, name: body.name, servings: body.servings });
    });
    return c.json(await presentSaved(householdId, recipeId), 201);
  });

  app.post('/recipes/generate', async (c) => {
    const { request, course } = await readBody(c, generateRequest);
    const householdId = c.get('householdId');
    const profile = await loadProfile(householdId);
    await reserveImport(householdId, 'generated');
    const written = await callImporter(() => importer.generateRecipe(request, profile, course));
    const recipeId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      const recipe = { ...written, sourceUrl: null, course: course ?? written.course };
      return saveRecipe(client, householdId, recipe, { shared: true, generated: true });
    });
    return c.json(await presentSaved(householdId, recipeId), 201);
  });

  app.post('/recipes/drafts', async (c) => {
    const { request, fromRecipeId, ...body } = await readBody(c, draftStart);
    const householdId = c.get('householdId');
    const basedOn = await recipesNamedIn(householdId, request, fromRecipeId);
    const course = body.course ?? (fromRecipeId ? (await getRecipe(pool, householdId, fromRecipeId))?.course : undefined);
    const draftId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      await client.query(`DELETE FROM recipe_drafts WHERE household_id = $1 AND created_at < now() - interval '7 days'`, [householdId]);
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO recipe_drafts (household_id, recipe, course)
         SELECT $1, '{}', $2
         WHERE (SELECT count(*) FROM recipe_drafts d
                WHERE d.household_id = $1 AND d.created_at > now() - interval '1 day') < $3
         RETURNING id`,
        [householdId, course ?? null, DRAFTS_PER_DAY],
      );
      if (!rows[0]) fail(429, 'draft_cap_reached');
      return rows[0].id;
    });
    const profile = await loadProfile(householdId);
    const { recipe, note } = await callImporter(() => importer.draftRecipe(request, profile, course, { basedOn }));
    const version = await storeDraft(draftId, recipe);
    return c.json(presentDraft({ id: draftId, recipe, amendments: 0, version }, note), 201);
  });

  app.get('/recipes/drafts/:id', async (c) => {
    const draft = await loadDraft(c.get('householdId'), readParam(c, 'id', idSchema));
    if (!draft.recipe.name) fail(404, 'not_found');
    return c.json(presentDraft(draft));
  });

  app.post('/recipes/drafts/:id/amend', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const { request, override = false } = await readBody(c, draftAmend);
    const householdId = c.get('householdId');
    const draft = await loadDraft(householdId, id);
    if (!draft.recipe.name) fail(404, 'not_found');
    const reserved = await pool.query(
      'UPDATE recipe_drafts SET amendments = amendments + 1, override = override OR $4 WHERE household_id = $1 AND id = $2 AND amendments < $3',
      [householdId, id, AMENDMENTS_PER_DRAFT, override],
    );
    if (reserved.rowCount === 0) fail(409, 'draft_limit_reached');
    const profile = await loadProfile(householdId);
    const { recipe, note } = await callImporter(() =>
      importer.draftRecipe(request, profile, draft.recipe.course, {
        current: draft.recipe,
        basedOn: [],
        override: draft.override || override,
      }),
    );
    const version = await storeDraft(id, recipe);
    return c.json(presentDraft({ id, recipe, amendments: draft.amendments + 1, version }, note));
  });

  app.post('/recipes/drafts/:id/save', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const { version, replaceRecipeId } = await readBody(c, draftSave);
    const householdId = c.get('householdId');
    const draft = await loadDraft(householdId, id);
    if (!draft.recipe.name) fail(404, 'not_found');
    if (draft.version !== version) fail(409, 'draft_changed');
    if (replaceRecipeId && !(await ownsRecipe(pool, householdId, replaceRecipeId))) fail(404, 'not_found');
    await reserveImport(householdId, 'generated');
    const enriched = await callImporter(() => importer.enrich(draft.recipe));
    const recipeId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      const claimed = await client.query(
        'DELETE FROM recipe_drafts WHERE household_id = $1 AND id = $2 AND md5(recipe::text) = $3',
        [householdId, id, version],
      );
      if (claimed.rowCount === 0) {
        const left = await client.query('SELECT 1 FROM recipe_drafts WHERE household_id = $1 AND id = $2', [householdId, id]);
        fail(left.rowCount === 0 ? 404 : 409, left.rowCount === 0 ? 'not_found' : 'draft_changed');
      }
      if (replaceRecipeId) {
        if (!(await replaceRecipe(client, householdId, replaceRecipeId, enriched))) fail(404, 'not_found');
        await syncUpcomingLists(client, householdId);
        return replaceRecipeId;
      }
      const recipe = { ...enriched, sourceUrl: null, course: draft.recipe.course ?? enriched.course };
      return saveRecipe(client, householdId, recipe, { shared: true, generated: true });
    });
    return c.json(await presentSaved(householdId, recipeId), 201);
  });

  app.put('/recipes/:id', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const { method, ...body } = await readBody(c, recipeEdit);
    const householdId = c.get('householdId');
    if (!(await ownsRecipe(pool, householdId, id))) fail(404, 'not_found');
    const enriched = await callImporter(() => importer.enrich({ ...body, sourceUrl: null }));
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const edited = { ...enriched, name: body.name, servings: body.servings };
      if (!(await replaceRecipe(client, householdId, id, edited, method))) fail(404, 'not_found');
      await syncUpcomingLists(client, householdId);
    });
    return c.json(await presentSaved(householdId, id));
  });

  app.patch('/recipes/:id', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const { rating, verifyTag, removeTag, householdOk, ...body } = await readBody(c, recipePatch);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      const { rowCount } = await client
        .query(
          `UPDATE recipes SET name = COALESCE($3, name), active = COALESCE($4, active),
             provides = COALESCE($11, CASE
               WHEN $5 THEN array_append(array_remove(provides, 'veg'), 'veg')
               WHEN NOT $5 THEN array_remove(provides, 'veg')
               ELSE provides END),
             provides_checked_at = CASE WHEN $11::text[] IS NULL THEN provides_checked_at ELSE now() END,
             rating = CASE WHEN $6::boolean THEN $7::integer ELSE rating END,
             shared = COALESCE($8, shared), meal_types = COALESCE($9, meal_types),
             course = COALESCE($10, course), weekly = COALESCE($12, weekly)
           WHERE id = $1 AND household_id = $2`,
          [
            id,
            householdId,
            body.name,
            body.active,
            body.completeMeal,
            rating !== undefined,
            rating,
            body.shared,
            body.mealTypes,
            body.course,
            body.provides,
            body.weekly,
          ],
        )
        .catch((error: { code?: string }) => {
          if (error.code === UNIQUE_VIOLATION) fail(409, 'name_taken');
          throw error;
        });
      if (rowCount === 0) fail(404, 'not_found');
      if (verifyTag) {
        const verified = await client.query(
          'UPDATE recipe_tags SET verified = true WHERE recipe_id = $1 AND kind = $2 AND value = $3',
          [id, verifyTag.kind, verifyTag.value],
        );
        if (verified.rowCount === 0) fail(404, 'tag_not_found');
      }
      if (removeTag) {
        await client.query('DELETE FROM recipe_tags WHERE recipe_id = $1 AND kind = $2 AND value = $3', [
          id,
          removeTag.kind,
          removeTag.value,
        ]);
      }
      if (householdOk === true) {
        await client.query(
          `INSERT INTO recipe_tags (recipe_id, kind, value, verified) VALUES ($1, 'diet', 'household_ok', true)
           ON CONFLICT (recipe_id, kind, value) DO UPDATE SET verified = true`,
          [id],
        );
      }
      if (householdOk === false) {
        await client.query(
          `DELETE FROM recipe_tags WHERE recipe_id = $1 AND kind = 'diet' AND value = 'household_ok'`,
          [id],
        );
      }
    });
    return c.json(await getRecipe(pool, householdId, id));
  });

  app.delete('/recipes/:id', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      if (!(await ownsRecipe(client, householdId, id))) fail(404, 'not_found');
      const removedMeals = await client.query<{ date: string }>(
        `DELETE FROM meals WHERE recipe_id = $1 AND household_id = $2 AND status <> 'made' RETURNING date`,
        [id, householdId],
      );
      await client.query('DELETE FROM meal_sides s USING meals m WHERE m.id = s.meal_id AND m.recipe_id = $1', [id]);
      const servedAsSide = await client.query<{ date: string }>(
        'SELECT m.date FROM meals m JOIN meal_sides s ON s.meal_id = m.id WHERE s.recipe_id = $1',
        [id],
      );
      await client.query('DELETE FROM recipes WHERE id = $1 AND household_id = $2', [id, householdId]);
      const mealDates = [...removedMeals.rows, ...servedAsSide.rows].map((meal) => meal.date);
      await syncGroceryLists(client, householdId, mealDates);
    });
    return c.body(null, 204);
  });

  app.post('/imports/url', async (c) => {
    const url = normalizeUrl((await readBody(c, importUrl)).url);
    const recipe = await importRecipe(c.get('householdId'), {
      kind: 'url',
      cacheKey: url,
      load: () => importer.importFromUrl(url),
    });
    return c.json(recipe, 201);
  });

  app.post(
    '/imports/file',
    bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError: () => fail(413, 'file_too_large') }),
    async (c) => {
      const mimeType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!UPLOAD_TYPES.includes(mimeType)) fail(415, 'unsupported_file_type', { allowed: UPLOAD_TYPES });
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (bytes.length === 0) fail(400, 'empty_file');
      const recipe = await importRecipe(c.get('householdId'), {
        kind: 'file',
        cacheKey: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        load: () => importer.importFromFile(bytes, mimeType),
      });
      return c.json(recipe, 201);
    },
  );

  app.post('/suggestions', async (c) => {
    const { count } = await readBody(c, suggestionRequest);
    const householdId = c.get('householdId');
    const profile = await loadProfile(householdId);
    await reserveImport(householdId, 'suggest');
    const candidates = await callImporter(() => importer.findRecipes(profile, count));
    return c.json({ candidates });
  });

  return app;
}
