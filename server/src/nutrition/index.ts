import type { Db } from '../db.ts';
import { computeNutrition } from './compute.ts';
import type { Nutrition, NutritionIngredient } from './compute.ts';
import { matchIngredients } from './match.ts';

export { computeNutrition, matchIngredients };
export type { Nutrients, Nutrition, NutritionIngredient } from './compute.ts';

export async function matchRecipeIngredients(db: Db, recipeId: number): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT DISTINCT ingredient_id AS id FROM recipe_ingredients
     WHERE recipe_id = $1 AND ingredient_id IS NOT NULL AND NOT optional`,
    [recipeId],
  );
  return matchIngredients(db, rows.map((row) => row.id));
}

export async function recipeNutrition(db: Db, recipeId: number): Promise<Nutrition | null> {
  const { rows } = await db.query<NutritionIngredient & { servings: number }>(
    `SELECT r.servings, ri.quantity, ri.unit, ri.original, ri.optional,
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
     WHERE r.id = $1
     ORDER BY ri.position, ri.id`,
    [recipeId],
  );
  return rows.length > 0 ? computeNutrition(rows, rows[0]!.servings) : null;
}
