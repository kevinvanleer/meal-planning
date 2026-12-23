import { Hono } from 'hono';
import { z } from 'zod';
import { addDays, mondayOf, weekDates, weekdayIndex } from '../dates.ts';
import { lockHousehold, pool, tx } from '../db.ts';
import type { Db } from '../db.ts';
import { isShopped, onHandIngredientIds, syncGroceryLists } from '../grocery.ts';
import { dateSchema, fail, mondaySchema, readBody, readParam } from '../http.ts';
import type { AppEnv } from '../http.ts';
import { TAG_KINDS } from '../import/types.ts';
import { breaksCrockpotLimit, isSafeFor, pickRecipe, planWeek } from '../planner.ts';
import type { PlannerContext, TemplateSlot } from '../planner.ts';
import { listPlanningRecipes, listRecipes, ownsRecipe } from '../recipes.ts';
import type { RecipeSummary } from '../recipes.ts';
import { rankUseUpOptions } from '../useup.ts';
import type { Perishable, UseUpOption } from '../useup.ts';
import { listMembers } from './account.ts';

type MealRow = {
  id: number;
  date: string;
  recipeId: number | null;
  offReason: string | null;
  status: 'planned' | 'made' | 'deferred';
  notes: string | null;
  headcount: number | null;
};

type TemplateRow = {
  weekday: number;
  kind: 'free' | 'tag' | 'recipe' | 'off';
  tagKind: string | null;
  tagValue: string | null;
  recipeId: number | null;
  offReason: string | null;
};

const MEAL_COLUMNS = `id, date, recipe_id AS "recipeId", off_reason AS "offReason", status, notes, headcount`;
const TEMPLATE_COLUMNS = `weekday, kind, tag_kind AS "tagKind", tag_value AS "tagValue",
  recipe_id AS "recipeId", off_reason AS "offReason"`;

const recipeId = z.number().int().positive();
const offReason = z.string().trim().min(1).max(200);
const weekdaySchema = z.coerce.number().int().min(0).max(6);

const templateBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('free') }),
  z.object({
    kind: z.literal('tag'),
    tagKind: z.enum(TAG_KINDS),
    tagValue: z.string().trim().toLowerCase().min(1).max(100),
  }),
  z.object({ kind: z.literal('recipe'), recipeId }),
  z.object({ kind: z.literal('off'), offReason: offReason.nullable().default(null) }),
]);
const mealBody = z
  .object({
    recipeId: recipeId.optional(),
    offReason: offReason.optional(),
    status: z.enum(['planned', 'made', 'deferred']).optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    headcount: z.number().int().min(1).max(50).nullable().optional(),
  })
  .refine((body) => !(body.recipeId && body.offReason), 'set recipeId or offReason, not both');
const swapBody = z
  .object({ dateA: dateSchema, dateB: dateSchema })
  .refine((body) => body.dateA !== body.dateB, 'dates must differ');
const useUpChoice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), date: dateSchema }),
  z.object({ type: z.literal('replace'), date: dateSchema }),
  z.object({ type: z.literal('recipe'), date: dateSchema, recipeId }),
  z.object({ type: z.literal('carry_over') }),
]);

async function listMeals(db: Db, householdId: number, from: string, to: string): Promise<MealRow[]> {
  const { rows } = await db.query<MealRow>(
    `SELECT ${MEAL_COLUMNS} FROM meals
     WHERE household_id = $1 AND meal_type = 'dinner' AND date BETWEEN $2 AND $3 ORDER BY date`,
    [householdId, from, to],
  );
  return rows;
}

async function getMeal(db: Db, householdId: number, date: string): Promise<MealRow | undefined> {
  return (await listMeals(db, householdId, date, date))[0];
}

async function updateMeal(db: Db, meal: MealRow): Promise<void> {
  await db.query(
    `UPDATE meals SET date = $2, recipe_id = $3, off_reason = $4, status = $5, notes = $6, headcount = $7
     WHERE id = $1`,
    [meal.id, meal.date, meal.recipeId, meal.offReason, meal.status, meal.notes, meal.headcount],
  );
}

