import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { addDays, mondayOf, weekDates, weekdayIndex } from '../dates.ts';
import { lockHousehold, pool, tx } from '../db.ts';
import type { Db } from '../db.ts';
import { isShopped, onHandIngredientIds, syncGroceryLists } from '../grocery.ts';
import { dateSchema, fail, idSchema, mealTypeSchema, mondaySchema, readBody, readMealType, readParam } from '../http.ts';
import type { AppEnv } from '../http.ts';
import { TAG_KINDS } from '../import/types.ts';
import type { MealType, Provides } from '../import/types.ts';
import { MAX_SIDES, breaksCrockpotLimit, isSafeFor, missingComponents, pickRecipe, pickSides, planWeek } from '../planner.ts';
import type { PlannerContext, TemplateSlot } from '../planner.ts';
import { listPlanningRecipes, listRecipes, ownsRecipe, ownsSide } from '../recipes.ts';
import type { RecipeSummary } from '../recipes.ts';
import { isLaterSlot, rankUseUpOptions } from '../useup.ts';
import type { Perishable, UseUpOption } from '../useup.ts';
import { getHousehold, listMembers } from './account.ts';

type MealRow = {
  id: number;
  date: string;
  mealType: MealType;
  recipeId: number | null;
  sideRecipeIds: number[];
  offReason: string | null;
  status: 'planned' | 'made' | 'deferred';
  notes: string | null;
  headcount: number | null;
};

type Slot = { date: string; mealType: MealType };

type TemplateRow = {
  weekday: number;
  mealType: MealType;
  kind: 'free' | 'tag' | 'recipe' | 'off';
  tagKind: string | null;
  tagValue: string | null;
  recipeId: number | null;
  offReason: string | null;
};

const MEAL_COLUMNS = `id, date, meal_type AS "mealType", recipe_id AS "recipeId", off_reason AS "offReason", status, notes, headcount,
  COALESCE((SELECT json_agg(s.recipe_id ORDER BY s.position) FROM meal_sides s WHERE s.meal_id = meals.id), '[]') AS "sideRecipeIds"`;
const TEMPLATE_COLUMNS = `weekday, meal_type AS "mealType", kind, tag_kind AS "tagKind", tag_value AS "tagValue",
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
  .object({ dateA: dateSchema, dateB: dateSchema, mealType: mealTypeSchema })
  .refine((body) => body.dateA !== body.dateB, 'dates must differ');
const useUpChoice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), date: dateSchema }),
  z.object({ type: z.literal('replace'), date: dateSchema }),
  z.object({ type: z.literal('recipe'), date: dateSchema, recipeId }),
  z.object({ type: z.literal('side'), date: dateSchema, recipeId }),
  z.object({ type: z.literal('carry_over') }),
]);

async function listMeals(db: Db, householdId: number, from: string, to: string): Promise<MealRow[]> {
  const { rows } = await db.query<MealRow>(
    `SELECT ${MEAL_COLUMNS} FROM meals
     WHERE household_id = $1 AND date BETWEEN $2 AND $3
     ORDER BY date, array_position(ARRAY['breakfast', 'lunch', 'dinner'], meal_type)`,
    [householdId, from, to],
  );
  return rows;
}

async function getMeal(
  db: Db,
  householdId: number,
  { date, mealType }: Slot,
): Promise<MealRow | undefined> {
  return (await listMeals(db, householdId, date, date)).find((meal) => meal.mealType === mealType);
}

async function updateMeal(db: Db, meal: MealRow): Promise<void> {
  await db.query(
    `UPDATE meals SET date = $2, recipe_id = $3, off_reason = $4, status = $5, notes = $6, headcount = $7
     WHERE id = $1`,
    [meal.id, meal.date, meal.recipeId, meal.offReason, meal.status, meal.notes, meal.headcount],
  );
}

type NewMeal = Omit<MealRow, 'id' | 'sideRecipeIds'>;

async function insertMeal(db: Db, householdId: number, meal: NewMeal): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO meals (household_id, date, meal_type, recipe_id, off_reason, status, notes, headcount)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      householdId,
      meal.date,
      meal.mealType,
      meal.recipeId,
      meal.offReason,
      meal.status,
      meal.notes,
      meal.headcount,
    ],
  );
  return rows[0]!.id;
}

async function addSide(db: Db, mealId: number, sideId: number, { auto }: { auto: boolean }): Promise<void> {
  await db.query(
    `INSERT INTO meal_sides (meal_id, recipe_id, position, auto)
     SELECT $1, $2, COALESCE(max(position) + 1, 0), $3 FROM meal_sides WHERE meal_id = $1`,
    [mealId, sideId, auto],
  );
}

function presentMeal(
  { recipeId, sideRecipeIds, ...meal }: MealRow,
  recipes: RecipeSummary[],
  mealComponents: Provides[],
) {
  const recipeById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const recipe = recipeById.get(recipeId ?? -1) ?? null;
  const sides = sideRecipeIds.flatMap((id) => recipeById.get(id) ?? []);
  const missing = recipe ? missingComponents(mealComponents, [recipe, ...sides]) : [];
  return { ...meal, recipe, sides, missing };
}

async function describeDays(householdId: number, dates: string[]) {
  const sorted = [...dates].sort();
  const [meals, recipes, { mealComponents }] = await Promise.all([
    listMeals(pool, householdId, sorted[0]!, sorted.at(-1)!),
    listRecipes(pool, householdId),
    getHousehold(pool, householdId),
  ]);
  return dates.map((date) => {
    const planned = meals
      .filter((meal) => meal.date === date)
      .map((meal) => presentMeal(meal, recipes, mealComponents));
    return { date, meal: planned.find((meal) => meal.mealType === 'dinner') ?? null, meals: planned };
  });
}

async function describeWeek(householdId: number, monday: string) {
  return { weekStart: monday, days: await describeDays(householdId, weekDates(monday)) };
}

async function listTemplateRows(db: Db, householdId: number): Promise<TemplateRow[]> {
  const { rows } = await db.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM week_templates WHERE household_id = $1`,
    [householdId],
  );
  return rows;
}

