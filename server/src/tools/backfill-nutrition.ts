import { fileURLToPath } from 'node:url';
import { pool } from '../db.ts';
import type { Db } from '../db.ts';
import { matchIngredients, refreshNutrition } from '../nutrition/index.ts';
import { MATCH_BATCH_SIZE } from '../nutrition/match.ts';

export async function backfillNutrition(db: Db) {
  const foods = await db.query('SELECT 1 FROM usda_foods LIMIT 1');
  if (foods.rowCount === 0) throw new Error('usda_foods is empty: run load-usda first');
  const unmatched = await db.query<{ id: number }>(
    'SELECT id FROM ingredients WHERE nutrition_matched_at IS NULL ORDER BY id',
  );
  const summary = { ingredientsMatched: 0, ingredientsFailed: 0, recipes: 0, recipesWithNutrition: 0 };
  const ids = unmatched.rows.map((row) => row.id);
  for (let start = 0; start < ids.length; start += MATCH_BATCH_SIZE) {
    const batch = ids.slice(start, start + MATCH_BATCH_SIZE);
    try {
      summary.ingredientsMatched += (await matchIngredients(db, batch)).length;
    } catch (error) {
      console.error(`batch failed: ${error instanceof Error ? error.message : error}`);
      summary.ingredientsFailed += batch.length;
    }
  }
  const recipes = await db.query<{ id: number }>('SELECT id FROM recipes ORDER BY id');
  summary.recipes = recipes.rows.length;
  summary.recipesWithNutrition = await refreshNutrition(db, recipes.rows.map((row) => row.id));
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const summary = await backfillNutrition(pool);
  console.log(JSON.stringify(summary));
  if (summary.ingredientsFailed > 0) process.exitCode = 1;
  await pool.end();
}
