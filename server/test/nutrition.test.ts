import './nutritionDatabase.ts';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pool } from '../src/db.ts';
import { setModelCaller } from '../src/import/model.ts';
import { migrate } from '../src/migrate.ts';
import { computeNutrition } from '../src/nutrition/compute.ts';
import type { NutritionIngredient } from '../src/nutrition/compute.ts';
import { matchIngredients, matchRecipeIngredients, recipeNutrition } from '../src/nutrition/index.ts';
import { searchFoods } from '../src/nutrition/search.ts';
import { toGrams } from '../src/nutrition/units.ts';
import type { Measured } from '../src/nutrition/units.ts';
import { loadUsda } from '../src/tools/load-usda.ts';
import { fakeModel } from './import/fakes.ts';

const FIXTURES = fileURLToPath(new URL('./fixtures/usda', import.meta.url));

function measured(overrides: Partial<Measured>): Measured {
  return {
    quantity: 1,
    unit: 'cup',
    original: '',
    aisle: 'other',
    fatG: 0,
    gramsPerEach: null,
    portions: [],
    ...overrides,
  };
}

function ingredient(overrides: Partial<NutritionIngredient>): NutritionIngredient {
  return {
    quantity: 100,
    unit: 'g',
    original: '100 g food',
    optional: false,
    aisle: 'other',
    gramsPerEach: null,
    per100g: { kcal: 200, proteinG: 10, fatG: 5, carbsG: 20, fiberG: null, sodiumMg: 300 },
    portions: [],
    ...overrides,
  };
}

describe('toGrams', () => {
  it('converts mass units directly', () => {
    assert.equal(toGrams(measured({ quantity: 2, unit: 'kg' })), 2000);
    assert.equal(Math.round(toGrams(measured({ quantity: 1, unit: 'lb' }))!), 454);
    assert.equal(Math.round(toGrams(measured({ quantity: 8, unit: 'oz' }))!), 227);
  });

  it('converts volumes with the food portions before falling back to a density', () => {
    const portions = [{ description: 'cup, chopped', gramWeight: 160 }];
    assert.equal(Math.round(toGrams(measured({ portions }))!), 160);
    assert.equal(Math.round(toGrams(measured({ portions, unit: 'tbsp' }))!), 10);
    assert.equal(Math.round(toGrams(measured({}))!), 237);
    assert.equal(Math.round(toGrams(measured({ aisle: 'spices' }))!), 118);
    assert.equal(Math.round(toGrams(measured({ fatG: 100 }))!), 218);
  });

  it('counts each, cloves and slices', () => {
    assert.equal(toGrams(measured({ quantity: 2, unit: 'each', gramsPerEach: 50 })), 100);
    assert.equal(toGrams(measured({ unit: 'each' })), null);
    const clove = [{ description: 'clove', gramWeight: 3 }];
    assert.equal(toGrams(measured({ quantity: 4, unit: 'clove', portions: clove, gramsPerEach: 5 })), 12);
    const slices = [{ description: 'medium slice', gramWeight: 28 }];
    assert.equal(toGrams(measured({ quantity: 2, unit: 'slice', portions: slices })), 56);
    assert.equal(toGrams(measured({ unit: 'slice', gramsPerEach: 110 })), null);
  });

  it('reads container sizes from the original line', () => {
    const can = measured({ quantity: 2, unit: 'can', original: '2 (15 oz) cans black beans' });
    assert.equal(Math.round(toGrams(can)!), 850);
    assert.equal(toGrams(measured({ unit: 'can', original: '1 can black beans' })), null);
  });

  it('returns null without a quantity or a known unit', () => {
    assert.equal(toGrams(measured({ quantity: null })), null);
    assert.equal(toGrams(measured({ unit: null })), null);
    assert.equal(toGrams(measured({ unit: 'constructor' })), null);
  });
});

describe('computeNutrition', () => {
  it('sums per serving and reports coverage', () => {
    const result = computeNutrition(
      [
        ingredient({ quantity: 300 }),
        ingredient({ per100g: null }),
        ingredient({ quantity: null, unit: null, original: 'some food' }),
        ingredient({ optional: true }),
        ingredient({ quantity: null, unit: null, original: 'Salt to taste' }),
      ],
      3,
    );
    assert.deepEqual(result, {
      perServing: { kcal: 200, proteinG: 10, fatG: 5, carbsG: 20, fiberG: 0, sodiumMg: 300 },
      coverage: 1 / 3,
    });
  });

  it('has no coverage when nothing counts', () => {
    assert.equal(computeNutrition([], 2).coverage, 0);
  });
});