function weekTemplate(rows: TemplateRow[], mealType: MealType): TemplateRow[] {
  return Array.from(
    { length: 7 },
    (_, weekday) =>
      rows.find((row) => row.weekday === weekday && row.mealType === mealType) ?? {
        weekday,
        mealType,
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
    mealComponents: (await getHousehold(db, householdId)).mealComponents,
    rng: Math.random,
  };
}

async function loadUseUp(db: Db, householdId: number, { date, mealType }: Slot) {
  const monday = mondayOf(date);
  const weekMeals = await listMeals(db, householdId, monday, addDays(monday, 6));
  const deferred = weekMeals.find((meal) => meal.date === date && meal.mealType === mealType);
  if (deferred?.status !== 'deferred') fail(409, 'meal_not_deferred');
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
    deferredMealType: mealType,
    weekMeals,
    nextWeekOccupiedDates: nextWeek.filter((meal) => meal.mealType === mealType).map((meal) => meal.date),
    recipes,
    suggestibleRecipeIds: recipes
      .filter(
        (recipe) =>
          recipe.active &&
          recipe.mealTypes.includes(mealType) &&
          isSafeFor(recipe, members) &&
          !eatenLastWeek.has(recipe.id) &&
          !breaksCrockpotLimit(recipe, cookedThisWeek),
      )
      .map((recipe) => recipe.id),
    stapleIngredientIds: staples.rows.map((row) => row.id),
  });
}

async function setOnHand(db: Db, householdId: number, from: Slot, items: Perishable[]): Promise<void> {
  await db.query(
    `DELETE FROM on_hand_items
     WHERE household_id = $1 AND from_meal_date = $2 AND from_meal_type = $3 AND used_at IS NULL`,
    [householdId, from.date, from.mealType],
  );
  await db.query(
    `INSERT INTO on_hand_items (household_id, ingredient_id, from_meal_date, from_meal_type)
     SELECT $1, unnest($2::bigint[]), $3, $4 ON CONFLICT DO NOTHING`,
    [householdId, items.map((item) => item.ingredientId), from.date, from.mealType],
  );
}

async function markOnHandUsed(
  db: Db,
  householdId: number,
  cooked: { recipeIds: number[]; date: string },
): Promise<void> {
  await db.query(
    `UPDATE on_hand_items SET used_at = now()
     WHERE household_id = $1 AND used_at IS NULL AND from_meal_date < $3 AND ingredient_id IN (
       SELECT ingredient_id FROM recipe_ingredients WHERE recipe_id = ANY($2::bigint[]))`,
    [householdId, cooked.recipeIds, cooked.date],
  );
}

