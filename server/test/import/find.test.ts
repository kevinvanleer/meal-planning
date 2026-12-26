import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { ThinkingLevel } from '@google/genai';
import { fetchPage, setNetwork } from '../../src/import/fetch.ts';
import type { Network } from '../../src/import/fetch.ts';
import { findRecipes, limits } from '../../src/import/find.ts';
import { generationConfig, setModelCaller } from '../../src/import/model.ts';
import type { ModelCaller, ModelRequest } from '../../src/import/model.ts';
import type { HouseholdProfile } from '../../src/import/types.ts';
import { fakeNetwork } from './fakes.ts';

const profile: HouseholdProfile = { cuisines: [], restrictions: [], tasteText: null, excludeNames: [] };
const original = { ...limits };
const never = new Promise<never>(() => {});
let logs: string[] = [];

beforeEach(() => {
  logs = [];
  mock.method(console, 'log', (line: string) => logs.push(line));
});

afterEach(() => {
  Object.assign(limits, original);
  setNetwork(null);
  setModelCaller(null);
  mock.restoreAll();
});

function recipePage(name: string): string {
  return `<script type="application/ld+json">{"@type":"Recipe","name":"${name}","recipeIngredient":["1 egg"]}</script>`;
}

function pages(...names: string[]) {
  return Object.fromEntries(names.map((name) => [`https://example.com/${name}`, { body: recipePage(name) }]));
}

function replies(...batches: (string[] | 'fail' | 'hang')[]): { caller: ModelCaller; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const caller: ModelCaller = async (request) => {
    requests.push(request);
    const batch = batches[requests.length - 1] ?? [];
    if (batch === 'fail') throw new Error('boom');
    if (batch === 'hang') return never;
    return { text: batch.map((name) => `https://example.com/${name}`).join('\n'), sourceUrls: [] };
  };
  return { caller, requests };
}

function hangingOn(slow: string, network: Network): Network {
  return { ...network, request: (url, address, signal) => (url.href.endsWith(slow) ? never : network.request(url, address, signal)) };
}

test('two low-thinking lite searches are merged up to count', async () => {
  setNetwork(fakeNetwork(pages('a', 'b', 'c', 'd')).network);
  const model = replies(['a', 'b'], ['b', 'c', 'd']);
  setModelCaller(model.caller);
  const found = await findRecipes(profile, 3);
  assert.equal(found.length, 3);
  assert.equal(model.requests.length, 2);
  for (const request of model.requests) {
    assert.equal(request.tier, 'lite');
    assert.equal(request.thinking, 'low');
    assert.match(request.prompt, /No desserts, drinks, sauces/);
    assert.equal(request.search, true);
  }
  assert.match(model.requests[0]!.prompt, /find 8 different recipe pages, each a single main dish/);
  assert.match(model.requests[1]!.prompt, /find 8 different recipe pages, each a single side dish/);
  assert.match(model.requests[1]!.prompt, /mixing vegetable sides with starch sides/);
});

test('generation config', () => {
  const config = generationConfig({ tier: 'lite', prompt: '', search: true, thinking: 'low' });
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: ThinkingLevel.LOW });
  assert.deepEqual(config.tools, [{ googleSearch: {} }]);
  assert.equal(generationConfig({ tier: 'flash', prompt: '' }).thinkingConfig, undefined);
});

test('one failed search still returns the other results', async () => {
  setNetwork(fakeNetwork(pages('a')).network);
  setModelCaller(replies('fail', ['a']).caller);
  assert.deepEqual(
    (await findRecipes(profile, 5)).map((item) => item.title),
    ['a'],
  );
});

test('slow pages and a hanging search do not hold the response past the budget', async () => {
  Object.assign(limits, { totalMs: 100, pageMs: 30 });
  setNetwork(hangingOn('/slow', fakeNetwork(pages('a', 'slow')).network));
  setModelCaller(replies(['slow', 'a'], 'hang').caller);
  const started = Date.now();
  assert.deepEqual(
    (await findRecipes(profile, 5)).map((item) => item.title),
    ['a'],
  );
  assert.ok(Date.now() - started < 1000);
});

