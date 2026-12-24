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

test('two minimal-thinking lite searches are merged up to count', async () => {
  setNetwork(fakeNetwork(pages('a', 'b', 'c', 'd')).network);
  const model = replies(['a', 'b'], ['b', 'c', 'd']);
  setModelCaller(model.caller);
  const found = await findRecipes(profile, 3);
  assert.equal(found.length, 3);
  assert.equal(model.requests.length, 2);
  for (const request of model.requests) {
    assert.equal(request.tier, 'lite');
    assert.equal(request.thinking, 'minimal');
    assert.equal(request.search, true);
  }
  assert.notEqual(model.requests[0]!.prompt, model.requests[1]!.prompt);
});

test('generation config', () => {
  const config = generationConfig({ tier: 'lite', prompt: '', search: true, thinking: 'minimal' });
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: ThinkingLevel.MINIMAL });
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