async function recordStatusChange(db: Db, householdId: number, meal: Omit<MealRow, 'id'>): Promise<void> {
  if (meal.status === 'made' && meal.recipeId) {
    const recipeIds = [meal.recipeId, ...meal.sideRecipeIds];
    await markOnHandUsed(db, householdId, { recipeIds, date: meal.date });
  }
  if (meal.status !== 'deferred') return setOnHand(db, householdId, meal, []);
  const monday = mondayOf(meal.date);
  if (!(await isShopped(db, householdId, monday))) return;
  const restOfWeek = await listMeals(db, householdId, meal.date, addDays(monday, 6));
  if (restOfWeek.some((later) => isLaterSlot(later, meal) && later.recipeId && later.status === 'planned')) {
    return;
  }
  const { orphans } = await loadUseUp(db, householdId, meal);
  await setOnHand(db, householdId, meal, orphans);
}

const withNextWeek = (date: string) => [date, addDays(date, 7)];

async function applyUseUp(db: Db, householdId: number, slot: Slot, option: UseUpOption): Promise<void> {
  const { date, mealType } = slot;
  const deferred = (await getMeal(db, householdId, slot))!;
  if (option.type === 'move') {
    await updateMeal(db, { ...deferred, date: option.date, status: 'planned' });
  }
  if (option.type === 'replace') {
    const displaced = (await getMeal(db, householdId, { date: option.date, mealType }))!;
    await updateMeal(db, { ...displaced, date: option.displacedTo });
    await updateMeal(db, { ...deferred, date: option.date, status: 'planned' });
  }
  if (option.type === 'recipe') {
    const { recipeId, date: cookDate } = option;
    if (cookDate === date) await updateMeal(db, { ...deferred, recipeId, status: 'planned' });
    else {
      await insertMeal(db, householdId, {
        date: cookDate,
        mealType,
        recipeId,
        offReason: null,
        status: 'planned',
        notes: null,
        headcount: deferred.headcount,
      });
    }
  }
  if (option.type === 'side') {
    const planned = (await getMeal(db, householdId, { date: option.date, mealType }))!;
    await addSide(db, planned.id, option.recipeId, { auto: false });
  }
  await setOnHand(db, householdId, slot, option.orphans);
}

async function changeSides(c: Context<AppEnv>, change: (client: Db, meal: MealRow) => Promise<void>) {
  const slot = { date: readParam(c, 'date', dateSchema), mealType: readMealType(c) };
  const householdId = c.get('householdId');
  await tx(async (client) => {
    await lockHousehold(client, householdId);
    const meal = await getMeal(client, householdId, slot);
    if (!meal) fail(404, 'not_found');
    if (meal.recipeId === null) fail(409, 'meal_has_no_main');
    await change(client, meal);
    if (meal.status !== 'planned') {
      await recordStatusChange(client, householdId, (await getMeal(client, householdId, slot))!);
    }
    await syncGroceryLists(client, householdId, withNextWeek(slot.date));
  });
  return (await describeDays(householdId, [slot.date]))[0]!;
}

async function requireNewSide(db: Db, householdId: number, meal: MealRow, sideId: number): Promise<void> {
  if (!(await ownsSide(db, householdId, sideId))) fail(404, 'side_not_found');
  if ([meal.recipeId, ...meal.sideRecipeIds].includes(sideId)) fail(409, 'side_already_added');
}

