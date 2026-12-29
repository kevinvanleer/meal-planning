import type { Db } from './db.ts';
import { PROVIDES } from './import/types.ts';
import type { Course, MealType, Method, ParsedIngredient, ParsedRecipe, Provides } from './import/types.ts';
import type { Nutrition } from './nutrition/compute.ts';
import type { PlanningRecipe } from './planner.ts';

export type RecipeSummary = {
  id: number;
  name: string;
  sourceUrl: string | null;
  servings: number;
  rating: number | null;
  active: boolean;
  completeMeal: boolean;
  mealTypes: MealType[];
  course: Course;
  provides: Provides[];
  shared: boolean;
  generated: boolean;
  filler: boolean;
  weekly: boolean;
  lastCooked: string | null;
  nutrition: Nutrition | null;
  tags: { kind: string; value: string; confidence: number | null; verified: boolean }[];
};

export type RecipeDetail = RecipeSummary & {
  instructions: string;
  prepSteps: string[];
  tips: string[];
  ingredients: {
    ingredientId: number | null;
    name: string;
    original: string;
    quantity: number | null;
    unit: string | null;
    optional: boolean;
    aisle: string;
    perishable: boolean;
    allergens: string[];
  }[];
};

const SUMMARY_COLUMNS = `
  r.id, r.name, r.source_url AS "sourceUrl", r.servings, r.rating, r.active, r.shared, r.generated, r.filler, r.weekly,
  r.complete_meal AS "completeMeal", r.meal_types AS "mealTypes", r.course, r.provides, r.nutrition,
  (SELECT max(m.date) FROM meals m
    WHERE (m.recipe_id = r.id OR EXISTS (
        SELECT 1 FROM meal_sides s WHERE s.meal_id = m.id AND s.recipe_id = r.id))
      AND (m.status = 'made' OR (m.status = 'planned' AND m.date < CURRENT_DATE))) AS "lastCooked",
  COALESCE((SELECT json_agg(json_build_object(
      'kind', t.kind, 'value', t.value, 'confidence', t.confidence, 'verified', t.verified)
      ORDER BY t.kind, t.value)
    FROM recipe_tags t WHERE t.recipe_id = r.id), '[]') AS tags`;

const INGREDIENTS_COLUMN = `
  COALESCE((SELECT json_agg(json_build_object(
      'ingredientId', ri.ingredient_id, 'name', COALESCE(i.name, ri.original), 'original', ri.original,
      'quantity', ri.quantity, 'unit', ri.unit, 'optional', ri.optional,
      'aisle', COALESCE(i.aisle, 'other'), 'perishable', COALESCE(i.perishable, false),
      'allergens', ri.allergens)
      ORDER BY ri.position, ri.id)
    FROM recipe_ingredients ri LEFT JOIN ingredients i ON i.id = ri.ingredient_id
    WHERE ri.recipe_id = r.id), '[]') AS ingredients`;

export async function listRecipes(db: Db, householdId: number): Promise<RecipeSummary[]> {
  const { rows } = await db.query<RecipeSummary>(
    `SELECT ${SUMMARY_COLUMNS} FROM recipes r WHERE r.household_id = $1 ORDER BY r.name`,
    [householdId],
  );
  return rows;
}

export async function getRecipe(db: Db, householdId: number, id: number): Promise<RecipeDetail | undefined> {
  const { rows } = await db.query<RecipeDetail>(
    `SELECT ${SUMMARY_COLUMNS}, r.instructions, r.prep_steps AS "prepSteps", r.tips, ${INGREDIENTS_COLUMN}
     FROM recipes r WHERE r.household_id = $1 AND r.id = $2`,
    [householdId, id],
  );
  return rows[0];
}

export async function listPlanningRecipes(db: Db, householdId: number): Promise<PlanningRecipe[]> {
  const { rows } = await db.query<PlanningRecipe>(
    `SELECT ${SUMMARY_COLUMNS}, ${INGREDIENTS_COLUMN}
     FROM recipes r WHERE r.household_id = $1 ORDER BY r.id`,
    [householdId],
  );
  return rows;
}

export type SharedRecipe = RecipeSummary & PlanningRecipe & { householdId: number };

export async function listSharedRecipes(db: Db, exceptHouseholdId: number): Promise<SharedRecipe[]> {
  const { rows } = await db.query<SharedRecipe>(
    `SELECT r.household_id AS "householdId", ${SUMMARY_COLUMNS}, ${INGREDIENTS_COLUMN}
     FROM recipes r WHERE r.shared AND r.household_id <> $1 ORDER BY r.id`,
    [exceptHouseholdId],
  );
  return rows;
}

export async function ownsRecipe(db: Db, householdId: number, id: number): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM recipes WHERE household_id = $1 AND id = $2', [
    householdId,
    id,
  ]);
  return rowCount === 1;
}