async function insertMeal(db: Db, householdId: number, meal: Omit<MealRow, 'id'>): Promise<void> {
  await db.query(
    `INSERT INTO meals (household_id, date, recipe_id, off_reason, status, notes, headcount)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [householdId, meal.date, meal.recipeId, meal.offReason, meal.status, meal.notes, meal.headcount],
  );
}

function presentMeal({ recipeId, ...meal }: MealRow, recipes: RecipeSummary[]) {
  return { ...meal, recipe: recipes.find((recipe) => recipe.id === recipeId) ?? null };
}

async function describeDays(householdId: number, dates: string[]) {
  const sorted = [...dates].sort();
  const [meals, recipes] = await Promise.all([
    listMeals(pool, householdId, sorted[0]!, sorted.at(-1)!),
    listRecipes(pool, householdId),
  ]);
  return dates.map((date) => {
    const meal = meals.find((candidate) => candidate.date === date);
    return { date, meal: meal ? presentMeal(meal, recipes) : null };
  });
}

async function describeWeek(householdId: number, monday: string) {
  return { weekStart: monday, days: await describeDays(householdId, weekDates(monday)) };
}

async function getTemplate(db: Db, householdId: number): Promise<TemplateRow[]> {
  const { rows } = await db.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM week_templates WHERE household_id = $1 AND meal_type = 'dinner'`,
    [householdId],
  );
  return Array.from(
    { length: 7 },
    (_, weekday) =>
      rows.find((row) => row.weekday === weekday) ?? {
        weekday,
        kind: 'free',
        tagKind: null,
        tagValue: null,
        recipeId: null,
        offReason: null,
      },
  );
}

async function loadPlannerContext(db: Db, householdId: number, monday: string): Promise<PlannerContext> {
  const previousWeek = await listMeals(db, householdId, addDays(monday, -7), addDays(monday, -1));
  return {
    recipes: await listPlanningRecipes(db, householdId),
    members: await listMembers(db, householdId),
    previousWeekRecipeIds: previousWeek.flatMap((meal) => meal.recipeId ?? []),
    onHandIngredientIds: await onHandIngredientIds(db, householdId, monday),
    rng: Math.random,
  };
}

async function loadUseUp(db: Db, householdId: number, date: string) {
  const monday = mondayOf(date);
  const weekMeals = await listMeals(db, householdId, monday, addDays(monday, 6));
  if (weekMeals.find((meal) => meal.date === date)?.status !== 'deferred') fail(409, 'meal_not_deferred');
  if (!(await isShopped(db, householdId, monday))) fail(409, 'week_not_shopped');
  const nextWeek = await listMeals(db, householdId, addDays(monday, 7), addDays(monday, 13));
  const recipes = await listPlanningRecipes(db, householdId);
  const members = await listMembers(db, householdId);
  const previousWeek = await listMeals(db, householdId, addDays(monday, -7), addDays(monday, -1));
  const eatenLastWeek = new Set(previousWeek.map((meal) => meal.recipeId));
  const cookedThisWeek = recipes.filter((recipe) =>
    weekMeals.some((meal) => meal.recipeId === recipe.id && meal.status !== 'deferred'),
  );
  const staples = await db.query<{ id: number }>(
    'SELECT ingredient_id AS id FROM pantry_staples WHERE household_id = $1',
    [householdId],
  );
  return rankUseUpOptions({
    deferredDate: date,
    weekMeals,
    nextWeekOccupiedDates: nextWeek.map((meal) => meal.date),
    recipes,
    suggestibleRecipeIds: recipes
      .filter(
        (recipe) =>
          recipe.active &&
          isSafeFor(recipe, members) &&
          !eatenLastWeek.has(recipe.id) &&
          !breaksCrockpotLimit(recipe, cookedThisWeek),
      )
      .map((recipe) => recipe.id),
    stapleIngredientIds: staples.rows.map((row) => row.id),
  });
}

async function setOnHand(db: Db, householdId: number, fromDate: string, items: Perishable[]): Promise<void> {
  await db.query(
    'DELETE FROM on_hand_items WHERE household_id = $1 AND from_meal_date = $2 AND used_at IS NULL',
    [householdId, fromDate],
  );
  await db.query(
    `INSERT INTO on_hand_items (household_id, ingredient_id, from_meal_date)
     SELECT $1, unnest($2::bigint[]), $3 ON CONFLICT DO NOTHING`,
    [householdId, items.map((item) => item.ingredientId), fromDate],
  );
}

