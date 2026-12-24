import './nutritionDatabase.ts';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { pool } from '../src/db.ts';
import { setModelCaller } from '../src/import/model.ts';
import { migrate } from '../src/migrate.ts';
import { computeNutrition } from '../src/nutrition/compute.ts';
import type { NutritionIngredient } from '../src/nutrition/compute.ts';
import { matchIngredients, refreshNutrition } from '../src/nutrition/index.ts';
import { searchFoods } from '../src/nutrition/search.ts';
import { toGrams } from '../src/nutrition/units.ts';
import type { Measured } from '../src/nutrition/units.ts';
import { backfillNutrition } from '../src/tools/backfill-nutrition.ts';
import { loadUsda } from '../src/tools/load-usda.ts';
import { fakeImporter } from './fakeImporter.ts';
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
  const EMAIL = 'cook@example.com';
  const app = createApp({ importer: fakeImporter });
  const onion = { line: 0, choice: 1, gramsPerEach: 110 };
  const oilAndOnion = [
    { line: 0, choice: 1, gramsPerEach: null },
    { ...onion, line: 1 },
  ];

  async function call<T = any>(method: string, path: string, body?: unknown, email = EMAIL): Promise<T> {
    process.env.DEV_AUTH_EMAIL = email;
    const response = await app.request(`/api${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path} -> ${response.status} ${text}`);
    return JSON.parse(text) as T;
  }

  const create = (name: string, ingredientLines: string[], servings = 2) =>
    call('POST', '/recipes', { name, servings, ingredientLines });

  const stored = async (id: number) =>
    (await pool.query('SELECT nutrition FROM recipes WHERE id = $1', [id])).rows[0].nutrition;

  before(async () => {
    await migrate(pool);
    await loadUsda(FIXTURES);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE households, users, invites, ingredients, import_cache RESTART IDENTITY CASCADE');
    await pool.query("INSERT INTO invites (email) VALUES ($1), ('neighbor@example.com')", [EMAIL]);
    await call('POST', '/household', { name: 'Ours' });
    await call('POST', '/household', { name: 'Theirs' }, 'neighbor@example.com');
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

  it('matches a whole recipe in one question and stores the result', async () => {
    const model = fakeModel({ ingredients: oilAndOnion });
    setModelCaller(model.caller);
    const recipe = await create('Onions', ['2 each onion', '1 tbsp olive oil', '1 tsp xanthan gum']);

    assert.deepEqual(model.requests.map((request) => request.tier), ['lite']);
    assert.match(model.requests[0]!.prompt, /Ingredient 1: onion\n {2}1\. Onions, raw/);
    assert.doesNotMatch(model.requests[0]!.prompt, /xanthan/);
    const expected = {
      perServing: { kcal: 104, proteinG: 1.2, fatG: 6.9, carbsG: 10.2, fiberG: 1.9, sodiumMg: 4 },
      coverage: 2 / 3,
    };
    assert.deepEqual(recipe.nutrition, expected);
    assert.deepEqual(await stored(recipe.id), expected);
    const { rows } = await pool.query(
      `SELECT name, usda_fdc_id AS food, grams_per_each AS each, nutrition_matched_at IS NOT NULL AS matched
       FROM ingredients ORDER BY id`,
    );
    assert.deepEqual(rows, [
      { name: 'olive oil', food: 2, each: null, matched: true },
      { name: 'onion', food: 1, each: 110, matched: true },
      { name: 'xanthan gum', food: null, each: null, matched: true },
    ]);

    const again = await create('More onions', ['4 each onion'], 4);
    assert.equal(model.requests.length, 1);
    assert.equal(again.nutrition.perServing.kcal, 44);
  });

  it('carries nutrition on recipes, meals and shared listings, and copies it on add', async () => {
    setModelCaller(fakeModel({ ingredients: oilAndOnion }).caller);
    const { id, nutrition } = await create('Onions', ['2 each onion', '1 tbsp olive oil']);
    await call('PATCH', `/recipes/${id}`, { shared: true });
    await call('PUT', '/meals/2027-01-04', { recipeId: id });

    assert.deepEqual((await call('GET', '/recipes')).recipes[0].nutrition, nutrition);
    assert.deepEqual((await call('GET', `/recipes/${id}`)).nutrition, nutrition);
    assert.deepEqual((await call('GET', '/weeks/2027-01-04')).days[0].meals[0].recipe.nutrition, nutrition);

    const listed = await call('GET', '/recipes/shared', undefined, 'neighbor@example.com');
    assert.deepEqual(listed.recipes[0].nutrition, nutrition);
    setModelCaller(fakeModel().caller);
    const copy = await call('POST', `/recipes/shared/${id}/add`, undefined, 'neighbor@example.com');
    assert.deepEqual(copy.nutrition, nutrition);
    assert.deepEqual(await stored(copy.id), nutrition);
  });

  it('saves when matching fails and lets the backfill finish the job', async (t) => {
    t.mock.method(console, 'error', () => {});
    setModelCaller(async () => {
      throw new Error('model down');
    });
    const recipe = await create('Onions', ['2 each onion', '1 tbsp olive oil']);
    assert.equal(recipe.nutrition, null);
    assert.deepEqual(await backfillNutrition(pool), {
      ingredientsMatched: 0,
      ingredientsFailed: 2,
      recipes: 1,
      recipesWithNutrition: 0,
    });

    setModelCaller(fakeModel({ ingredients: oilAndOnion }).caller);
    const done = { ingredientsMatched: 2, ingredientsFailed: 0, recipes: 1, recipesWithNutrition: 1 };
    assert.deepEqual(await backfillNutrition(pool), done);
    assert.deepEqual(await backfillNutrition(pool), { ...done, ingredientsMatched: 0 });
    assert.equal((await call('GET', `/recipes/${recipe.id}`)).nutrition.perServing.kcal, 104);
  });

  it('updates other recipes once their ingredients are matched, and follows servings', async (t) => {
    t.mock.method(console, 'error', () => {});
    setModelCaller(fakeModel('not json').caller);
    const waiting = await create('Waiting', ['2 each onion']);
    assert.equal(waiting.nutrition, null);

    setModelCaller(fakeModel({ ingredients: [onion] }).caller);
    await create('Later', ['1 each onion']);
    assert.equal((await stored(waiting.id)).perServing.kcal, 44);

    await pool.query('UPDATE recipes SET servings = 4 WHERE id = $1', [waiting.id]);
    await refreshNutrition(pool, [waiting.id]);
    assert.equal((await stored(waiting.id)).perServing.kcal, 22);
  });

  it('rejects a choice outside the candidates and leaves the ingredient unmatched', async () => {
    const { rows } = await pool.query<{ id: number }>("INSERT INTO ingredients (name) VALUES ('flour') RETURNING id");
    setModelCaller(fakeModel({ ingredients: [{ line: 0, choice: 9, gramsPerEach: null }] }).caller);
    await assert.rejects(matchIngredients(pool, [rows[0]!.id]), { code: 'invalid_model_response' });
    const after = await pool.query('SELECT nutrition_matched_at AS at FROM ingredients WHERE id = $1', [rows[0]!.id]);
    assert.equal(after.rows[0].at, null);
  });
});
