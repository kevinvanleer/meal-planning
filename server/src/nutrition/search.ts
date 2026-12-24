import type { Db } from '../db.ts';

export type FoodCandidate = { fdcId: number; description: string };

export async function searchFoods(db: Db, name: string, limit = 40): Promise<FoodCandidate[]> {
  const { rows } = await db.query<FoodCandidate>(
    `WITH q AS (
       SELECT plainto_tsquery('english', $1) AS every,
              replace(plainto_tsquery('english', $1)::text, '&', '|')::tsquery AS some)
     SELECT f.fdc_id AS "fdcId", f.description
     FROM usda_foods f, q
     WHERE f.search @@ q.some
       AND f.kcal IS NOT NULL AND f.protein_g IS NOT NULL AND f.fat_g IS NOT NULL AND f.carbs_g IS NOT NULL
     ORDER BY f.search @@ q.every DESC,
              tsvector_to_array(to_tsvector('english', split_part(f.description, ',', 1)))
                <@ tsvector_to_array(to_tsvector('english', $1)) DESC,
              to_tsvector('english', split_part(f.description, ',', 1)) @@ q.some DESC,
              ts_rank(f.search, q.some) DESC,
              f.description ~* '\\m(raw|whole)\\M' DESC,
              length(f.description),
              f.fdc_id
     LIMIT $2`,
    [name, limit],
  );
  return rows;
}