export function planRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/template', async (c) =>
    c.json({ days: weekTemplate(await listTemplateRows(pool, c.get('householdId')), readMealType(c)) }),
  );

  app.put('/template/:weekday', async (c) => {
    const weekday = readParam(c, 'weekday', weekdaySchema);
    const mealType = readMealType(c);
    const body = await readBody(c, templateBody);
    const householdId = c.get('householdId');
    if (body.kind === 'recipe' && !(await ownsRecipe(pool, householdId, body.recipeId))) {
      fail(404, 'recipe_not_found');
    }
    const { rows } = await pool.query<TemplateRow>(
      `INSERT INTO week_templates
         (household_id, weekday, meal_type, kind, tag_kind, tag_value, recipe_id, off_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (household_id, weekday, meal_type) DO UPDATE SET
         kind = EXCLUDED.kind, tag_kind = EXCLUDED.tag_kind, tag_value = EXCLUDED.tag_value,
         recipe_id = EXCLUDED.recipe_id, off_reason = EXCLUDED.off_reason
       RETURNING ${TEMPLATE_COLUMNS}`,
      [
        householdId,
        weekday,
        mealType,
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
      const { mealTypes } = await getHousehold(client, householdId);
      const templateRows = await listTemplateRows(client, householdId);
      const slots = planWeek(await loadPlannerContext(client, householdId, monday), {
        monday,
        mealTypes,
        template: Object.fromEntries(
          mealTypes.map((mealType) => [mealType, weekTemplate(templateRows, mealType) as TemplateSlot[]]),
        ),
        existing: await listMeals(client, householdId, monday, addDays(monday, 6)),
      });
      for (const slot of slots) {
        const mealId = await insertMeal(client, householdId, { ...slot, status: 'planned', notes: null, headcount: null });
        for (const sideId of slot.sideRecipeIds) await addSide(client, mealId, sideId, { auto: true });
      }
      await syncGroceryLists(client, householdId, [monday]);
    });
    return c.json(await describeWeek(householdId, monday));
  });

  app.put('/meals/:date', async (c) => {
    const slot = { date: readParam(c, 'date', dateSchema), mealType: readMealType(c) };
    const body = await readBody(c, mealBody);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      if (body.recipeId && !(await ownsRecipe(client, householdId, body.recipeId))) {
        fail(404, 'recipe_not_found');
      }
      const existing = await getMeal(client, householdId, slot);
      if (!existing && !body.recipeId && !body.offReason) fail(400, 'recipe_or_off_reason_required');
      const kept = existing ?? {
        ...slot,
        recipeId: null,
        sideRecipeIds: [] as number[],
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
        ...(body.offReason && { offReason: body.offReason, recipeId: null, sideRecipeIds: [] }),
        status: body.status ?? (replacesDish ? 'planned' : kept.status),
        notes: body.notes === undefined ? kept.notes : body.notes,
        headcount: body.headcount === undefined ? kept.headcount : body.headcount,
      };
      if (existing) await updateMeal(client, { ...meal, id: existing.id });
      else await insertMeal(client, householdId, meal);
      if (existing && meal.recipeId === null) {
        await client.query('DELETE FROM meal_sides WHERE meal_id = $1', [existing.id]);
      }
      if (body.recipeId && meal.sideRecipeIds.includes(body.recipeId)) {
        await client.query('DELETE FROM meal_sides WHERE meal_id = $1 AND recipe_id = $2', [
          existing!.id,
          body.recipeId,
        ]);
      }
      if (replacesDish || meal.status !== kept.status) await recordStatusChange(client, householdId, meal);
      await syncGroceryLists(client, householdId, withNextWeek(slot.date));
    });
    return c.json((await describeDays(householdId, [slot.date]))[0]!);
  });

  app.delete('/meals/:date', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const mealType = readMealType(c);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rowCount } = await client.query(
        'DELETE FROM meals WHERE household_id = $1 AND date = $2 AND meal_type = $3',
        [householdId, date, mealType],
      );
      if (rowCount === 0) fail(404, 'not_found');
      await syncGroceryLists(client, householdId, [date]);
    });
    return c.body(null, 204);
  });

  app.post('/meals/:date/repick', async (c) => {
    const date = readParam(c, 'date', dateSchema);
    const mealType = readMealType(c);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const monday = mondayOf(date);
      const week = await listMeals(client, householdId, monday, addDays(monday, 6));
      const meal = week.find((candidate) => candidate.date === date && candidate.mealType === mealType);
      if (!meal) fail(404, 'not_found');
      const template = weekTemplate(await listTemplateRows(client, householdId), mealType);
      const slot = template[weekdayIndex(date)] as TemplateSlot;
      const context = await loadPlannerContext(client, householdId, monday);
      const picked = pickRecipe(context, {
        date,
        mealType,
        slot: slot.kind === 'tag' ? slot : { kind: 'free' },
        weekRecipeIds: week.flatMap((other) => (other === meal ? [] : (other.recipeId ?? []))),
        excludeRecipeId: meal.recipeId ?? undefined,
      });
      if (!picked) fail(409, 'no_candidate');
      const repicked = { ...meal, recipeId: picked.id, offReason: null, status: 'planned' as const };
      await updateMeal(client, repicked);
      await client.query('DELETE FROM meal_sides WHERE meal_id = $1 AND (auto OR recipe_id = $2)', [
        meal.id,
        picked.id,
      ]);
      const { sideRecipeIds } = (await getMeal(client, householdId, { date, mealType }))!;
      const keptSides = context.recipes.filter((recipe) => sideRecipeIds.includes(recipe.id));
      for (const side of pickSides(context, { date, mealType, main: picked, keptSides })) {
        await addSide(client, meal.id, side.id, { auto: true });
      }
      await recordStatusChange(client, householdId, repicked);
      await syncGroceryLists(client, householdId, withNextWeek(date));
    });
    return c.json((await describeDays(householdId, [date]))[0]!);
  });

  app.post('/meals/:date/sides', async (c) => {
    const body = await readBody(c, z.object({ recipeId }));
    const day = await changeSides(c, async (client, meal) => {
      await requireNewSide(client, c.get('householdId'), meal, body.recipeId);
      if (meal.sideRecipeIds.length >= MAX_SIDES) fail(409, 'side_limit_reached');
      await addSide(client, meal.id, body.recipeId, { auto: false });
    });
    return c.json(day, 201);
  });

  app.put('/meals/:date/sides/:recipeId', async (c) => {
    const replacedId = readParam(c, 'recipeId', idSchema);
    const body = await readBody(c, z.object({ recipeId }));
    const day = await changeSides(c, async (client, meal) => {
      if (!meal.sideRecipeIds.includes(replacedId)) fail(404, 'side_not_found');
      await requireNewSide(client, c.get('householdId'), meal, body.recipeId);
      await client.query(
        'UPDATE meal_sides SET recipe_id = $3, auto = false WHERE meal_id = $1 AND recipe_id = $2',
        [meal.id, replacedId, body.recipeId],
      );
    });
    return c.json(day);
  });

  app.delete('/meals/:date/sides/:recipeId', async (c) => {
    const removedId = readParam(c, 'recipeId', idSchema);
    const day = await changeSides(c, async (client, meal) => {
      if (!meal.sideRecipeIds.includes(removedId)) fail(404, 'side_not_found');
      await client.query('DELETE FROM meal_sides WHERE meal_id = $1 AND recipe_id = $2', [meal.id, removedId]);
    });
    return c.json(day);
  });

  app.post('/meals/swap', async (c) => {
    const { dateA, dateB, mealType } = await readBody(c, swapBody);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rowCount } = await client.query(
        `UPDATE meals SET date = CASE WHEN date = $2::date THEN $3::date ELSE $2::date END
         WHERE household_id = $1 AND meal_type = $4 AND date IN ($2::date, $3::date)`,
        [householdId, dateA, dateB, mealType],
      );
      if (rowCount === 0) fail(404, 'not_found');
      await syncGroceryLists(client, householdId, [dateA, dateB]);
    });
    return c.json({ days: await describeDays(householdId, [dateA, dateB]) });
  });

  app.get('/meals/:date/use-up', async (c) =>
    c.json(
      await loadUseUp(pool, c.get('householdId'), {
        date: readParam(c, 'date', dateSchema),
        mealType: readMealType(c),
      }),
    ),
  );

  app.post('/meals/:date/use-up/apply', async (c) => {
    const slot = { date: readParam(c, 'date', dateSchema), mealType: readMealType(c) };
    const choice = await readBody(c, useUpChoice);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { options } = await loadUseUp(client, householdId, slot);
      const option = options.find(
        (candidate) =>
          candidate.type === choice.type &&
          (choice.type === 'carry_over' || ('date' in candidate && candidate.date === choice.date)) &&
          (!('recipeId' in choice) || ('recipeId' in candidate && candidate.recipeId === choice.recipeId)),
      );
      if (!option) fail(409, 'option_unavailable');
      await applyUseUp(client, householdId, slot, option);
      await syncGroceryLists(client, householdId, withNextWeek(slot.date));
    });
    return c.json(await describeWeek(householdId, mondayOf(slot.date)));
  });

  return app;
}
