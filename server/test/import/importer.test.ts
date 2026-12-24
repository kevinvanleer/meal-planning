import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setNetwork } from '../../src/import/fetch.ts';
import { importer } from '../../src/import/index.ts';
import { setModelCaller } from '../../src/import/model.ts';
import type { RawRecipe } from '../../src/import/types.ts';
import { answers, fakeModel, fakeNetwork, fixture } from './fakes.ts';

afterEach(() => {
  setNetwork(null);
  setModelCaller(null);
});

const raw: RawRecipe = {
  name: 'Stir Fry',
  sourceUrl: null,
  servings: 3,
  instructions: 'Cook.',
  prepSteps: [],
  tips: [],
  ingredientLines: ['3 Tbsp soy sauce', '1 lb chicken breast, diced', 'sesame seeds, for garnish'],
};

const stirFry = answers(['soy sauce', 'Chicken Breast', 'sesame seed'], {
  0: { allergens: ['soy', 'gluten'], allergenConfidence: 0.8 },
  1: { aisle: 'meat_seafood', perishable: true },
  2: { allergens: ['sesame'] },
});

test('enrich combines rule-based parsing with model answers', async () => {
  const model = fakeModel(stirFry);
  setModelCaller(model.caller);
  const recipe = await importer.enrich(raw);
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0]!.tier, 'lite');
  assert.ok(model.requests[0]!.jsonSchema);
  assert.deepEqual(recipe.ingredients[1], {
    original: '1 lb chicken breast, diced',
    quantity: 1,
    unit: 'lb',
    optional: false,
    name: 'chicken breast',
    aisle: 'meat_seafood',
    perishable: true,
    allergens: [],
  });
  assert.deepEqual(
    recipe.tags.filter((tag) => tag.kind === 'allergen'),
    [
      { kind: 'allergen', value: 'soy', confidence: 0.8 },
      { kind: 'allergen', value: 'gluten', confidence: 0.8 },
    ],
  );
  assert.deepEqual(recipe.tags[0], { kind: 'cuisine', value: 'mexican', confidence: 0.9 });
  assert.equal(recipe.completeMeal, true);
  assert.deepEqual(recipe.provides, ['protein', 'veg']);
  assert.equal(recipe.course, 'main');
  assert.deepEqual(recipe.mealTypes, ['lunch', 'dinner']);
  assert.equal(recipe.usedLlm, false);
});

test('invalid response escalates to flash', async () => {
  const model = fakeModel('not json', stirFry);
  setModelCaller(model.caller);
  await importer.enrich(raw);
  assert.deepEqual(
    model.requests.map((request) => request.tier),
    ['lite', 'flash'],
  );
});

test('two invalid responses throw a typed error', async () => {
  const model = fakeModel(answers(['only one']), { nope: true });
  setModelCaller(model.caller);
  await assert.rejects(importer.enrich(raw), { name: 'ImportError', code: 'invalid_model_response' });
  assert.equal(model.requests.length, 2);
});

test('model failure is typed', async () => {
  setModelCaller(fakeModel().caller);
  await assert.rejects(importer.enrich(raw), { code: 'model_failed' });
});

test('URL with JSON-LD uses one model call', async () => {
  setNetwork(fakeNetwork({ 'https://example.com/f': { body: fixture('plain') } }).network);
  const model = fakeModel(answers(['chicken breast', 'bell pepper', 'onion', 'olive oil']));
  setModelCaller(model.caller);
  const recipe = await importer.importFromUrl('https://example.com/f');
  assert.equal(recipe.sourceUrl, 'https://example.com/f');
  assert.equal(recipe.usedLlm, false);
  assert.equal(model.requests.length, 1);
});

const extracted = {
  name: "Grandma's Soup",
  servings: null,
  instructions: 'Simmer.',
  prepSteps: [],
  tips: [],
  ingredientLines: ['2 cups broth', '1 carrot'],
};

test('URL without JSON-LD extracts from page text', async () => {
  setNetwork(fakeNetwork({ 'https://example.com/s': { body: fixture('no-recipe') } }).network);
  const model = fakeModel(extracted, answers(['broth', 'carrot']));
  setModelCaller(model.caller);
  const recipe = await importer.importFromUrl('https://example.com/s');
  assert.equal(recipe.usedLlm, true);
  assert.equal(recipe.sourceUrl, 'https://example.com/s');
  assert.match(model.requests[0]!.prompt, /2 cups broth/);
});

test('file import sends inline data', async () => {
  const model = fakeModel(extracted, answers(['broth', 'carrot']));
  setModelCaller(model.caller);
  const recipe = await importer.importFromFile(new Uint8Array([1, 2, 3]), 'application/pdf');
  assert.deepEqual(model.requests[0]!.file, { data: 'AQID', mimeType: 'application/pdf' });
  assert.equal(recipe.sourceUrl, null);
  assert.equal(recipe.usedLlm, true);
});

test('file import rejects other types and non-recipes', async () => {
  await assert.rejects(importer.importFromFile(new Uint8Array(), 'text/plain'), { code: 'unsupported_type' });
  setModelCaller(fakeModel({ ...extracted, name: '', ingredientLines: [] }).caller);
  await assert.rejects(importer.importFromFile(new Uint8Array(), 'image/png'), { code: 'no_recipe' });
});

test('findRecipes keeps only reachable pages with a Recipe', async () => {
  setNetwork(
    fakeNetwork({
      'https://vertexaisearch.cloud.google.com/redirect/1': {
        status: 302,
        headers: { location: 'https://example.com/fajitas' },
      },
      'https://example.com/fajitas': { body: fixture('plain') },
      'https://example.com/tacos': { body: fixture('array-type') },
      'https://example.com/article': { body: fixture('no-recipe') },
    }).network,
  );
  setModelCaller(async () => ({
    text: 'https://example.com/tacos\nhttps://example.com/article\nhttps://example.com/gone.\nhttp://127.0.0.1/x',
    sourceUrls: ['https://vertexaisearch.cloud.google.com/redirect/1'],
  }));
  const found = await importer.findRecipes(
    { cuisines: ['mexican'], restrictions: ['gluten_free'], tasteText: null, excludeNames: ['beef tacos'] },
    5,
  );
  assert.deepEqual(found, [
    { title: 'Sheet Pan Chicken Fajitas', url: 'https://example.com/fajitas', summary: 'Easy weeknight fajitas.', course: 'main', provides: ['protein', 'veg'] },
  ]);
});

test('tasteToCuisines lowercases and dedupes', async () => {
  setModelCaller(fakeModel({ cuisines: ['Thai', 'thai', 'mexican'] }).caller);
  assert.deepEqual(await importer.tasteToCuisines('spicy noodles and tacos'), ['thai', 'mexican']);
});

test('course comes from the page category, else from the model', async () => {
  const page = (category: string) =>
    `<script type="application/ld+json">{"@type":"Recipe","name":"Beans","recipeCategory":"${category}","recipeIngredient":["1 lb green beans"]}</script>`;
  setNetwork(
    fakeNetwork({
      'https://example.com/side': { body: page('Side Dish') },
      'https://example.com/cake': { body: page('Dessert') },
    }).network,
  );
  setModelCaller(fakeModel(answers(['green bean']), answers(['green bean'])).caller);
  assert.equal((await importer.importFromUrl('https://example.com/side')).course, 'side');
  assert.equal((await importer.importFromUrl('https://example.com/cake')).course, 'main');
  setModelCaller(fakeModel({ ...answers(['green bean']), course: 'side' }).caller);
  assert.equal((await importer.enrich({ ...raw, ingredientLines: ['1 lb green beans'] })).course, 'side');
});
