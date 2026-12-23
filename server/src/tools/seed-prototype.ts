import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { lockHousehold, pool, tx } from '../db.ts';
import type { Db } from '../db.ts';
import { importer as realImporter } from '../import/index.ts';
import type { Importer, ParsedRecipe, RawRecipe } from '../import/types.ts';
import { saveRecipe } from '../recipes.ts';

export type PrototypeSeed = {
  recipes: {
    name: string;
    ingredients: string[];
    instructions: string;
    prepSteps: string[];
    tips: string[];
    active: boolean;
    rating: number | null;
  }[];
  meals: { date: string; recipe: string; status: 'planned' | 'made' | 'deferred'; notes: string | null }[];
};

type SeedOptions = {
  seed: PrototypeSeed;
  importer: Importer;
  householdName: string;
  ownerEmails: string[];
  retryDelayMs?: number;
};

const SERVINGS = 3;
const ENRICH_ATTEMPTS = 3;
const MEMBERS = [
  { name: 'Dad', restrictions: [], usuallyEats: true },
  { name: 'Mom', restrictions: ['gluten'], usuallyEats: true },
  { name: 'Daughter', restrictions: [], usuallyEats: true },
  { name: 'Son', restrictions: [], usuallyEats: false },
];

async function findOrCreateHousehold(db: Db, name: string, ownerEmails: string[]): Promise<number> {
  const existing = await db.query<{ id: number }>('SELECT id FROM households WHERE name = $1 ORDER BY id LIMIT 1', [
    name,
  ]);
  if (existing.rows[0]) return existing.rows[0].id;
  const created = await db.query<{ id: number }>(
    'INSERT INTO households (name, default_servings) VALUES ($1, $2) RETURNING id',
    [name, SERVINGS],
  );
  const householdId = created.rows[0]!.id;
  for (const email of ownerEmails) {
    await db.query(
      `INSERT INTO invites (email, household_id) VALUES (lower($1), $2)
       ON CONFLICT (email) DO UPDATE SET household_id = COALESCE(invites.household_id, EXCLUDED.household_id)`,
      [email, householdId],
    );
  }
  for (const member of MEMBERS) {
    await db.query(
      'INSERT INTO members (household_id, name, restrictions, usually_eats) VALUES ($1, $2, $3, $4)',
      [householdId, member.name, member.restrictions, member.usuallyEats],
    );
  }
  return householdId;
}

async function recipeIdsByName(db: Db, householdId: number): Promise<Map<string, number>> {
  const { rows } = await db.query<{ id: number; name: string }>(
    'SELECT id, name FROM recipes WHERE household_id = $1',
    [householdId],
  );
  return new Map(rows.map((row) => [row.name, row.id]));
}

async function enrichWithRetry(importer: Importer, raw: RawRecipe, delayMs: number): Promise<ParsedRecipe> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await importer.enrich(raw);
    } catch (error) {
      if (attempt === ENRICH_ATTEMPTS) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

export async function seedPrototype(options: SeedOptions) {
  const { seed, importer, householdName, ownerEmails, retryDelayMs = 2000 } = options;
  const householdId = await tx((client) => findOrCreateHousehold(client, householdName, ownerEmails));
  const summary = { recipesAdded: 0, recipesFailed: 0, mealsAdded: 0, mealsSkipped: 0 };

  const existing = await recipeIdsByName(pool, householdId);
  const isPlaceholder = (recipe: PrototypeSeed['recipes'][number]) => recipe.ingredients.length === 0;
  for (const recipe of seed.recipes) {
    if (isPlaceholder(recipe) || existing.has(recipe.name)) continue;
    try {
      const raw = {
        name: recipe.name,
        sourceUrl: null,
        servings: SERVINGS,
        instructions: recipe.instructions,
        prepSteps: recipe.prepSteps,
        tips: recipe.tips,
        ingredientLines: recipe.ingredients,
      };
      const enriched = await enrichWithRetry(importer, raw, retryDelayMs);
      await tx(async (client) => {
        await lockHousehold(client, householdId);
        const id = await saveRecipe(client, householdId, { ...enriched, name: recipe.name, servings: SERVINGS });
        await client.query('UPDATE recipes SET rating = $2, active = $3 WHERE id = $1', [
          id,
          recipe.rating,
          recipe.active,
        ]);
        await client.query(
          `INSERT INTO recipe_tags (recipe_id, kind, value, verified) VALUES ($1, 'diet', 'household_ok', true)
           ON CONFLICT (recipe_id, kind, value) DO UPDATE SET verified = true`,
          [id],
        );
      });
      summary.recipesAdded += 1;
    } catch (error) {
      console.error(`skipped recipe "${recipe.name}": ${error instanceof Error ? error.message : error}`);
      summary.recipesFailed += 1;
    }
  }

  const recipeIds = await recipeIdsByName(pool, householdId);
  const placeholders = new Set(seed.recipes.filter(isPlaceholder).map((recipe) => recipe.name));
  await tx(async (client) => {
    await lockHousehold(client, householdId);
    for (const meal of seed.meals) {
      const offReason = placeholders.has(meal.recipe) ? meal.recipe : null;
      const recipeId = recipeIds.get(meal.recipe) ?? null;
      const { rowCount } = await client.query(
        `INSERT INTO meals (household_id, date, recipe_id, off_reason, status, notes)
         SELECT $1, $2::date, $3::bigint, $4::text, $5, $6
         WHERE ($3::bigint IS NOT NULL OR $4::text IS NOT NULL) AND NOT EXISTS (
           SELECT 1 FROM meals WHERE household_id = $1 AND date = $2::date AND meal_type = 'dinner')`,
        [householdId, meal.date, offReason ? null : recipeId, offReason, meal.status, meal.notes],
      );
      if (rowCount === 1) summary.mealsAdded += 1;
      else summary.mealsSkipped += 1;
    }
  });
  return summary;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  requiredEnv('DATABASE_URL');
  const summary = await seedPrototype({
    seed: JSON.parse(await readFile(new URL('./prototype-seed.json', import.meta.url), 'utf8')) as PrototypeSeed,
    importer: realImporter,
    householdName: requiredEnv('SEED_HOUSEHOLD_NAME'),
    ownerEmails: requiredEnv('SEED_OWNER_EMAILS')
      .split(',')
      .map((email) => email.trim())
      .filter(Boolean),
  });
  console.log(JSON.stringify(summary));
  await pool.end();
}
