import type { Db } from '../db.ts';
import { computeNutrition } from './compute.ts';
import type { NutritionIngredient } from './compute.ts';
import { matchIngredients } from './match.ts';

export { computeNutrition, matchIngredients };
export type { Nutrients, Nutrition, NutritionIngredient } from './compute.ts';

type Row = NutritionIngredient & { recipeId: number; servings: number; unmatched: boolean };

export async function refreshNutrition(db: Db, recipeIds: number[]): Promise<number> {
  const { rows } = await db.query<Row>(
    `SELECT r.id AS "recipeId", r.servings, ri.quantity, ri.unit, ri.original, ri.optional,
            i.id IS NOT NULL AND i.nutrition_matched_at IS NULL AND NOT ri.optional AS unmatched,
            COALESCE(i.aisle, 'other') AS aisle, i.grams_per_each AS "gramsPerEach",
            CASE WHEN f.fdc_id IS NOT NULL THEN json_build_object(
              'kcal', f.kcal, 'proteinG', f.protein_g, 'fatG', f.fat_g, 'carbsG', f.carbs_g,
              'fiberG', f.fiber_g, 'sodiumMg', f.sodium_mg) END AS "per100g",
            COALESCE((SELECT json_agg(json_build_object('description', p.description, 'gramWeight', p.gram_weight)
                ORDER BY p.id)
              FROM usda_portions p WHERE p.fdc_id = f.fdc_id), '[]') AS portions
     FROM recipes r
     JOIN recipe_ingredients ri ON ri.recipe_id = r.id
     LEFT JOIN ingredients i ON i.id = ri.ingredient_id
     LEFT JOIN usda_foods f ON f.fdc_id = i.usda_fdc_id
     WHERE r.id = ANY($1::bigint[])
     ORDER BY r.id, ri.position, ri.id`,
    [recipeIds],
  );
  const recipes = Map.groupBy(rows, (row) => row.recipeId);
  const computed = recipeIds.map((id) => {
    const ingredients = recipes.get(id);
    if (!ingredients || ingredients.some((ingredient) => ingredient.unmatched)) return null;
    const nutrition = computeNutrition(ingredients, ingredients[0]!.servings);
    return nutrition.coverage > 0 ? JSON.stringify(nutrition) : null;
  });
  await db.query(
    `UPDATE recipes r SET nutrition = computed.nutrition::jsonb
     FROM unnest($1::bigint[], $2::text[]) AS computed(id, nutrition)
     WHERE r.id = computed.id`,
    [recipeIds, computed],
  );
  return computed.filter((nutrition) => nutrition !== null).length;
}

export async function updateRecipeNutrition(db: Db, recipeId: number): Promise<void> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT DISTINCT ingredient_id AS id FROM recipe_ingredients
     WHERE recipe_id = $1 AND ingredient_id IS NOT NULL AND NOT optional`,
    [recipeId],
  );
  const matched = await matchIngredients(db, rows.map((row) => row.id));
  const affected = await db.query<{ id: number }>(
    'SELECT DISTINCT recipe_id AS id FROM recipe_ingredients WHERE ingredient_id = ANY($1::bigint[])',
    [matched],
  );
  await refreshNutrition(db, [...new Set([recipeId, ...affected.rows.map((row) => row.id)])]);
}
