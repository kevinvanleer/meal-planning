import { addDays } from './dates.ts';
import type { Db } from './db.ts';
import { onHandIngredientIds } from './grocery.ts';
import type { MealType } from './import/types.ts';
import type { PlannerContext } from './planner.ts';
import { listPlanningRecipes } from './recipes.ts';
import { getHousehold, listMembers } from './routes/account.ts';

export type MealRow = {
  id: number;
  date: string;
  mealType: MealType;
  recipeId: number | null;
  sideRecipeIds: number[];
  offReason: string | null;
  status: 'planned' | 'made' | 'deferred';
  notes: string | null;
  headcount: number | null;
  auto: boolean;
  fromTemplate: boolean;
};

export type Slot = { date: string; mealType: MealType };

export type TemplateRow = {
  weekday: number;
  mealType: MealType;
  kind: 'free' | 'tag' | 'recipe' | 'off';
  tagKind: string | null;
  tagValue: string | null;
  recipeId: number | null;
  offReason: string | null;
};

const MEAL_COLUMNS = `id, date, meal_type AS "mealType", recipe_id AS "recipeId", off_reason AS "offReason", status, notes, headcount, auto, from_template AS "fromTemplate",
  COALESCE((SELECT json_agg(s.recipe_id ORDER BY s.position) FROM meal_sides s WHERE s.meal_id = meals.id), '[]') AS "sideRecipeIds"`;
export const TEMPLATE_COLUMNS = `weekday, meal_type AS "mealType", kind, tag_kind AS "tagKind", tag_value AS "tagValue",
  recipe_id AS "recipeId", off_reason AS "offReason"`;

export async function listMeals(db: Db, householdId: number, from: string, to: string): Promise<MealRow[]> {
  const { rows } = await db.query<MealRow>(
    `SELECT ${MEAL_COLUMNS} FROM meals
     WHERE household_id = $1 AND date BETWEEN $2 AND $3
     ORDER BY date, array_position(ARRAY['breakfast', 'lunch', 'dinner'], meal_type)`,
    [householdId, from, to],
  );
  return rows;
}

export async function getMeal(
  db: Db,
  householdId: number,
  { date, mealType }: Slot,
): Promise<MealRow | undefined> {
  return (await listMeals(db, householdId, date, date)).find((meal) => meal.mealType === mealType);
}

export type NewMeal = Omit<MealRow, 'id' | 'sideRecipeIds'>;

export async function insertMeal(db: Db, householdId: number, meal: NewMeal): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO meals (household_id, date, meal_type, recipe_id, off_reason, status, notes, headcount, auto, from_template)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      householdId,
      meal.date,
      meal.mealType,
      meal.recipeId,
      meal.offReason,
      meal.status,
      meal.notes,
      meal.headcount,
      meal.auto,
      meal.fromTemplate,
    ],
  );
  await db.query('DELETE FROM cleared_slots WHERE household_id = $1 AND date = $2 AND meal_type = $3', [
    householdId,
    meal.date,
    meal.mealType,
  ]);
  return rows[0]!.id;
}

export async function addSide(db: Db, mealId: number, sideId: number, { auto }: { auto: boolean }): Promise<void> {
  await db.query(
    `INSERT INTO meal_sides (meal_id, recipe_id, position, auto)
     SELECT $1, $2, COALESCE(max(position) + 1, 0), $3 FROM meal_sides WHERE meal_id = $1`,
    [mealId, sideId, auto],
  );
}

export async function listTemplateRows(db: Db, householdId: number): Promise<TemplateRow[]> {
  const { rows } = await db.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM week_templates WHERE household_id = $1`,
    [householdId],
  );
  return rows;
}

export function weekTemplate(rows: TemplateRow[], mealType: MealType): TemplateRow[] {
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

export async function loadPlannerContext(db: Db, householdId: number, monday: string): Promise<PlannerContext> {
  const planned = await db.query<{ recipeId: number; date: string }>(
    `SELECT DISTINCT ON (recipe_id) recipe_id AS "recipeId", date FROM meals
     WHERE household_id = $1 AND date NOT BETWEEN $2::date AND $2::date + 6 AND recipe_id IS NOT NULL
     ORDER BY recipe_id, abs(date_trunc('week', date)::date - $2::date), date`,
    [householdId, monday],
  );
  const { mealComponents, preferences } = await getHousehold(db, householdId);
  return {
    recipes: await listPlanningRecipes(db, householdId),
    members: await listMembers(db, householdId),
    nearestPlanned: Object.fromEntries(planned.rows.map((row) => [row.recipeId, row.date])),
    onHandIngredientIds: await onHandIngredientIds(db, householdId, monday),
    mealComponents,
    preferences,
    rng: Math.random,
  };
}