export async function ownsSide(db: Db, householdId: number, id: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM recipes WHERE household_id = $1 AND id = $2 AND course = 'side'`,
    [householdId, id],
  );
  return rowCount === 1;
}

const MAX_NAME_LENGTH = 200;
const MAX_SERVINGS = 1000;

const canonicalName = (ingredient: ParsedIngredient) =>
  ingredient.name.trim().toLowerCase().slice(0, MAX_NAME_LENGTH);

function plausibleServings(servings: number | null): number | null {
  if (servings === null) return null;
  const rounded = Math.max(1, Math.round(servings));
  return rounded <= MAX_SERVINGS ? rounded : null;
}

async function catalogIngredients(db: Db, ingredients: ParsedIngredient[]): Promise<Map<string, number>> {
  const named = ingredients.filter((ingredient) => canonicalName(ingredient) !== '');
  const names = named.map(canonicalName);
  await db.query(
    `INSERT INTO ingredients (name, aisle, perishable)
     SELECT * FROM unnest($1::text[], $2::text[], $3::boolean[]) AS found(name, aisle, perishable)
     ORDER BY name ON CONFLICT (name) DO NOTHING`,
    [names, named.map(({ aisle }) => aisle), named.map(({ perishable }) => perishable)],
  );
  const { rows } = await db.query<{ id: number; name: string }>(
    'SELECT id, name FROM ingredients WHERE name = ANY($1::text[])',
    [names],
  );
  return new Map(rows.map((row) => [row.name, row.id]));
}

export async function availableName(db: Db, householdId: number, name: string): Promise<string> {
  const { rows } = await db.query<{ name: string }>('SELECT name FROM recipes WHERE household_id = $1', [
    householdId,
  ]);
  const taken = new Set(rows.map((row) => row.name));
  let candidate = name;
  for (let suffix = 2; taken.has(candidate); suffix += 1) candidate = `${name} ${suffix}`;
  return candidate;
}

export async function saveRecipe(
  db: Db,
  householdId: number,
  parsed: ParsedRecipe,
  { shared = false, generated = false, filler = false, providesChecked = true } = {},
): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO recipes (household_id, name, source_url, servings, instructions, prep_steps, tips, provides, shared, generated, meal_types, course, provides_checked_at, filler)
     SELECT h.id, $2, $3, COALESCE($4::integer, h.default_servings), $5, $6, $7, $8, $9, $10, $11, $12,
            CASE WHEN $13::boolean THEN now() END, $14
     FROM households h WHERE h.id = $1
     RETURNING id`,
    [
      householdId,
      await availableName(db, householdId, parsed.name.trim().slice(0, MAX_NAME_LENGTH)),
      parsed.sourceUrl,
      plausibleServings(parsed.servings),
      parsed.instructions,
      JSON.stringify(parsed.prepSteps),
      JSON.stringify(parsed.tips),
      PROVIDES.filter((component) => parsed.provides.includes(component)),
      shared,
      generated,
      parsed.mealTypes,
      parsed.course,
      providesChecked,
      filler,
    ],
  );
  const recipeId = rows[0]!.id;
  await writeParts(db, recipeId, parsed);
  return recipeId;
}

export async function replaceRecipe(
  db: Db,
  householdId: number,
  recipeId: number,
  parsed: ParsedRecipe,
  method?: Method,
): Promise<boolean> {
  const { rows } = await db.query<{ name: string }>('SELECT name FROM recipes WHERE id = $1 AND household_id = $2 FOR UPDATE', [
    recipeId,
    householdId,
  ]);
  if (!rows[0]) return false;
  const wanted = parsed.name.trim().slice(0, MAX_NAME_LENGTH);
  await db.query(
    `UPDATE recipes SET name = $2, servings = COALESCE($3::integer, servings), instructions = $4, prep_steps = $5, tips = $6,
       provides = $7, provides_checked_at = now()
     WHERE id = $1`,
    [
      recipeId,
      wanted === rows[0].name ? wanted : await availableName(db, householdId, wanted),
      plausibleServings(parsed.servings),
      parsed.instructions,
      JSON.stringify(parsed.prepSteps),
      JSON.stringify(parsed.tips),
      PROVIDES.filter((component) => parsed.provides.includes(component)),
    ],
  );
  await db.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [recipeId]);
  await db.query('DELETE FROM recipe_tags WHERE recipe_id = $1 AND NOT verified', [recipeId]);
  await writeParts(db, recipeId, parsed);
  if (method) {
    await db.query(`DELETE FROM recipe_tags WHERE recipe_id = $1 AND kind = 'method'`, [recipeId]);
    await db.query(`INSERT INTO recipe_tags (recipe_id, kind, value, confidence) VALUES ($1, 'method', $2, 1)`, [recipeId, method]);
  }
  return true;
}

async function writeParts(db: Db, recipeId: number, parsed: ParsedRecipe): Promise<void> {
  const ingredientIds = await catalogIngredients(db, parsed.ingredients);
  for (const [position, ingredient] of parsed.ingredients.entries()) {
    await db.query(
      `INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, original, optional, position, allergens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        recipeId,
        ingredientIds.get(canonicalName(ingredient)) ?? null,
        ingredient.quantity,
        ingredient.unit,
        ingredient.original,
        ingredient.optional,
        position,
        ingredient.allergens,
      ],
    );
  }
  for (const tag of parsed.tags) {
    await db.query(
      `INSERT INTO recipe_tags (recipe_id, kind, value, confidence) VALUES ($1, $2, lower($3), $4)
       ON CONFLICT DO NOTHING`,
      [recipeId, tag.kind, tag.value, tag.confidence],
    );
  }
}