test('returns as soon as count is reached', async () => {
  setNetwork(fakeNetwork(pages('a')).network);
  setModelCaller(replies(['a'], 'hang').caller);
  const started = Date.now();
  assert.equal((await findRecipes(profile, 1)).length, 1);
  assert.ok(Date.now() - started < 1000);
});

test('fails only when no search answers', async () => {
  setModelCaller(replies('fail', 'fail').caller);
  await assert.rejects(findRecipes(profile, 5), { code: 'model_failed' });
  limits.totalMs = 30;
  setModelCaller(replies('hang', 'hang').caller);
  await assert.rejects(findRecipes(profile, 5), { code: 'model_failed' });
  setNetwork(fakeNetwork({}).network);
  setModelCaller(replies(['gone'], []).caller);
  assert.deepEqual(await findRecipes(profile, 5), []);
});

test('pages without JSON-LD that read like recipes fill the gap, blocked pages do not', async () => {
  setNetwork(
    fakeNetwork({
      ...pages('a'),
      'https://example.com/card': {
        body: '<title>Skillet &amp; Rice</title><h2>Ingredients</h2><p>rice</p><h2>Directions</h2><p>Cook.</p>',
      },
      'https://example.com/blog': { body: '<title>Our trip</title><p>ingredients of a good day</p>' },
      'https://example.com/blocked': { status: 403 },
    }).network,
  );
  setModelCaller(replies(['card', 'blog', 'blocked', 'a'], []).caller);
  assert.deepEqual(
    (await findRecipes(profile, 5)).map((item) => item.title),
    ['a', 'Skillet & Rice'],
  );
});

test('grounding links resolve to the real page and the log holds numbers only', async () => {
  setNetwork(
    fakeNetwork({
      ...pages('a'),
      'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x': {
        status: 302,
        headers: { location: 'https://example.com/a' },
      },
    }).network,
  );
  setModelCaller(async () => ({
    text: '',
    sourceUrls: ['https://vertexaisearch.cloud.google.com/grounding-api-redirect/x'],
  }));
  const found = await findRecipes({ ...profile, tasteText: 'secret words' }, 5);
  assert.equal(found[0]!.url, 'https://example.com/a');
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^findRecipes( [a-zA-Z]+=\d+)+$/);
  assert.match(logs[0]!, /groundingUrls=2 .*returned=1/);
});

test('an outside signal aborts a fetch', async () => {
  setNetwork(hangingOn('/slow', fakeNetwork({}).network));
  const stop = new AbortController();
  const pending = fetchPage('https://example.com/slow', { signal: stop.signal });
  stop.abort();
  await assert.rejects(pending, { code: 'fetch_failed' });
});

function tagged(cases: [string, object][]) {
  return Object.fromEntries(
    cases.map(([name, extra]) => [
      `https://example.com/${name}`,
      {
        body: `<script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name, recipeIngredient: ['1 egg'], ...extra })}</script>`,
      },
    ]),
  );
}