async function markOnHandUsed(
  db: Db,
  householdId: number,
  cooked: { recipeId: number; date: string },
): Promise<void> {
  await db.query(
    `UPDATE on_hand_items SET used_at = now()
     WHERE household_id = $1 AND used_at IS NULL AND from_meal_date < $3 AND ingredient_id IN (
       SELECT ingredient_id FROM recipe_ingredients WHERE recipe_id = $2)`,
    [householdId, cooked.recipeId, cooked.date],
  );
}

async function recordStatusChange(db: Db, householdId: number, meal: Omit<MealRow, 'id'>): Promise<void> {
  if (meal.status === 'made' && meal.recipeId) {
    await markOnHandUsed(db, householdId, { recipeId: meal.recipeId, date: meal.date });
  }
  if (meal.status !== 'deferred') return setOnHand(db, householdId, meal.date, []);
  const monday = mondayOf(meal.date);
  if (!(await isShopped(db, householdId, monday))) return;
  const laterMeals = await listMeals(db, householdId, addDays(meal.date, 1), addDays(monday, 6));
  if (laterMeals.some((later) => later.recipeId && later.status === 'planned')) return;
  const { orphans } = await loadUseUp(db, householdId, meal.date);
  await setOnHand(db, householdId, meal.date, orphans);
}

const withNextWeek = (date: string) => [date, addDays(date, 7)];

async function applyUseUp(db: Db, householdId: number, date: string, option: UseUpOption): Promise<void> {
  const deferred = (await getMeal(db, householdId, date))!;
  if (option.type === 'move') {
    await updateMeal(db, { ...deferred, date: option.date, status: 'planned' });
  }
  if (option.type === 'replace') {
    const displaced = (await getMeal(db, householdId, option.date))!;
    await updateMeal(db, { ...displaced, date: option.displacedTo });
    await updateMeal(db, { ...deferred, date: option.date, status: 'planned' });
  }
  if (option.type === 'recipe') {
    const { recipeId, date: cookDate } = option;
    if (cookDate === date) await updateMeal(db, { ...deferred, recipeId, status: 'planned' });
    else {
      await insertMeal(db, householdId, {
        date: cookDate,
        recipeId,
        offReason: null,
        status: 'planned',
        notes: null,
        headcount: deferred.headcount,
      });
    }
  }
  await setOnHand(db, householdId, date, option.orphans);
}

