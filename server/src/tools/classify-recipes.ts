import { fileURLToPath } from 'node:url';
import { pool } from '../db.ts';
import type { Db } from '../db.ts';
import { importer as realImporter } from '../import/index.ts';
import type { ClassifyInput, Importer } from '../import/types.ts';

const BATCH_SIZE = 10;

export async function classifyRecipes(db: Db, importer: Pick<Importer, 'classify'>) {
  const { rows } = await db.query<ClassifyInput & { id: number }>(
    `SELECT r.id, r.name,
            COALESCE((SELECT json_agg(ri.original ORDER BY ri.position, ri.id)
              FROM recipe_ingredients ri WHERE ri.recipe_id = r.id), '[]') AS ingredients
     FROM recipes r WHERE r.provides_checked_at IS NULL ORDER BY r.id`,
  );
  const summary = { classified: 0, failed: 0 };
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    try {
      const answers = await importer.classify(batch.map(({ name, ingredients }) => ({ name, ingredients })));
      if (answers.length !== batch.length) throw new Error('wrong number of answers');
      for (const [index, { course, provides }] of answers.entries()) {
        await db.query(
          `UPDATE recipes SET provides = $2, provides_checked_at = now(),
             course = CASE WHEN course = 'side' THEN course ELSE $3 END
           WHERE id = $1 AND provides_checked_at IS NULL`,
          [batch[index]!.id, provides, course],
        );
      }
      summary.classified += batch.length;
    } catch (error) {
      console.error(`batch failed: ${error instanceof Error ? error.message : error}`);
      summary.failed += batch.length;
    }
  }
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const summary = await classifyRecipes(pool, realImporter);
  console.log(JSON.stringify(summary));
  if (summary.failed > 0) process.exitCode = 1;
  await pool.end();
}
