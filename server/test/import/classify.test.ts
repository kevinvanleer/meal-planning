import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { importer } from '../../src/import/index.ts';
import { setModelCaller } from '../../src/import/model.ts';
import { guessProvides } from '../../src/import/provides.ts';
import { fakeModel } from './fakes.ts';

afterEach(() => setModelCaller(null));

const recipes = Array.from({ length: 27 }, (_, index) => ({ name: `Recipe ${index}`, ingredients: ['1 cup rice'] }));

function reply(length: number) {
  return {
    recipes: Array.from({ length }, (_, index) => ({
      index,
      course: 'side',
      provides: ['veg', 'carb', 'veg'],
      mealTypes: ['dinner', 'lunch'],
    })),
  };
}

test('classify batches on the lite tier and keeps input order', async () => {
  const model = fakeModel(reply(25), reply(2));
  setModelCaller(model.caller);
  const results = await importer.classify(recipes);
  assert.equal(results.length, 27);
  assert.deepEqual(results[26], { course: 'side', provides: ['carb', 'veg'], mealTypes: ['lunch', 'dinner'] });
  assert.deepEqual(
    model.requests.map((request) => request.tier),
    ['lite', 'lite'],
  );
  assert.match(model.requests[1]!.prompt, /"name":"Recipe 26"/);
});

test('classify rejects a short answer after one retry, and skips empty input', async () => {
  const model = fakeModel(reply(1), reply(1));
  setModelCaller(model.caller);
  assert.deepEqual(await importer.classify([]), []);
  await assert.rejects(importer.classify(recipes.slice(0, 2)), { code: 'invalid_model_response' });
  assert.equal(model.requests.length, 2);
});

const table: [string, string[], string[]][] = [
  ['Steak Rice Bowl', ['1 lb flank steak', '1 cup rice', '2 cups broccoli'], ['protein', 'carb', 'veg']],
  ['Grilled Chicken Breast', ['2 lb chicken breast', '2 cloves garlic', '1 tsp black pepper'], ['protein']],
  ['Mashed Potatoes', ['2 lb potatoes', '1/2 cup chicken broth', '1 onion'], ['carb']],
  ['Garlic Green Beans', ['1 lb green beans', '3 cloves garlic', '1 tbsp soy sauce'], ['veg']],
  ['Chicken Fajitas', ['1 lb chicken breast', '2 bell peppers', '1 onion'], ['protein', 'veg']],
  ['Chicken Fajitas', ['1 lb chicken breast', '2 bell peppers', '8 corn tortillas'], ['protein', 'carb', 'veg']],
  ['Lemon Herb Sauce', ['2 tbsp tomato paste', '1 tbsp rice vinegar', 'red pepper flakes'], []],
];

for (const [title, lines, expected] of table) {
  test(`guessed provides for ${title} ${lines.at(-1)}`, () => {
    assert.deepEqual(guessProvides(title, lines), expected);
  });
}