export function planRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/template', async (c) => c.json({ days: await getTemplate(pool, c.get('householdId')) }));

  app.put('/template/:weekday', async (c) => {
    const weekday = readParam(c, 'weekday', weekdaySchema);
    const body = await readBody(c, templateBody);
    const householdId = c.get('householdId');
    if (body.kind === 'recipe' && !(await ownsRecipe(pool, householdId, body.recipeId))) {
      fail(404, 'recipe_not_found');
    }
    const { rows } = await pool.query<TemplateRow>(
      `INSERT INTO week_templates (household_id, weekday, kind, tag_kind, tag_value, recipe_id, off_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (household_id, weekday, meal_type) DO UPDATE SET
         kind = EXCLUDED.kind, tag_kind = EXCLUDED.tag_kind, tag_value = EXCLUDED.tag_value,
         recipe_id = EXCLUDED.recipe_id, off_reason = EXCLUDED.off_reason
       RETURNING ${TEMPLATE_COLUMNS}`,
      [
        householdId,
        weekday,
        body.kind,
        body.kind === 'tag' ? body.tagKind : null,
        body.kind === 'tag' ? body.tagValue : null,
        body.kind === 'recipe' ? body.recipeId : null,
        body.kind === 'off' ? body.offReason : null,
      ],
    );
    return c.json(rows[0]!);
  });

  app.get('/weeks/:monday', async (c) =>
    c.json(await describeWeek(c.get('householdId'), readParam(c, 'monday', mondaySchema))),
  );

  app.post('/weeks/:monday/generate', async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const slots = planWeek(await loadPlannerContext(client, householdId, monday), {
        monday,
        template: (await getTemplate(client, householdId)) as TemplateSlot[],
        existing: await listMeals(client, householdId, monday, addDays(monday, 6)),
      });
      for (const slot of slots) {
        await insertMeal(client, householdId, { ...slot, status: 'planned', notes: null, headcount: null });
      }
      await syncGroceryLists(client, householdId, [monday]);
    });
    return c.json(await describeWeek(householdId, monday));
  });

  app.put('/meals/:date', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const body = await readBody(c, mealBody);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      if (body.recipeId && !(await ownsRecipe(client, householdId, body.recipeId))) {
        fail(404, 'recipe_not_found');
      }
      const existing = await getMeal(client, householdId, date);
      if (!existing && !body.recipeId && !body.offReason) fail(400, 'recipe_or_off_reason_required');
      const kept = existing ?? {
        date,
        recipeId: null,
        offReason: null,
        status: 'planned' as const,
        notes: null,
        headcount: null,
      };
      const replacesDish =
        body.offReason !== undefined || (body.recipeId !== undefined && body.recipeId !== kept.recipeId);
      const meal = {
        ...kept,
        ...(body.recipeId && { recipeId: body.recipeId, offReason: null }),
        ...(body.offReason && { offReason: body.offReason, recipeId: null }),
        status: body.status ?? (replacesDish ? 'planned' : kept.status),
        notes: body.notes === undefined ? kept.notes : body.notes,
        headcount: body.headcount === undefined ? kept.headcount : body.headcount,
      };
      if (existing) await updateMeal(client, { ...meal, id: existing.id });
      else await insertMeal(client, householdId, meal);
      if (replacesDish || meal.status !== kept.status) await recordStatusChange(client, householdId, meal);
      await syncGroceryLists(client, householdId, withNextWeek(date));
    });
    return c.json((await describeDays(householdId, [date]))[0]!);
  });

  app.delete('/meals/:date', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rowCount } = await client.query(
        `DELETE FROM meals WHERE household_id = $1 AND date = $2 AND meal_type = 'dinner'`,
        [householdId, date],
      );
      if (rowCount === 0) fail(404, 'not_found');
      await syncGroceryLists(client, householdId, [date]);
    });
    return c.body(null, 204);
  });

  app.post('/meals/:date/repick', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const monday = mondayOf(date);
      const week = await listMeals(client, householdId, monday, addDays(monday, 6));
      const meal = week.find((candidate) => candidate.date === date);
      if (!meal) fail(404, 'not_found');
      const slot = (await getTemplate(client, householdId))[weekdayIndex(date)] as TemplateSlot;
      const picked = pickRecipe(await loadPlannerContext(client, householdId, monday), {
        date,
        slot: slot.kind === 'tag' ? slot : { kind: 'free' },
        weekRecipeIds: week.flatMap((other) => (other === meal ? [] : (other.recipeId ?? []))),
        excludeRecipeId: meal.recipeId ?? undefined,
      });
      if (!picked) fail(409, 'no_candidate');
      const repicked = { ...meal, recipeId: picked.id, offReason: null, status: 'planned' as const };
      await updateMeal(client, repicked);
      await recordStatusChange(client, householdId, repicked);
      await syncGroceryLists(client, householdId, withNextWeek(date));
    });
    return c.json((await describeDays(householdId, [date]))[0]!);
  });

  app.post('/meals/swap', async (c) => {
    const { dateA, dateB } = await readBody(c, swapBody);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rowCount } = await client.query(
        `UPDATE meals SET date = CASE WHEN date = $2::date THEN $3::date ELSE $2::date END
         WHERE household_id = $1 AND meal_type = 'dinner' AND date IN ($2::date, $3::date)`,
        [householdId, dateA, dateB],
      );
      if (rowCount === 0) fail(404, 'not_found');
      await syncGroceryLists(client, householdId, [dateA, dateB]);
    });
    return c.json({ days: await describeDays(householdId, [dateA, dateB]) });
  });

  app.get('/meals/:date/use-up', async (c) =>
    c.json(await loadUseUp(pool, c.get('householdId'), readParam(c, 'date', dateSchema))),
  );

  app.post('/meals/:date/use-up/apply', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const choice = await readBody(c, useUpChoice);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { options } = await loadUseUp(client, householdId, date);
      const option = options.find(
        (candidate) =>
          candidate.type === choice.type &&
          (choice.type === 'carry_over' || ('date' in candidate && candidate.date === choice.date)) &&
          (choice.type !== 'recipe' || ('recipeId' in candidate && candidate.recipeId === choice.recipeId)),
      );
      if (!option) fail(409, 'option_unavailable');
      await applyUseUp(client, householdId, date, option);
      await syncGroceryLists(client, householdId, withNextWeek(date));
    });
    return c.json(await describeWeek(householdId, mondayOf(date)));
  });

  return app;
}