test('courses come from the page, then from the search, and other dishes are dropped', async () => {
  const cases: [string, object, string | null][] = [
    ['mash', { recipeCategory: 'Side Dish' }, 'side'],
    ['beans', { keywords: 'green beans, side dish' }, 'side'],
    ['cake', { recipeCategory: ['Dessert'] }, null],
    ['aioli', { recipeCategory: 'Sauces, Condiments' }, null],
    ['rolls', { recipeCategory: 'Bread' }, null],
    ['punch', { recipeCategory: 'Holiday', keywords: ['drink recipes'] }, null],
    ['roast', { recipeCategory: ['Side Dish', 'Main Course'] }, 'main'],
    ['pasta', { recipeCategory: 'Dinner', keywords: 'sauce' }, 'main'],
    ['stew', { recipeCategory: 'Entrée' }, 'main'],
    ['curry', { keywords: 'soy sauce, peanut sauce, naan bread' }, 'main'],
    ['chili', { keywords: 'side dish, easy dinner' }, 'main'],
  ];
  setNetwork(fakeNetwork(tagged(cases.map(([name, extra]) => [name, extra]))).network);
  setModelCaller(replies(cases.map(([name]) => name), []).caller);
  const found = await findRecipes(profile, 10);
  assert.deepEqual(
    Object.fromEntries(found.map((item) => [item.title, item.course])),
    Object.fromEntries(cases.filter(([, , course]) => course).map(([name, , course]) => [name, course])),
  );
  assert.match(logs[0]!, / dropped=4 .*mains=5 sides=2 /);
});

test('about a third of the suggestions are sides', async () => {
  setNetwork(fakeNetwork(pages('a', 'b', 'c', 'd', 'e', 'x', 'y', 'z')).network);
  setModelCaller(replies(['a', 'b', 'c', 'd', 'e'], ['x', 'y', 'z']).caller);
  assert.deepEqual(
    (await findRecipes(profile, 6)).map((item) => item.course),
    ['main', 'main', 'main', 'main', 'side', 'side'],
  );
});

test('a short course is filled by the other', async () => {
  setNetwork(fakeNetwork(pages('a', 'b', 'c', 'd', 'e')).network);
  setModelCaller(replies(['a', 'b', 'c', 'd', 'e'], 'fail').caller);
  assert.equal((await findRecipes(profile, 5)).length, 5);
});

test('a household without carbs gets low-carb mains and vegetable sides only', async () => {
  setNetwork(fakeNetwork({}).network);
  const model = replies([], []);
  setModelCaller(model.caller);
  await findRecipes({ ...profile, mealComponents: ['protein', 'veg'] }, 3);
  assert.match(model.requests[0]!.prompt, /Prefer dishes that are low in carbohydrates/);
  assert.match(model.requests[1]!.prompt, /vegetable side dish to serve with a dinner main \(not starchy\)/);
  assert.doesNotMatch(model.requests[1]!.prompt, /potatoes/);
});

test('a protein-only household gets no sides search', async () => {
  setNetwork(fakeNetwork({}).network);
  const model = replies([]);
  setModelCaller(model.caller);
  await findRecipes({ ...profile, mealComponents: ['protein'] }, 6);
  assert.equal(model.requests.length, 1);
});

test('preferences shape the search, and disliked foods are dropped by title or ingredient', async () => {
  setNetwork(
    fakeNetwork({
      ...pages('Mushroom-Soup', 'Tacos'),
      'https://example.com/hidden': {
        body: '<script type="application/ld+json">{"@type":"Recipe","name":"Risotto","recipeIngredient":["1 cup mushrooms"]}</script>',
      },
    }).network,
  );
  const model = replies(['Mushroom-Soup', 'hidden', 'Tacos']);
  setModelCaller(model.caller);
  const preferences = {
    proteins: ['chicken'],
    avoidProteins: ['pork'],
    dislikes: ['mushrooms'],
    favorites: ['fettuccine alfredo'],
    methods: ['grill' as const],
    maxWeeknightEffort: 2,
    variety: 'adventurous' as const,
  };
  const found = await findRecipes({ ...profile, preferences, mealComponents: ['protein'] }, 3);
  assert.deepEqual(found.map((item) => item.title), ['Tacos']);
  assert.equal(model.requests.length, 1);
  for (const expected of [/\["chicken"\]/, /\["pork"\]/, /\["mushrooms"\]/, /\["fettuccine alfredo"\]/, /\["grill"\]/, /at most 2/, /adventurous/]) {
    assert.match(model.requests[0]!.prompt, expected);
  }
});