describe('USDA catalog', () => {
  let recipeId: number;

  before(async () => {
    await migrate(pool);
    await loadUsda(FIXTURES);
  });
  after(async () => {
    setModelCaller(null);
    await pool.end();
  });

  it('loads current generic foods idempotently', async () => {
    assert.deepEqual(await loadUsda(FIXTURES), { foods: 5, portions: 4 });
    const { rows } = await pool.query(
      `SELECT fdc_id AS id, description, kcal, fat_g AS fat, carbs_g AS carbs, fiber_g AS fiber, sodium_mg AS sodium
       FROM usda_foods WHERE fdc_id IN (3, 10) ORDER BY fdc_id`,
    );
    assert.deepEqual(rows, [
      {
        id: 3,
        description: 'Wheat flour, white, all-purpose, "enriched"',
        kcal: 364,
        fat: 1,
        carbs: 76,
        fiber: null,
        sodium: null,
      },
      { id: 10, description: 'Garlic, raw', kcal: 130, fat: 0.4, carbs: 28, fiber: 2.7, sodium: null },
    ]);
    const portions = await pool.query('SELECT description, gram_weight AS grams FROM usda_portions WHERE fdc_id = 10');
    assert.deepEqual(portions.rows, [{ description: 'tablespoon', grams: 8.5 }]);
  });

  it('ranks the plain food first', async () => {
    assert.deepEqual(
      (await searchFoods(pool, 'onion')).map((food) => food.fdcId),
      [1, 4],
    );
    assert.deepEqual(await searchFoods(pool, 'xanthan gum'), []);
  });

  it('matches each ingredient once without touching the import log', async () => {
    const household = await pool.query<{ id: number }>("INSERT INTO households (name) VALUES ('h') RETURNING id");
    const recipe = await pool.query<{ id: number }>(
      "INSERT INTO recipes (household_id, name, servings) VALUES ($1, 'r', 2) RETURNING id",
      [household.rows[0]!.id],
    );
    recipeId = recipe.rows[0]!.id;
    const lines: [string, number | null, string | null, string, boolean][] = [
      ['onion', 2, 'each', '2 onions', false],
      ['olive oil', 1, 'tbsp', '1 tbsp olive oil', false],
      ['xanthan gum', 1, 'tsp', '1 tsp xanthan gum', false],
      ['garlic', 1, 'clove', '1 clove garlic (optional)', true],
    ];
    for (const [position, [name, quantity, unit, original, optional]] of lines.entries()) {
      await pool.query(
        `WITH i AS (INSERT INTO ingredients (name) VALUES ($1) RETURNING id)
         INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, original, optional, position)
         SELECT $2, id, $3, $4, $5, $6, $7 FROM i`,
        [name, recipeId, quantity, unit, original, optional, position],
      );
    }
    const model = fakeModel({ food: '1', gramsPerEach: 110 }, { food: '2', gramsPerEach: null });
    setModelCaller(model.caller);

    assert.equal(await matchRecipeIngredients(pool, recipeId), 3);
    assert.equal(await matchRecipeIngredients(pool, recipeId), 0);

    assert.deepEqual(model.requests.map((request) => request.tier), ['lite', 'lite']);
    assert.match(model.requests[0]!.prompt, /1: Onions, raw/);
    const { rows } = await pool.query(
      `SELECT name, usda_fdc_id AS food, grams_per_each AS each, nutrition_matched_at IS NOT NULL AS matched
       FROM ingredients ORDER BY id`,
    );
    assert.deepEqual(rows, [
      { name: 'onion', food: 1, each: 110, matched: true },
      { name: 'olive oil', food: 2, each: null, matched: true },
      { name: 'xanthan gum', food: null, each: null, matched: true },
      { name: 'garlic', food: null, each: null, matched: false },
    ]);
    assert.equal((await pool.query('SELECT 1 FROM import_log')).rowCount, 0);
  });

  it('computes a saved recipe', async () => {
    assert.deepEqual(await recipeNutrition(pool, recipeId), {
      perServing: { kcal: 104, proteinG: 1.2, fatG: 6.9, carbsG: 10.2, fiberG: 1.9, sodiumMg: 4 },
      coverage: 2 / 3,
    });
    assert.equal(await recipeNutrition(pool, 999_999), null);
  });

  it('rejects a pick outside the candidates and leaves the ingredient unmatched', async () => {
    const { rows } = await pool.query<{ id: number }>("INSERT INTO ingredients (name) VALUES ('flour') RETURNING id");
    setModelCaller(fakeModel({ food: '999', gramsPerEach: null }).caller);
    await assert.rejects(matchIngredients(pool, [rows[0]!.id]), { code: 'invalid_model_response' });
    const after = await pool.query('SELECT nutrition_matched_at AS at FROM ingredients WHERE id = $1', [rows[0]!.id]);
    assert.equal(after.rows[0].at, null);
  });
});
