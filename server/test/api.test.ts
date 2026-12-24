import './testDatabase.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { pool } from '../src/db.ts';
import type { GroceryList } from '../src/grocery.ts';
import { ImportError } from '../src/import/index.ts';
import type { ClassifyInput, HouseholdProfile, Importer } from '../src/import/types.ts';
import { migrate } from '../src/migrate.ts';
import { classifyRecipes } from '../src/tools/classify-recipes.ts';
import { seedPrototype } from '../src/tools/seed-prototype.ts';
import type { PrototypeSeed } from '../src/tools/seed-prototype.ts';
import { calls, fakeImporter } from './fakeImporter.ts';

const DAD = 'dad@example.com';
const MOM = 'mom@example.com';
const NEIGHBOR = 'neighbor@example.com';
const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const SUNDAY = '2027-01-10';
const NEXT_MONDAY = '2027-01-11';

const app = createApp({ importer: fakeImporter });

function send(email: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  process.env.DEV_AUTH_EMAIL = email;
  const raw = body instanceof Uint8Array;
  return app.request(`/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
  });
}

async function ok<T = any>(email: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await send(email, method, path, body);
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path} -> ${response.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function status(email: string, method: string, path: string, body?: unknown): Promise<number> {
  return (await send(email, method, path, body)).status;
}

async function addRecipe(email: string, name: string, ingredientLines: string[]): Promise<number> {
  return (await ok(email, 'POST', '/recipes', { name, servings: 3, ingredientLines })).id;
}

async function plan(meals: Record<string, number>): Promise<void> {
  for (const [date, recipeId] of Object.entries(meals)) await ok(DAD, 'PUT', `/meals/${date}`, { recipeId });
}

async function shop(monday = MONDAY): Promise<void> {
  await ok(DAD, 'POST', `/weeks/${monday}/grocery/rebuild`);
  await ok(DAD, 'PUT', `/weeks/${monday}/grocery/shopped`, { shopped: true });
}

async function plannedNames(monday = MONDAY): Promise<(string | null)[]> {
  const { days } = await ok(DAD, 'GET', `/weeks/${monday}`);
  return days.map((day: any) => day.meal?.recipe?.name ?? day.meal?.offReason ?? null);
}

async function groceryLabels(monday: string): Promise<string[]> {
  const list = await ok<GroceryList>(DAD, 'POST', `/weeks/${monday}/grocery/rebuild`);
  return list.items.map((item) => item.label);
}

before(async () => {
  assert.ok((await migrate(pool)).includes('001_init.sql'));
  assert.deepEqual(await migrate(pool), []);
});

beforeEach(async () => {
  await pool.query('TRUNCATE households, users, invites, ingredients, import_cache RESTART IDENTITY CASCADE');
  await pool.query('INSERT INTO invites (email) VALUES ($1), ($2)', [DAD, NEIGHBOR]);
  await ok(DAD, 'POST', '/household', { name: 'Ours' });
  await ok(DAD, 'POST', '/invites', { email: MOM });
  await ok(NEIGHBOR, 'POST', '/household', { name: 'Theirs' });
});

after(() => pool.end());

describe('access', () => {
  it('admits invited emails into the inviting household and rejects strangers', async () => {
    const me = await ok(MOM.toUpperCase(), 'GET', '/me');
    assert.equal(me.user.email, MOM);
    assert.equal(me.household.name, 'Ours');
    const rejected = await send('stranger@example.com', 'GET', '/me');
    assert.equal(rejected.status, 403);
    assert.deepEqual(await rejected.json(), { error: 'not_invited' });
  });

  it('limits a user without a household to /me and creating one', async () => {
    await pool.query("INSERT INTO invites (email) VALUES ('new@example.com')");
    assert.equal((await ok('new@example.com', 'GET', '/me')).household, null);
    assert.equal(await status('new@example.com', 'GET', '/recipes'), 403);
    assert.equal(await status('new@example.com', 'POST', '/household', { name: 'New' }), 201);
    assert.equal(await status('new@example.com', 'POST', '/household', { name: 'Again' }), 409);
  });

  it('requires a token when the bypass is off, and ignores the bypass in production', async () => {
    delete process.env.DEV_AUTH_EMAIL;
    assert.equal((await app.request('/api/me')).status, 401);
    process.env.DEV_AUTH_EMAIL = DAD;
    process.env.NODE_ENV = 'production';
    try {
      assert.equal((await app.request('/api/me')).status, 401);
      assert.equal((await app.request('/api/health')).status, 200);
    } finally {
      delete process.env.NODE_ENV;
    }
  });

  it('cannot invite someone who belongs to another household', async () => {
    assert.equal(await status(NEIGHBOR, 'POST', '/invites', { email: DAD }), 409);
  });
});

describe('invites', () => {
  it('leaves open invites to their owner', async () => {
    await pool.query("INSERT INTO invites (email) VALUES ('open@example.com')");
    assert.equal(await status(NEIGHBOR, 'POST', '/invites', { email: 'open@example.com' }), 409);
    assert.equal((await ok('open@example.com', 'GET', '/me')).household, null);
    assert.equal(await status(DAD, 'POST', '/invites', { email: MOM }), 201);
    assert.equal(await status(NEIGHBOR, 'POST', '/invites', { email: MOM }), 409);
  });

  it('revokes household access for good, except your own', async () => {
    assert.equal((await ok(MOM, 'GET', '/me')).household.name, 'Ours');
    assert.equal(await status(MOM, 'DELETE', `/invites/${MOM}`), 409);
    assert.equal(await status(NEIGHBOR, 'DELETE', `/invites/${MOM}`), 404);
    assert.equal((await ok(MOM, 'GET', '/me')).household.name, 'Ours');
    assert.equal(await status(DAD, 'DELETE', `/invites/${MOM}`), 204);
    assert.equal(await status(MOM, 'GET', '/me'), 403);
    assert.equal(await status(MOM, 'POST', '/household', { name: 'Fresh cap' }), 403);
    assert.equal((await ok(DAD, 'GET', '/me')).household.name, 'Ours');
    await ok(DAD, 'POST', '/invites', { email: MOM });
    assert.equal((await ok(MOM, 'GET', '/me')).household.name, 'Ours');
  });

  it('keeps a household founder in after their open invite is gone', async () => {
    await pool.query('DELETE FROM invites WHERE email = $1', [DAD]);
    assert.equal((await ok(DAD, 'GET', '/me')).household.name, 'Ours');
  });
});

describe('admin', () => {
  const ADMIN = 'admin@example.com';
  const FOUNDER = 'founder@example.com';
  const invites = async () => (await ok(ADMIN, 'GET', '/admin/invites')).invites;

  beforeEach(async () => {
    process.env.ADMIN_EMAILS = `other@example.com, ${ADMIN.toUpperCase()} `;
    await pool.query('INSERT INTO invites (email) VALUES ($1)', [ADMIN]);
    await ok(ADMIN, 'GET', '/me');
  });

  afterEach(() => {
    delete process.env.ADMIN_EMAILS;
  });

  it('refuses every admin route to everyone else, and to all when no admin is configured', async () => {
    const routes: [string, string, unknown?][] = [
      ['GET', '/admin/invites'],
      ['POST', '/admin/invites', { email: FOUNDER }],
      ['DELETE', `/admin/invites/${ADMIN}`],
      ['GET', '/admin/households'],
    ];
    const assertForbidden = async (email: string) => {
      for (const [method, path, body] of routes) {
        const response = await send(email, method, path, body);
        assert.equal(response.status, 403, `${method} ${path}`);
        assert.deepEqual(await response.json(), { error: 'forbidden' });
      }
    };
    await assertForbidden(DAD);
    assert.equal((await ok(DAD, 'GET', '/me')).admin, false);
    assert.equal((await ok(ADMIN, 'GET', '/me')).admin, true);
    for (const unset of ['', ' , ']) {
      process.env.ADMIN_EMAILS = unset;
      await assertForbidden(ADMIN);
    }
    process.env.ADMIN_EMAILS = 'stranger@example.com';
    const stranger = await send('stranger@example.com', 'GET', '/admin/households');
    assert.deepEqual(await stranger.json(), { error: 'not_invited' });
  });

  it('invites a founder who creates a household and stays in it without the invite', async () => {
    const invite = await ok(ADMIN, 'POST', '/admin/invites', { email: ' Founder@Example.com ' });
    assert.deepEqual(Object.keys(invite), ['email', 'createdAt']);
    assert.equal(invite.email, FOUNDER);
    assert.equal((await ok(FOUNDER, 'GET', '/me')).household, null);
    const conflict = await send(ADMIN, 'POST', '/admin/invites', { email: FOUNDER });
    assert.deepEqual([conflict.status, await conflict.json()], [409, { error: 'already_invited' }]);
    assert.ok((await invites()).some((open: any) => open.email === FOUNDER));

    await ok(FOUNDER, 'POST', '/household', { name: 'Founders' });
    assert.ok(!(await invites()).some((open: any) => open.email === FOUNDER));
    const member = await send(ADMIN, 'POST', '/admin/invites', { email: FOUNDER });
    assert.deepEqual([member.status, await member.json()], [409, { error: 'already_member' }]);
    assert.equal(await status(ADMIN, 'DELETE', `/admin/invites/${FOUNDER}`), 204);
    assert.equal((await ok(FOUNDER, 'GET', '/me')).household.name, 'Founders');
  });

  it('revokes open invites only', async () => {
    await ok(ADMIN, 'POST', '/admin/invites', { email: FOUNDER });
    assert.equal(await status(ADMIN, 'DELETE', `/admin/invites/${FOUNDER}`), 204);
    assert.equal(await status(FOUNDER, 'GET', '/me'), 403);
    assert.equal(await status(ADMIN, 'DELETE', `/admin/invites/${MOM}`), 404);
    assert.equal(await status(ADMIN, 'POST', '/admin/invites', { email: MOM }), 409);
    assert.equal((await ok(MOM, 'GET', '/me')).household.name, 'Ours');
  });

  it('lists open invites and household counts without exposing anyone else', async () => {
    await addRecipe(DAD, 'Secret Stew', ['1 lb beef']);
    await ok(MOM, 'GET', '/me');
    assert.deepEqual((await invites()).map((open: any) => open.email), [ADMIN]);
    const response = await ok(ADMIN, 'GET', '/admin/households');
    assert.deepEqual(
      response.households.map(({ id, createdAt, ...rest }: any) => rest),
      [
        { name: 'Ours', users: 2, recipes: 1, importsThisMonth: 1, importCapMonthly: 60 },
        { name: 'Theirs', users: 1, recipes: 0, importsThisMonth: 0, importCapMonthly: 60 },
      ],
    );
    assert.doesNotMatch(JSON.stringify(response), /@|Stew/);
  });
});

describe('household isolation', () => {
  it('keeps allergens found by one household out of another', async () => {
    const claimGluten: Importer = {
      ...fakeImporter,
      async enrich(raw) {
        const parsed = await fakeImporter.enrich(raw);
        return { ...parsed, ingredients: parsed.ingredients.map((item) => ({ ...item, allergens: ['gluten'] })) };
      },
    };
    const ours = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    process.env.DEV_AUTH_EMAIL = NEIGHBOR;
    const crafted = await createApp({ importer: claimGluten }).request('/api/recipes', {
      method: 'POST',
      body: JSON.stringify({ name: 'Crafted', servings: 3, ingredientLines: ['1 lb beef'] }),
    });
    const theirs = (await crafted.json()) as { ingredients: { ingredientId: number; allergens: string[] }[] };
    const [beef] = (await ok(DAD, 'GET', `/recipes/${ours}`)).ingredients;
    assert.deepEqual(theirs.ingredients[0]!.allergens, ['gluten']);
    assert.equal(beef.ingredientId, theirs.ingredients[0]!.ingredientId);
    assert.deepEqual(beef.allergens, []);
  });

  it('hides and protects recipes, meals, grocery items and members of another household', async () => {
    const recipeId = await addRecipe(DAD, 'Secret Stew', ['1 lb beef']);
    await plan({ [MONDAY]: recipeId });
    const list = await ok<GroceryList>(DAD, 'POST', `/weeks/${MONDAY}/grocery/rebuild`);
    const itemId = list.items[0]!.id;
    const member = await ok(DAD, 'POST', '/members', { name: 'Kid' });

    const attempts: [string, string, unknown?][] = [
      ['GET', `/recipes/${recipeId}`],
      ['PATCH', `/recipes/${recipeId}`, { rating: 1 }],
      ['DELETE', `/recipes/${recipeId}`],
      ['PUT', `/meals/${MONDAY}`, { recipeId }],
      ['PUT', '/template/0', { kind: 'recipe', recipeId }],
      ['DELETE', `/meals/${MONDAY}`],
      ['POST', `/meals/${MONDAY}/repick`],
      ['POST', '/meals/swap', { dateA: MONDAY, dateB: TUESDAY }],
      ['PUT', `/grocery/items/${itemId}/check`, { checked: true }],
      ['DELETE', `/grocery/items/${itemId}`],
      ['PATCH', `/members/${member.id}`, { name: 'Hacked' }],
      ['DELETE', `/members/${member.id}`],
    ];
    for (const [method, path, body] of attempts) {
      assert.equal(await status(NEIGHBOR, method, path, body), 404, `${method} ${path}`);
    }
    assert.deepEqual((await ok(NEIGHBOR, 'GET', '/recipes')).recipes, []);
    assert.ok((await ok(NEIGHBOR, 'GET', `/weeks/${MONDAY}`)).days.every((day: any) => day.meal === null));
    assert.deepEqual((await ok(NEIGHBOR, 'GET', `/weeks/${MONDAY}/grocery`)).items, []);
    assert.equal((await plannedNames())[0], 'Secret Stew');
  });
});

describe('input limits', () => {
  it('dedupes and caps restrictions, and caps members', async () => {
    const member = await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten', 'gluten', 'soy'] });
    assert.deepEqual(member.restrictions, ['gluten', 'soy']);
    const flood = { restrictions: Array(12).fill('gluten') };
    assert.equal(await status(DAD, 'PATCH', `/members/${member.id}`, flood), 400);
    assert.equal(await status(DAD, 'POST', '/members', { name: 'Kid', ...flood }), 400);
    for (let count = 1; count < 20; count += 1) await ok(DAD, 'POST', '/members', { name: `Guest ${count}` });
    assert.equal(await status(DAD, 'POST', '/members', { name: 'One too many' }), 409);
  });

  it('rejects NUL characters in every kind of text', async () => {
    const recipeId = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    const attempts: [string, string, unknown][] = [
      ['PATCH', '/household', { name: 'a\0' }],
      ['PATCH', '/household', { cuisines: ['a\0'] }],
      ['POST', '/members', { name: 'a\0' }],
      ['POST', '/recipes', { name: 'Soup', servings: 3, ingredientLines: ['1 lb a\0'] }],
      ['PATCH', `/recipes/${recipeId}`, { removeTag: { kind: 'cuisine', value: 'a\0' } }],
      ['PUT', `/meals/${MONDAY}`, { offReason: 'a\0' }],
      ['POST', `/weeks/${MONDAY}/grocery/items`, { label: 'a\0' }],
    ];
    for (const [method, path, body] of attempts) {
      assert.equal(await status(DAD, method, path, body), 400, `${method} ${path}`);
    }
    assert.equal((await ok(DAD, 'PATCH', '/household', { name: 'C:\\u0000' })).name, 'C:\\u0000');
  });

  it('rejects dates outside 2000 to 2099', async () => {
    for (const date of ['9999-12-27', '0000-01-03']) {
      assert.equal(await status(DAD, 'GET', `/weeks/${date}`), 400);
    }
    assert.equal(await status(DAD, 'POST', '/weeks/0001-01-01/generate'), 400);
    assert.equal(await status(DAD, 'PUT', '/meals/9999-12-31', { offReason: 'Party' }), 400);
  });

  it('stores imports with absurd servings, NUL characters and oversized names', async () => {
    const recipe = await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/hostile' });
    assert.equal(recipe.servings, 3);
    assert.equal(recipe.instructions, 'Cook.');
    assert.equal(recipe.name.length, 200);
  });
});

describe('recipes and imports', () => {
  it('suffixes colliding names and serves cached imports without the importer', async () => {
    calls.url = 0;
    const first = await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos?utm_source=x#top' });
    const second = await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' });
    assert.deepEqual([first.name, second.name], ['Imported Tacos', 'Imported Tacos 2']);
    assert.equal(first.servings, 3);
    assert.equal(first.ingredients[0].name, 'beef');
    assert.equal(calls.url, 1);
  });

  it('enforces the monthly cap across imports and suggestions', async () => {
    await pool.query("UPDATE households SET import_cap_monthly = 2 WHERE name = 'Ours'");
    await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' });
    assert.equal((await ok(DAD, 'POST', '/suggestions', { count: 2 })).candidates.length, 2);
    assert.equal(await status(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' }), 429);
    assert.equal(await status(NEIGHBOR, 'POST', '/imports/url', { url: 'https://example.com/tacos' }), 201);
  });

  it('counts manual recipes and taste inference toward the cap', async () => {
    await pool.query("UPDATE households SET import_cap_monthly = 2 WHERE name = 'Ours'");
    await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await ok(DAD, 'PATCH', '/household', { tasteText: 'spicy' });
    await ok(DAD, 'PATCH', '/household', { tasteText: 'spicy', name: 'Still Ours' });
    assert.equal(await status(DAD, 'PATCH', '/household', { tasteText: 'mild' }), 429);
    const recipe = { name: 'Soup', servings: 3, ingredientLines: ['1 lb beef'] };
    assert.equal(await status(DAD, 'POST', '/recipes', recipe), 429);
    const { rows } = await pool.query('SELECT source_kind FROM import_log ORDER BY id');
    assert.deepEqual(rows.map((row) => row.source_kind), ['manual', 'taste']);
  });

  it('rejects JSON bodies over 256 KB', async () => {
    assert.equal(await status(DAD, 'PATCH', '/household', { name: 'x'.repeat(256 * 1024) }), 413);
  });

  it('accepts supported files only, up to 10 MB', async () => {
    const upload = (bytes: Uint8Array, type: string) =>
      send(DAD, 'POST', '/imports/file', bytes, { 'Content-Type': type });
    assert.equal((await upload(new Uint8Array(1024 * 1024), 'image/png')).status, 201);
    assert.equal((await upload(new Uint8Array([1]), 'text/html')).status, 415);
    assert.equal((await upload(new Uint8Array(10 * 1024 * 1024 + 1), 'image/png')).status, 413);
  });

  it('maps import errors to 422 for bad sources and 502 for model failures', async () => {
    const attempt = async (path: string) => {
      const response = await send(DAD, 'POST', '/imports/url', { url: `https://example.com/${path}` });
      return [response.status, ((await response.json()) as { error: string }).error];
    };
    assert.deepEqual(await attempt('no-recipe'), [422, 'no_recipe']);
    assert.deepEqual(await attempt('model-down'), [502, 'model_failed']);
  });

  it('hides unexpected importer failure details', async () => {
    const response = await send(DAD, 'POST', '/imports/url', { url: 'https://example.com/broken' });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'importer_failed' });
  });

  it('patches rating, tags and the household override', async () => {
    const id = await addRecipe(DAD, 'Tacos', ['1 lb beef']);
    const cuisine = { kind: 'cuisine', value: 'mexican' };
    const patched = await ok(DAD, 'PATCH', `/recipes/${id}`, { rating: 5, verifyTag: cuisine, householdOk: true });
    assert.equal(patched.rating, 5);
    assert.deepEqual(
      patched.tags.map((tag: any) => [tag.value, tag.verified]),
      [['mexican', true], ['household_ok', true]],
    );
    const cleared = await ok(DAD, 'PATCH', `/recipes/${id}`, { rating: null, removeTag: cuisine, householdOk: false });
    assert.equal(cleared.rating, null);
    assert.deepEqual(cleared.tags, []);
    await addRecipe(DAD, 'Soup', ['1 lb beef']);
    assert.equal(await status(DAD, 'PATCH', `/recipes/${id}`, { name: 'Soup' }), 409);
  });

  it('merges cuisines inferred from taste text and passes the profile to suggestions', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    const household = await ok(DAD, 'PATCH', '/household', { cuisines: ['mexican'], tasteText: 'spicy' });
    assert.deepEqual(household.cuisines, ['mexican', 'thai']);
    await ok(DAD, 'POST', '/suggestions');
    assert.deepEqual(calls.profiles.at(-1), {
      cuisines: ['mexican', 'thai'],
      restrictions: ['gluten'],
      tasteText: 'spicy',
      excludeNames: [],
      defaultServings: 3,
      mealComponents: ['protein', 'carb', 'veg'],
    });
  });
});

describe('generated recipes', () => {
  const requests: [string, HouseholdProfile][] = [];
  const writer = createApp({
    importer: {
      ...fakeImporter,
      async generateRecipe(request, profile) {
        requests.push([request, profile]);
        if (request === 'a poem') throw new ImportError('no_recipe', 'Not a recipe request');
        const raw = { name: 'Lemon Chicken', servings: 4, instructions: 'Cook.', prepSteps: [], tips: [] };
        return fakeImporter.enrich({ ...raw, sourceUrl: 'https://example.com/made-up', ingredientLines: ['1 lb chicken'] });
      },
    },
  });
  const generate = (body: unknown) => {
    process.env.DEV_AUTH_EMAIL = DAD;
    return writer.request('/api/recipes/generate', { method: 'POST', body: JSON.stringify(body) });
  };

  it('saves a shared, generated recipe whose copies stay generated', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    const response = await generate({ request: '  lemon chicken  ' });
    assert.equal(response.status, 201);
    const recipe: any = await response.json();
    assert.deepEqual([recipe.name, recipe.sourceUrl, recipe.generated, recipe.shared], ['Lemon Chicken', null, true, true]);
    const [request, profile] = requests.at(-1)!;
    assert.deepEqual([request, profile.restrictions, profile.defaultServings], ['lemon chicken', ['gluten'], 3]);
    assert.equal((await ok(DAD, 'GET', '/recipes')).recipes[0].generated, true);
    assert.equal((await ok(NEIGHBOR, 'GET', '/recipes/shared')).recipes[0].generated, true);
    assert.equal((await ok(NEIGHBOR, 'POST', `/recipes/shared/${recipe.id}/add`)).generated, true);
    assert.equal((await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' })).generated, false);
  });

  it('counts failures and successes toward the cap', async () => {
    await pool.query("UPDATE households SET import_cap_monthly = 2 WHERE name = 'Ours'");
    const refused = await generate({ request: 'a poem' });
    assert.equal(refused.status, 422);
    assert.equal(((await refused.json()) as { error: string }).error, 'no_recipe');
    assert.equal((await generate({ request: 'lemon chicken' })).status, 201);
    const calls = requests.length;
    assert.equal((await generate({ request: 'lemon chicken' })).status, 429);
    assert.equal(requests.length, calls);
    const { rows } = await pool.query('SELECT source_kind FROM import_log');
    assert.deepEqual(rows.map((row) => row.source_kind), ['generated', 'generated']);
  });

  it('rejects empty, oversized and NUL requests before spending the cap', async () => {
    for (const request of ['   ', 'x'.repeat(501), 'soup\0', undefined]) {
      assert.equal((await generate({ request })).status, 400);
    }
    assert.equal((await pool.query('SELECT 1 FROM import_log')).rowCount, 0);
  });
});

describe('shared recipes', () => {
  const FRIEND = 'friend@example.com';
  const listed = async (email: string) => (await ok(email, 'GET', '/recipes/shared')).recipes;
  const share = async (email: string, name: string, lines: string[]) => {
    const id = await addRecipe(email, name, lines);
    await ok(email, 'PATCH', `/recipes/${id}`, { shared: true });
    return id;
  };
  const joinFriend = async () => {
    await pool.query('INSERT INTO invites (email) VALUES ($1)', [FRIEND]);
    await ok(FRIEND, 'POST', '/household', { name: 'Friends' });
  };

  it('shares link imports by default and keeps manual and file recipes private', async () => {
    const linked = await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' });
    const uploaded = await send(DAD, 'POST', '/imports/file', new Uint8Array([1]), { 'Content-Type': 'image/png' });
    const manual = await ok(DAD, 'GET', `/recipes/${await addRecipe(DAD, 'Stew', ['1 lb beef'])}`);
    const { shared } = (await uploaded.json()) as { shared: boolean };
    assert.deepEqual([linked.shared, shared, manual.shared], [true, false, false]);
  });

  it('never lists or copies a private, unshared or own recipe', async () => {
    const id = await addRecipe(DAD, 'Secret Stew', ['1 lb beef']);
    assert.deepEqual(await listed(NEIGHBOR), []);
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/shared/${id}/add`), 404);
    await ok(DAD, 'PATCH', `/recipes/${id}`, { shared: true });
    assert.deepEqual((await listed(NEIGHBOR)).map((recipe: any) => recipe.id), [id]);
    assert.deepEqual(await listed(DAD), []);
    assert.equal(await status(DAD, 'POST', `/recipes/shared/${id}/add`), 404);
    await ok(DAD, 'PATCH', `/recipes/${id}`, { shared: false });
    assert.deepEqual(await listed(NEIGHBOR), []);
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/shared/${id}/add`), 404);
  });

  it('lists nothing that identifies or describes the other household', async () => {
    const id = await share(DAD, 'Stew', ['1 lb beef']);
    const verifyTag = { kind: 'cuisine', value: 'mexican' };
    await ok(DAD, 'PATCH', `/recipes/${id}`, { rating: 2, active: false, householdOk: true, verifyTag });
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { recipeId: id, status: 'made', notes: 'Private note' });
    assert.deepEqual(await listed(NEIGHBOR), [
      {
        id,
        name: 'Stew',
        sourceUrl: null,
        servings: 3,
        rating: null,
        active: true,
        completeMeal: true,
        mealTypes: ['dinner'],
        course: 'main',
        provides: ['protein', 'carb', 'veg'],
        shared: true,
        generated: false,
        lastCooked: null,
        nutrition: null,
        tags: [{ kind: 'cuisine', value: 'mexican', confidence: 0.6, verified: false }],
        households: 1,
      },
    ]);
  });

  it("applies the caller's restrictions even when the other household vouched for the recipe", async () => {
    const pasta = await share(DAD, 'Pasta', ['1 lb flour']);
    const stew = await share(DAD, 'Stew', ['1 lb beef']);
    await ok(DAD, 'PATCH', `/recipes/${pasta}`, { householdOk: true });
    assert.equal((await listed(NEIGHBOR)).length, 2);
    await ok(NEIGHBOR, 'POST', '/members', { name: 'Kid', restrictions: ['gluten'] });
    assert.deepEqual((await listed(NEIGHBOR)).map((recipe: any) => recipe.id), [stew]);
  });

  it('dedupes across households, ranks by popularity and hides what the caller has', async () => {
    await joinFriend();
    const url = 'https://example.com/tacos';
    await share(DAD, 'Solo', ['1 lb beef']);
    const tacos = await ok(DAD, 'POST', '/imports/url', { url });
    const copy = await ok(FRIEND, 'POST', '/imports/url', { url });
    await ok(DAD, 'PATCH', `/recipes/${tacos.id}`, { rating: 5 });
    await ok(FRIEND, 'PATCH', `/recipes/${copy.id}`, { rating: 4, name: 'Renamed Tacos' });
    await share(DAD, 'Chili', ['1 lb beef']);
    await share(FRIEND, 'CHILI', ['1 lb beef']);
    assert.deepEqual(
      (await listed(NEIGHBOR)).map((recipe: any) => [recipe.name, recipe.households, recipe.rating]),
      [['Imported Tacos', 2, 4.5], ['Chili', 2, null], ['Solo', 1, null]],
    );
    await addRecipe(NEIGHBOR, 'chili', ['1 lb beef']);
    await ok(NEIGHBOR, 'POST', '/imports/url', { url });
    assert.deepEqual((await listed(NEIGHBOR)).map((recipe: any) => recipe.name), ['Solo']);
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/shared/${tacos.id}/add`), 409);
  });

  it('adds an independent copy without judgments or using the import cap', async () => {
    const id = await share(DAD, 'Pasta', ['1 lb flour', '2 cup spinach']);
    await ok(DAD, 'PATCH', `/recipes/${id}`, { rating: 5, active: false, householdOk: true });
    await pool.query('UPDATE households SET import_cap_monthly = 0');
    const response = await send(NEIGHBOR, 'POST', `/recipes/shared/${id}/add`);
    assert.equal(response.status, 201);
    const copy: any = await response.json();
    const original = await ok(DAD, 'GET', `/recipes/${id}`);
    assert.notEqual(copy.id, id);
    assert.deepEqual(copy.ingredients, original.ingredients);
    assert.deepEqual(copy.ingredients[0].allergens, ['gluten']);
    assert.deepEqual([copy.rating, copy.active, copy.shared], [null, true, true]);
    assert.deepEqual(copy.tags.map((tag: any) => tag.value), ['mexican']);
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/shared/${id}/add`), 409);

    await ok(DAD, 'PATCH', `/recipes/${id}`, { name: 'Changed', shared: false });
    await ok(DAD, 'DELETE', `/recipes/${id}`);
    assert.deepEqual(await ok(NEIGHBOR, 'GET', `/recipes/${copy.id}`), copy);
  });
});

describe('planning', () => {
  it('rejects a week that does not start on Monday', async () => {
    assert.equal(await status(DAD, 'GET', `/weeks/${TUESDAY}`), 400);
  });

  it('generates around existing meals, the template and restrictions', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    await addRecipe(DAD, 'Pasta', ['1 lb flour']);
    const ids: number[] = [];
    for (let index = 0; index < 7; index += 1) ids.push(await addRecipe(DAD, `Dish ${index}`, ['1 lb beef']));
    await plan({ [TUESDAY]: ids[0]! });
    await ok(DAD, 'PUT', '/template/4', { kind: 'off', offReason: 'Date night' });
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    const names = await plannedNames();
    assert.equal(names[1], 'Dish 0');
    assert.equal(names[4], 'Date night');
    assert.equal(new Set(names).size, 7);
    assert.ok(!names.includes('Pasta') && !names.includes(null));
  });

  it('repicks a different recipe and reports when there is none', async () => {
    const stew = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await plan({ [MONDAY]: stew });
    assert.equal(await status(DAD, 'POST', `/meals/${MONDAY}/repick`), 409);
    await addRecipe(DAD, 'Soup', ['1 lb beef']);
    assert.equal((await ok(DAD, 'POST', `/meals/${MONDAY}/repick`)).meal.recipe.name, 'Soup');
  });

  it('swaps two meals, and moves a meal onto an empty night', async () => {
    await plan({ [MONDAY]: await addRecipe(DAD, 'A', ['1 lb beef']), [TUESDAY]: await addRecipe(DAD, 'B', ['1 lb beef']) });
    await ok(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: TUESDAY });
    assert.deepEqual((await plannedNames()).slice(0, 3), ['B', 'A', null]);
    await ok(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: WEDNESDAY });
    assert.deepEqual((await plannedNames()).slice(0, 3), [null, 'A', 'B']);
  });
});

describe('several meals a day', () => {
  const suit = async (name: string, mealTypes: string[], ingredientLines = ['1 lb beef']) => {
    const id = await addRecipe(DAD, name, ingredientLines);
    await ok(DAD, 'PATCH', `/recipes/${id}`, { mealTypes });
    return id;
  };
  const slots = async (monday = MONDAY) => {
    const { days } = await ok(DAD, 'GET', `/weeks/${monday}`);
    return days.flatMap((day: any) =>
      day.meals.map((meal: any) => [day.date, meal.mealType, meal.recipe?.name ?? meal.offReason]),
    );
  };

  it('plans dinner only by default and validates the meals a household plans', async () => {
    assert.deepEqual((await ok(DAD, 'GET', '/me')).household.mealTypes, ['dinner']);
    const household = await ok(DAD, 'PATCH', '/household', { mealTypes: ['dinner', 'breakfast', 'dinner'] });
    assert.deepEqual(household.mealTypes, ['breakfast', 'dinner']);
    assert.deepEqual((await ok(DAD, 'PATCH', '/household', { name: 'Renamed' })).mealTypes, ['breakfast', 'dinner']);
    assert.deepEqual((await ok(NEIGHBOR, 'GET', '/me')).household.mealTypes, ['dinner']);
    for (const mealTypes of [[], ['snack'], 'dinner', null]) {
      assert.equal(await status(DAD, 'PATCH', '/household', { mealTypes }), 400);
    }
  });

  it('sets recipe meal types at import, keeps them on shared copies and lets them be edited', async () => {
    const url = 'https://example.com/tacos';
    const oatmeal = await ok(DAD, 'POST', '/recipes', { name: 'Oatmeal', servings: 3, ingredientLines: ['1 cup oats'] });
    assert.deepEqual(oatmeal.mealTypes, ['breakfast']);
    const tacos = await ok(DAD, 'POST', '/imports/url', { url });
    assert.deepEqual(tacos.mealTypes, ['dinner']);
    const patched = await ok(DAD, 'PATCH', `/recipes/${tacos.id}`, { mealTypes: ['dinner', 'lunch', 'lunch'] });
    assert.deepEqual(patched.mealTypes, ['lunch', 'dinner']);
    assert.deepEqual((await ok(DAD, 'PATCH', `/recipes/${tacos.id}`, { rating: 4 })).mealTypes, ['lunch', 'dinner']);
    assert.deepEqual(
      (await ok(DAD, 'GET', '/recipes')).recipes.map((recipe: any) => recipe.mealTypes),
      [['lunch', 'dinner'], ['breakfast']],
    );
    for (const mealTypes of [[], ['brunch']]) {
      assert.equal(await status(DAD, 'PATCH', `/recipes/${tacos.id}`, { mealTypes }), 400);
    }
    const [listed] = (await ok(NEIGHBOR, 'GET', '/recipes/shared')).recipes;
    assert.deepEqual(listed.mealTypes, ['lunch', 'dinner']);
    assert.deepEqual((await ok(NEIGHBOR, 'POST', `/recipes/shared/${tacos.id}/add`)).mealTypes, ['lunch', 'dinner']);
  });

  it('treats an import cached before meal types existed as dinner', async () => {
    const url = 'https://example.com/tacos';
    await ok(DAD, 'POST', '/imports/url', { url });
    await pool.query("UPDATE import_cache SET payload = payload - 'mealTypes'");
    assert.deepEqual((await ok(NEIGHBOR, 'POST', '/imports/url', { url })).mealTypes, ['dinner']);
  });

  it('fills every enabled slot with a suitable recipe and never repeats one', async () => {
    await ok(DAD, 'PATCH', '/household', { mealTypes: ['breakfast', 'dinner'] });
    for (let index = 0; index < 7; index += 1) {
      await addRecipe(DAD, `Oatmeal ${index}`, ['1 cup oats']);
      await addRecipe(DAD, `Dish ${index}`, ['1 lb beef']);
    }
    await suit('Hash', ['breakfast', 'dinner']);
    const week = await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    const planned = await slots();
    assert.equal(planned.length, 14);
    assert.equal(new Set(planned.map(([, , name]: string[]) => name)).size, 14);
    for (const [, mealType, name] of planned) {
      assert.match(name, mealType === 'breakfast' ? /^(Oatmeal|Hash)/ : /^(Dish|Hash)/);
    }
    for (const day of week.days) {
      assert.deepEqual(day.meals.map((meal: any) => meal.mealType), ['breakfast', 'dinner']);
      assert.deepEqual(day.meal, day.meals[1]);
    }
  });

  it('leaves slots empty rather than failing when no recipe suits them', async () => {
    await ok(DAD, 'PATCH', '/household', { mealTypes: ['lunch', 'dinner'] });
    await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await suit('Wrap', ['lunch']);
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await slots(), [[MONDAY, 'lunch', 'Wrap'], [MONDAY, 'dinner', 'Stew']]);
  });

  it('keeps pegs and off days per meal', async () => {
    await ok(DAD, 'PATCH', '/household', { mealTypes: ['breakfast', 'dinner'] });
    const stew = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await addRecipe(DAD, 'Oatmeal', ['1 cup oats']);
    await ok(DAD, 'PUT', '/template/0?mealType=breakfast', { kind: 'off', offReason: 'Sleeping in' });
    await ok(DAD, 'PUT', '/template/1', { kind: 'recipe', recipeId: stew });
    const kinds = async (query: string) =>
      (await ok(DAD, 'GET', `/template${query}`)).days.slice(0, 2).map((day: any) => [day.mealType, day.kind]);
    assert.deepEqual(await kinds(''), [['dinner', 'free'], ['dinner', 'recipe']]);
    assert.deepEqual(await kinds('?mealType=breakfast'), [['breakfast', 'off'], ['breakfast', 'free']]);
    assert.deepEqual(await kinds('?mealType=lunch'), [['lunch', 'free'], ['lunch', 'free']]);
    assert.equal(await status(DAD, 'GET', '/template?mealType=snack'), 400);
    assert.equal(await status(DAD, 'PUT', '/template/0?mealType=snack', { kind: 'free' }), 400);
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await slots(), [
      [MONDAY, 'breakfast', 'Sleeping in'],
      [TUESDAY, 'breakfast', 'Oatmeal'],
      [TUESDAY, 'dinner', 'Stew'],
    ]);
  });

  it('edits, swaps, repicks and clears one meal without touching the others that day', async () => {
    const wrap = await suit('Wrap', ['lunch']);
    await suit('Salad', ['lunch']);
    const stew = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await ok(DAD, 'PUT', `/meals/${MONDAY}?mealType=lunch`, { recipeId: wrap });
    await plan({ [MONDAY]: stew });
    assert.deepEqual(await slots(), [[MONDAY, 'lunch', 'Wrap'], [MONDAY, 'dinner', 'Stew']]);
    assert.equal(await status(DAD, 'PUT', `/meals/${MONDAY}?mealType=snack`, { recipeId: wrap }), 400);

    await ok(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: TUESDAY, mealType: 'lunch' });
    assert.deepEqual(await slots(), [[MONDAY, 'dinner', 'Stew'], [TUESDAY, 'lunch', 'Wrap']]);
    assert.equal(await status(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: TUESDAY, mealType: 'breakfast' }), 404);

    const repicked = await ok(DAD, 'POST', `/meals/${TUESDAY}/repick?mealType=lunch`);
    assert.deepEqual(repicked.meals.map((meal: any) => meal.recipe.name), ['Salad']);
    assert.equal(repicked.meal, null);
    assert.equal(await status(DAD, 'POST', `/meals/${MONDAY}/repick`), 409);
    assert.equal(await status(DAD, 'POST', `/meals/${MONDAY}/repick?mealType=lunch`), 404);

    await ok(DAD, 'PUT', `/meals/${TUESDAY}?mealType=breakfast`, { offReason: 'Fasting' });
    await ok(DAD, 'PUT', `/meals/${TUESDAY}?mealType=lunch`, { status: 'made' });
    assert.equal(await status(DAD, 'DELETE', `/meals/${TUESDAY}`), 404);
    assert.equal(await status(DAD, 'DELETE', `/meals/${TUESDAY}?mealType=breakfast`), 204);
    const { days } = await ok(DAD, 'GET', `/weeks/${MONDAY}`);
    assert.deepEqual(
      days[1].meals.map((meal: any) => [meal.mealType, meal.status]),
      [['lunch', 'made']],
    );
    assert.equal(days[0].meal.recipe.name, 'Stew');
  });

  it('builds one grocery list from every meal of the week', async () => {
    const quantities = async () =>
      (await ok<GroceryList>(DAD, 'GET', `/weeks/${MONDAY}/grocery`)).items.map((item) => [
        item.label,
        item.quantity,
        item.unit,
        item.mealDates,
      ]);
    await ok(DAD, 'PUT', `/meals/${MONDAY}?mealType=lunch`, {
      recipeId: await suit('Wrap', ['lunch'], ['1 lb beef', '1 cup rice']),
    });
    await plan({ [MONDAY]: await addRecipe(DAD, 'Stew', ['8 oz beef']) });
    await ok(DAD, 'PUT', `/meals/${TUESDAY}?mealType=breakfast`, {
      recipeId: await addRecipe(DAD, 'Oatmeal', ['1 cup oats', '2 cup rice']),
    });
    assert.deepEqual(await quantities(), [
      ['beef', 1.5, 'lb', [MONDAY]],
      ['oats', 1, 'cup', [TUESDAY]],
      ['rice', 3, 'cup', [MONDAY, TUESDAY]],
    ]);
    await ok(DAD, 'DELETE', `/meals/${MONDAY}?mealType=lunch`);
    assert.deepEqual(await quantities(), [
      ['beef', 8, 'oz', [MONDAY]],
      ['oats', 1, 'cup', [TUESDAY]],
      ['rice', 2, 'cup', [TUESDAY]],
    ]);
  });

  it('rescues a skipped meal within its own meal and counts the rest of the week', async () => {
    const salad = await suit('Salad', ['lunch'], ['2 cup spinach', '1 lb salmon']);
    await suit('Soup', ['dinner'], ['1 cup spinach']);
    await suit('Greens', ['lunch'], ['1 cup spinach']);
    await ok(DAD, 'PUT', `/meals/${MONDAY}?mealType=lunch`, { recipeId: salad });
    await plan({
      [MONDAY]: await addRecipe(DAD, 'Fish', ['1 lb salmon']),
      [TUESDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']),
    });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}?mealType=lunch`, { status: 'deferred' });
    assert.equal(await status(DAD, 'GET', `/meals/${MONDAY}/use-up`), 409);
    const { orphans, options } = await ok(DAD, 'GET', `/meals/${MONDAY}/use-up?mealType=lunch`);
    assert.deepEqual(orphans.map((item: any) => item.name), ['spinach']);
    assert.deepEqual(
      options.filter((option: any) => option.type === 'move').map((option: any) => option.date)[0],
      TUESDAY,
    );
    const suggested = options.flatMap((option: any) => (option.type === 'recipe' ? [option.recipeId] : []));
    assert.equal(suggested.length, 1);
    assert.equal((await ok(DAD, 'GET', `/recipes/${suggested[0]}`)).name, 'Greens');
    await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply?mealType=lunch`, { type: 'move', date: TUESDAY });
    assert.deepEqual(await slots(), [
      [MONDAY, 'dinner', 'Fish'],
      [TUESDAY, 'lunch', 'Salad'],
      [TUESDAY, 'dinner', 'Stew'],
    ]);
  });

  it('carries over what two skipped meals on one day leave behind, each on its own', async () => {
    const carried = async () =>
      (
        await pool.query(
          `SELECT o.from_meal_type AS "mealType", i.name FROM on_hand_items o
           JOIN ingredients i ON i.id = o.ingredient_id WHERE o.used_at IS NULL ORDER BY 1, 2`,
        )
      ).rows.map((row) => [row.mealType, row.name]);
    await ok(DAD, 'PUT', `/meals/${SUNDAY}?mealType=lunch`, {
      recipeId: await suit('Salad', ['lunch'], ['2 cup spinach', '1 lb chicken']),
    });
    await plan({ [SUNDAY]: await addRecipe(DAD, 'Fish', ['1 lb salmon', '1 lb chicken']) });
    await shop();
    await ok(DAD, 'PUT', `/meals/${SUNDAY}`, { status: 'deferred' });
    await ok(DAD, 'PUT', `/meals/${SUNDAY}?mealType=lunch`, { status: 'deferred' });
    assert.deepEqual(await carried(), [
      ['dinner', 'chicken'],
      ['dinner', 'salmon'],
      ['lunch', 'chicken'],
      ['lunch', 'spinach'],
    ]);
    await plan({ [NEXT_MONDAY]: await addRecipe(DAD, 'Bowl', ['1 cup spinach', '1 lb salmon', '1 cup rice']) });
    assert.deepEqual(await groceryLabels(NEXT_MONDAY), ['rice']);

    await ok(DAD, 'PUT', `/meals/${SUNDAY}?mealType=lunch`, { status: 'planned' });
    assert.deepEqual(await carried(), [['dinner', 'chicken'], ['dinner', 'salmon']]);
    assert.deepEqual((await groceryLabels(NEXT_MONDAY)).sort(), ['rice', 'spinach']);
  });
});

describe('sides', () => {
  const sidesPath = `/meals/${MONDAY}/sides`;
  const addSide = (recipeId: number, date = MONDAY) => ok(DAD, 'POST', `/meals/${date}/sides`, { recipeId });
  const sideNames = async (date = MONDAY) => {
    const { days } = await ok(DAD, 'GET', `/weeks/${MONDAY}`);
    return days.find((day: any) => day.date === date).meal.sides.map((side: any) => side.name);
  };
  const conflict = async (method: string, path: string, body?: unknown) => {
    const response = await send(DAD, method, path, body);
    return [response.status, ((await response.json()) as { error: string }).error];
  };
  const onHand = async () =>
    (
      await pool.query(
        `SELECT i.name, o.used_at IS NOT NULL AS used FROM on_hand_items o
         JOIN ingredients i ON i.id = o.ingredient_id ORDER BY 1`,
      )
    ).rows.map((row) => [row.name, row.used]);

  it('stores course from imports, defaults old cached ones to main, and lets it be changed', async () => {
    const saved = await ok(DAD, 'GET', `/recipes/${await addRecipe(DAD, 'Green Bean Side', ['1 lb beans'])}`);
    assert.equal(saved.course, 'side');
    assert.equal((await ok(DAD, 'PATCH', `/recipes/${saved.id}`, { course: 'main' })).course, 'main');
    assert.equal(await status(DAD, 'PATCH', `/recipes/${saved.id}`, { course: 'dessert' }), 400);
    const manual = { name: 'Corn', servings: 3, ingredientLines: ['1 lb corn'], course: 'side' };
    assert.equal((await ok(DAD, 'POST', '/recipes', manual)).course, 'side');
    await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' });
    await pool.query("UPDATE import_cache SET payload = payload - 'course'");
    assert.equal((await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' })).course, 'main');
  });

  it('carries course through sharing, suggestions and generation', async () => {
    const id = await addRecipe(DAD, 'Slaw Side', ['1 cup cabbage']);
    await ok(DAD, 'PATCH', `/recipes/${id}`, { shared: true });
    assert.equal((await ok(NEIGHBOR, 'GET', '/recipes/shared')).recipes[0].course, 'side');
    assert.equal((await ok(NEIGHBOR, 'POST', `/recipes/shared/${id}/add`)).course, 'side');
    const { candidates } = await ok(DAD, 'POST', '/suggestions', { count: 2 });
    assert.deepEqual(candidates.map((candidate: any) => candidate.course), ['main', 'side']);
    assert.equal((await ok(DAD, 'POST', '/recipes/generate', { request: 'beans', course: 'side' })).course, 'side');
    assert.equal(await status(DAD, 'POST', '/recipes/generate', { request: 'beans', course: 'soup' }), 400);
  });

  it('adds, replaces and removes sides in order, with nutrition and course', async () => {
    const [stew, slaw, beans, rice] = [
      await addRecipe(DAD, 'Stew', ['1 lb beef']),
      await addRecipe(DAD, 'Slaw Side', ['1 cup cabbage']),
      await addRecipe(DAD, 'Bean Side', ['1 lb beans']),
      await addRecipe(DAD, 'Rice Side', ['1 cup rice']),
    ];
    await plan({ [MONDAY]: stew });
    assert.deepEqual((await ok(DAD, 'GET', `/weeks/${MONDAY}`)).days[0].meal.sides, []);
    await pool.query(`UPDATE recipes SET nutrition = '{"coverage":1}' WHERE id = $1`, [slaw]);
    assert.equal((await send(DAD, 'POST', sidesPath, { recipeId: slaw })).status, 201);
    const day = await addSide(beans);
    assert.deepEqual(day.meal.sides, day.meals[0].sides);
    assert.deepEqual(
      day.meal.sides.map((side: any) => [side.name, side.course, side.nutrition?.coverage ?? null]),
      [['Slaw Side', 'side', 1], ['Bean Side', 'side', null]],
    );
    await ok(DAD, 'PUT', `${sidesPath}/${slaw}`, { recipeId: rice });
    assert.deepEqual(await sideNames(), ['Rice Side', 'Bean Side']);
    assert.deepEqual((await ok(DAD, 'DELETE', `${sidesPath}/${rice}`)).meal.sides.map((side: any) => side.name), [
      'Bean Side',
    ]);
  });

  it('refuses sides that are unknown, mains, repeated, too many, or on a night without a main', async () => {
    const stew = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    const sides: number[] = [];
    for (let index = 0; index < 5; index += 1) sides.push(await addRecipe(DAD, `Side ${index}`, ['1 cup rice']));
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: sides[0] }), [404, 'not_found']);
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { offReason: 'Party' });
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: sides[0] }), [409, 'meal_has_no_main']);
    await plan({ [MONDAY]: stew });
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: stew }), [404, 'side_not_found']);
    assert.deepEqual(await conflict('DELETE', `${sidesPath}/${sides[0]}`), [404, 'side_not_found']);
    for (const id of sides.slice(0, 4)) await addSide(id);
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: sides[0] }), [409, 'side_already_added']);
    assert.deepEqual(await conflict('PUT', `${sidesPath}/${sides[0]}`, { recipeId: sides[1] }), [409, 'side_already_added']);
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: sides[4] }), [409, 'side_limit_reached']);
  });

  it("keeps other households' sides and meals out of reach", async () => {
    const ours = await addRecipe(DAD, 'Our Side', ['1 cup rice']);
    await plan({ [MONDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']) });
    await addSide(ours);
    const theirs = await addRecipe(NEIGHBOR, 'Their Side', ['1 cup rice']);
    assert.deepEqual(await conflict('POST', sidesPath, { recipeId: theirs }), [404, 'side_not_found']);
    assert.deepEqual(await conflict('PUT', `${sidesPath}/${ours}`, { recipeId: theirs }), [404, 'side_not_found']);
    for (const method of ['PUT', 'DELETE']) {
      assert.equal(await status(NEIGHBOR, method, `${sidesPath}/${ours}`, { recipeId: theirs }), 404);
    }
    await ok(NEIGHBOR, 'PUT', `/meals/${MONDAY}`, { recipeId: await addRecipe(NEIGHBOR, 'Soup', ['1 lb beef']) });
    assert.equal(await status(NEIGHBOR, 'POST', sidesPath, { recipeId: ours }), 404);
    assert.deepEqual(await sideNames(), ['Our Side']);
  });

  it('keeps sides when the main changes or the meal moves, and drops them on an off night', async () => {
    await plan({ [MONDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']) });
    await addSide(await addRecipe(DAD, 'Rice Side', ['1 cup rice']));
    await plan({ [MONDAY]: await addRecipe(DAD, 'Soup', ['1 lb beef']) });
    assert.deepEqual(await sideNames(), ['Rice Side']);
    await ok(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: TUESDAY });
    assert.deepEqual(await sideNames(TUESDAY), ['Rice Side']);
    await ok(DAD, 'PUT', `/meals/${TUESDAY}`, { offReason: 'Party' });
    assert.deepEqual(await sideNames(TUESDAY), []);
    assert.deepEqual((await ok(DAD, 'GET', `/weeks/${MONDAY}/grocery`)).items, []);
  });

  it('completes a generated meal, and repick redoes its sides around one added by hand', async () => {
    await addRecipe(DAD, 'Protein Chicken', ['1 lb chicken']);
    const beans = await addRecipe(DAD, 'Veg Bean Side', ['1 lb beans']);
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    const missing = async () => (await ok(DAD, 'GET', `/weeks/${MONDAY}`)).days[0].meal.missing;
    assert.deepEqual([await sideNames(), await missing()], [['Veg Bean Side'], ['carb']]);
    assert.deepEqual((await groceryLabels(MONDAY)).sort(), ['beans', 'chicken']);

    await addSide(await addRecipe(DAD, 'Carb Rice Side', ['1 cup rice']));
    assert.deepEqual(await missing(), []);
    await ok(DAD, 'PATCH', `/recipes/${beans}`, { active: false });
    await addRecipe(DAD, 'Veg Slaw Side', ['1 cup cabbage']);
    await addRecipe(DAD, 'Carb Potato Side', ['1 lb potatoes']);
    const pork = await addRecipe(DAD, 'Protein Pork', ['1 lb pork']);
    assert.equal((await ok(DAD, 'POST', `/meals/${MONDAY}/repick`)).meal.recipe.id, pork);
    assert.deepEqual(await sideNames(), ['Carb Rice Side', 'Veg Slaw Side']);
    assert.deepEqual((await ok(DAD, 'GET', `/weeks/${MONDAY}/grocery`)).items.map((item: any) => item.label), [
      'cabbage',
      'pork',
      'rice',
    ]);
  });

  it('reports what a meal is missing, with nothing for an off night', async () => {
    await addRecipe(DAD, 'Protein Chicken', ['1 lb chicken']);
    await ok(DAD, 'PUT', `/meals/${TUESDAY}`, { offReason: 'Party' });
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    const { days } = await ok(DAD, 'GET', `/weeks/${MONDAY}`);
    assert.deepEqual([days[0].meal.sides, days[0].meal.missing], [[], ['carb', 'veg']]);
    assert.deepEqual(days[1].meal.missing, []);
  });

  it('composes meals the way the household chose, without blocking choices by hand', async () => {
    assert.deepEqual((await ok(DAD, 'GET', '/me')).household.mealComponents, ['protein', 'carb', 'veg']);
    const patched = await ok(DAD, 'PATCH', '/household', { mealComponents: ['veg', 'protein'] });
    assert.deepEqual(patched.mealComponents, ['protein', 'veg']);
    for (const mealComponents of [[], ['fat']]) {
      assert.equal(await status(DAD, 'PATCH', '/household', { mealComponents }), 400);
    }
    assert.deepEqual((await ok(DAD, 'PATCH', '/household', { name: 'Low carb' })).mealComponents, ['protein', 'veg']);

    await addRecipe(DAD, 'Protein Chicken', ['1 lb chicken']);
    const rice = await addRecipe(DAD, 'Carb Rice Side', ['1 cup rice']);
    const beans = await addRecipe(DAD, 'Veg Bean Side', ['1 lb beans']);
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await sideNames(), ['Veg Bean Side']);
    await ok(DAD, 'DELETE', `${sidesPath}/${beans}`);
    assert.deepEqual((await addSide(rice)).meal.missing, ['veg']);

    await ok(DAD, 'POST', '/suggestions');
    assert.deepEqual(calls.profiles.at(-1)!.mealComponents, ['protein', 'veg']);
    await ok(DAD, 'PATCH', '/household', { mealComponents: ['protein', 'carb', 'veg'] });
    await ok(DAD, 'DELETE', `${sidesPath}/${rice}`);
    assert.deepEqual((await ok(DAD, 'GET', `/weeks/${MONDAY}`)).days[0].meal.missing, ['carb', 'veg']);
  });

  it('edits provides, keeping completeMeal in step', async () => {
    const id = await addRecipe(DAD, 'Protein Chicken', ['1 lb chicken']);
    const patch = async (body: object) => {
      const { provides, completeMeal } = await ok(DAD, 'PATCH', `/recipes/${id}`, body);
      return [provides, completeMeal];
    };
    assert.deepEqual(await patch({ completeMeal: true }), [['protein', 'veg'], true]);
    assert.deepEqual(await patch({ completeMeal: false }), [['protein'], false]);
    assert.deepEqual(await patch({ provides: ['veg', 'carb', 'veg'] }), [['carb', 'veg'], true]);
    assert.deepEqual(await patch({ rating: 4 }), [['carb', 'veg'], true]);
    assert.deepEqual(await patch({ provides: [], completeMeal: true }), [[], false]);
    assert.equal(await status(DAD, 'PATCH', `/recipes/${id}`, { provides: ['fat'] }), 400);
  });

  it('classifies only unchecked recipes, once, without spending the import cap', async () => {
    const url = 'https://example.com/tacos';
    await ok(DAD, 'POST', '/imports/url', { url });
    await pool.query("UPDATE import_cache SET payload = payload - 'provides'");
    const old = await ok(DAD, 'POST', '/imports/url', { url });
    assert.deepEqual(old.provides, ['veg']);
    const reviewed = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await ok(DAD, 'PATCH', `/recipes/${reviewed}`, { provides: ['protein'] });
    const imports = async () => (await pool.query('SELECT 1 FROM import_log')).rowCount;
    const before = await imports();
    const asked: ClassifyInput[][] = [];
    const classifier: Pick<Importer, 'classify'> = {
      async classify(recipes) {
        asked.push(recipes);
        if (asked.length === 1) throw new Error('model down');
        return recipes.map(() => ({ course: 'side', provides: ['carb'], mealTypes: ['lunch'] }));
      },
    };
    assert.deepEqual(await classifyRecipes(pool, classifier), { classified: 0, failed: 1 });
    assert.deepEqual(await classifyRecipes(pool, classifier), { classified: 1, failed: 0 });
    assert.deepEqual(await classifyRecipes(pool, classifier), { classified: 0, failed: 0 });
    assert.deepEqual(asked, Array(2).fill([{ name: 'Imported Tacos 2', ingredients: ['1 lb beef'] }]));
    const { course, provides, mealTypes } = await ok(DAD, 'GET', `/recipes/${old.id}`);
    assert.deepEqual([course, provides, mealTypes], ['side', ['carb'], ['dinner']]);
    assert.deepEqual((await ok(DAD, 'GET', `/recipes/${reviewed}`)).provides, ['protein']);
    assert.equal(await imports(), before);
  });

  it('adds side ingredients to the grocery list, scaled and merged with the main', async () => {
    await plan({ [MONDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef', '1 cup rice']) });
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { headcount: 6 });
    const side = await addRecipe(DAD, 'Rice Side', ['2 cup rice', '1 lb beans']);
    const quantities = async () =>
      (await ok<GroceryList>(DAD, 'GET', `/weeks/${MONDAY}/grocery`)).items.map((item) => [item.label, item.quantity]);
    await addSide(side);
    assert.deepEqual(await quantities(), [['beans', 2], ['beef', 2], ['rice', 6]]);
    await ok(DAD, 'DELETE', `/recipes/${side}`);
    assert.deepEqual(await quantities(), [['beef', 2], ['rice', 2]]);
  });

  it("carries a skipped meal's side perishables over, until a side uses them", async () => {
    await plan({ [SUNDAY]: await addRecipe(DAD, 'Fish', ['1 lb salmon']) });
    await addSide(await addRecipe(DAD, 'Salad Side', ['2 cup spinach']), SUNDAY);
    await shop();
    await ok(DAD, 'PUT', `/meals/${SUNDAY}`, { status: 'deferred' });
    assert.deepEqual(await onHand(), [['salmon', false], ['spinach', false]]);
    await plan({ [NEXT_MONDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']) });
    await addSide(await addRecipe(DAD, 'Greens Side', ['1 cup spinach', '1 cup rice']), NEXT_MONDAY);
    assert.deepEqual((await groceryLabels(NEXT_MONDAY)).sort(), ['beef', 'rice']);
    await ok(DAD, 'PUT', `/meals/${NEXT_MONDAY}`, { status: 'made' });
    assert.deepEqual(await onHand(), [['salmon', false], ['spinach', true]]);
  });

  it('applies a use-up side to the next planned meal', async () => {
    const greens = await addRecipe(DAD, 'Greens Side', ['1 cup spinach']);
    await plan({
      [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']),
      [WEDNESDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']),
    });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    const { options } = await ok(DAD, 'GET', `/meals/${MONDAY}/use-up`);
    const option = options.find((candidate: any) => candidate.type === 'side');
    assert.deepEqual([option.date, option.recipeId, option.orphans], [WEDNESDAY, greens, []]);
    const choice = { type: 'side', date: WEDNESDAY, recipeId: greens };
    const week = await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, choice);
    assert.deepEqual(week.days[2].meal.sides.map((side: any) => side.id), [greens]);
    assert.equal(await status(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, choice), 409);
  });
});

describe('grocery list', () => {
  async function oneItemList(): Promise<number> {
    await plan({ [MONDAY]: await addRecipe(DAD, 'Stew', ['1 lb beef']) });
    const list = await ok<GroceryList>(DAD, 'POST', `/weeks/${MONDAY}/grocery/rebuild`);
    return list.items[0]!.id;
  }

  it('gives a contested item to the first person and is idempotent for them', async () => {
    const path = `/grocery/items/${await oneItemList()}/check`;
    await ok(MOM, 'PUT', path, { checked: true });
    await ok(MOM, 'PUT', path, { checked: true });
    const conflict = await send(DAD, 'PUT', path, { checked: true });
    assert.equal(conflict.status, 409);
    const body = (await conflict.json()) as { checkedBy: string; checkedAt: string };
    assert.equal(body.checkedBy, MOM);
    assert.ok(Date.parse(body.checkedAt));
    await ok(DAD, 'PUT', path, { checked: false });
    assert.equal((await ok(DAD, 'PUT', path, { checked: true })).checkedBy, DAD);
  });

  it('lets exactly one of two simultaneous check-offs win', async () => {
    await ok(MOM, 'GET', '/me');
    const path = `/grocery/items/${await oneItemList()}/check`;
    const responses = await Promise.all([DAD, MOM].map((email) => send(email, 'PUT', path, { checked: true })));
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  });

  it('answers 404 when an item disappears while it is being unchecked', async () => {
    const itemId = await oneItemList();
    const deleter = await pool.connect();
    try {
      await deleter.query('BEGIN');
      await deleter.query('UPDATE grocery_lists SET updated_at = now()');
      await deleter.query('DELETE FROM grocery_list_items WHERE id = $1', [itemId]);
      const unchecking = status(DAD, 'PUT', `/grocery/items/${itemId}/check`, { checked: false });
      const waiting = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      while ((await deleter.query(waiting)).rowCount === 0) await sleep(5);
      await deleter.query('COMMIT');
      assert.equal(await unchecking, 404);
    } finally {
      deleter.release(true);
    }
  });

  it('keeps manual items and checks on unchanged lines through a rebuild', async () => {
    const itemId = await oneItemList();
    await ok(DAD, 'PUT', `/grocery/items/${itemId}/check`, { checked: true });
    await ok(DAD, 'POST', `/weeks/${MONDAY}/grocery/items`, { label: 'Paper towels' });
    await plan({ [TUESDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']) });
    const checkedLabels = async () => {
      const list = await ok<GroceryList>(DAD, 'POST', `/weeks/${MONDAY}/grocery/rebuild`);
      return list.items.map((item) => [item.label, item.quantity, item.checked]);
    };
    assert.deepEqual(await checkedLabels(), [
      ['beef', 1, true],
      ['Paper towels', null, false],
      ['spinach', 2, false],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { headcount: 6 });
    assert.deepEqual((await checkedLabels()).find(([label]) => label === 'beef'), ['beef', 2, false]);
  });

  it('follows plan edits without an explicit rebuild until it is shopped', async () => {
    const labels = async (monday = MONDAY) =>
      (await ok<GroceryList>(DAD, 'GET', `/weeks/${monday}/grocery`)).items.map((item) => item.label);
    await addRecipe(DAD, 'Stew', ['1 lb beef']);
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await labels(), ['beef']);

    const salad = await addRecipe(DAD, 'Salad', ['2 cup spinach']);
    await plan({ [MONDAY]: salad });
    assert.deepEqual(await labels(), ['spinach']);
    await ok(DAD, 'POST', '/meals/swap', { dateA: MONDAY, dateB: NEXT_MONDAY });
    assert.deepEqual([await labels(), await labels(NEXT_MONDAY)], [[], ['spinach']]);
    await ok(DAD, 'POST', `/meals/${NEXT_MONDAY}/repick`);
    assert.deepEqual(await labels(NEXT_MONDAY), ['beef']);
    await ok(DAD, 'DELETE', `/meals/${NEXT_MONDAY}`);
    assert.deepEqual(await labels(NEXT_MONDAY), []);

    await plan({ [TUESDAY]: salad });
    await ok(DAD, 'PUT', `/weeks/${MONDAY}/grocery/shopped`, { shopped: true });
    await ok(DAD, 'DELETE', `/recipes/${salad}`);
    const shopped = await ok<GroceryList>(DAD, 'GET', `/weeks/${MONDAY}/grocery`);
    assert.deepEqual(shopped.items.map((item) => item.label), ['spinach']);
    assert.deepEqual(shopped.diff!.toRemove.map((item) => item.label), ['spinach']);
  });

  it('builds a missing list on first read for a week that already has meals', async () => {
    await oneItemList();
    await pool.query('DELETE FROM grocery_lists');
    const list = await ok<GroceryList>(DAD, 'GET', `/weeks/${MONDAY}/grocery`);
    assert.deepEqual(list.items.map((item) => item.label), ['beef']);
  });

  it('answers 304 until the list changes', async () => {
    const itemId = await oneItemList();
    const path = `/weeks/${MONDAY}/grocery`;
    const etag = (await send(DAD, 'GET', path)).headers.get('ETag')!;
    assert.match(etag, /^"/);
    assert.equal((await send(DAD, 'GET', path, undefined, { 'If-None-Match': etag })).status, 304);
    await ok(MOM, 'PUT', `/grocery/items/${itemId}/check`, { checked: true });
    assert.equal((await send(DAD, 'GET', path, undefined, { 'If-None-Match': etag })).status, 200);
  });

  it('freezes a shopped list and reports the difference', async () => {
    await oneItemList();
    await shop();
    await plan({ [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']) });
    const list = await ok<GroceryList>(DAD, 'POST', `/weeks/${MONDAY}/grocery/rebuild`);
    assert.deepEqual(list.items.map((item) => item.label), ['beef']);
    assert.deepEqual(list.diff!.toAdd.map((item) => item.label), ['spinach']);
    assert.deepEqual(list.diff!.toRemove.map((item) => item.label), ['beef']);
  });

  it('sends only unchecked items to Instacart', async (t) => {
    const itemId = await oneItemList();
    const path = `/weeks/${MONDAY}/instacart`;
    delete process.env.INSTACART_API_KEY;
    assert.equal(await status(DAD, 'POST', path), 501);
    process.env.INSTACART_API_KEY = 'test-key';
    try {
      await ok(DAD, 'POST', `/weeks/${MONDAY}/grocery/items`, { label: 'Paper towels' });
      await ok(DAD, 'PUT', `/grocery/items/${itemId}/check`, { checked: true });
      const upstream = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ products_link_url: 'https://example.com/list' }),
      );
      assert.deepEqual(await ok(DAD, 'POST', path), { url: 'https://example.com/list' });
      const [, init] = upstream.mock.calls[0]!.arguments as unknown as [URL, RequestInit];
      assert.deepEqual(JSON.parse(String(init.body)).line_items, [{ name: 'Paper towels' }]);
      assert.equal(await status(NEIGHBOR, 'POST', path), 409);
      assert.equal(upstream.mock.callCount(), 1);
    } finally {
      delete process.env.INSTACART_API_KEY;
    }
  });

  it('caps manual items per list', async () => {
    await oneItemList();
    await pool.query(
      "INSERT INTO grocery_list_items (list_id, label, manual) SELECT id, 'filler', true FROM grocery_lists, generate_series(1, 199)",
    );
    const add = () => status(DAD, 'POST', `/weeks/${MONDAY}/grocery/items`, { label: 'Paper towels' });
    assert.equal(await add(), 201);
    assert.equal(await add(), 409);
    assert.equal(await status(DAD, 'POST', `/weeks/${NEXT_MONDAY}/grocery/items`, { label: 'Paper towels' }), 201);
  });

  it('accepts staples only from the household\'s own recipes and lists', async () => {
    const recipeId = await addRecipe(DAD, 'Stew', ['1 lb beef']);
    const { ingredientId } = (await ok(DAD, 'GET', `/recipes/${recipeId}`)).ingredients[0];
    const path = `/pantry/${ingredientId}`;
    assert.equal(await status(NEIGHBOR, 'PUT', path), 404);
    assert.deepEqual((await ok(NEIGHBOR, 'GET', '/pantry')).staples, []);
    assert.equal(await status(DAD, 'PUT', path), 204);
    assert.equal(await status(DAD, 'PUT', path), 204);

    await ok(NEIGHBOR, 'POST', `/weeks/${MONDAY}/grocery/items`, { label: 'Beef' });
    await pool.query(
      `UPDATE grocery_list_items SET ingredient_id = $1 WHERE label = 'Beef'`,
      [ingredientId],
    );
    assert.equal(await status(NEIGHBOR, 'PUT', path), 204);
  });

  it('leaves pantry staples off', async () => {
    const recipe = await ok(DAD, 'GET', `/recipes/${await addRecipe(DAD, 'Stew', ['1 lb beef', '1 tsp salt'])}`);
    await plan({ [MONDAY]: recipe.id });
    const salt = recipe.ingredients.find((ingredient: any) => ingredient.name === 'salt');
    await ok(DAD, 'PUT', `/pantry/${salt.ingredientId}`);
    assert.deepEqual((await ok(DAD, 'GET', '/pantry')).staples.map((staple: any) => staple.name), ['salt']);
    assert.deepEqual(await groceryLabels(MONDAY), ['beef']);
    await ok(DAD, 'DELETE', `/pantry/${salt.ingredientId}`);
    assert.deepEqual((await groceryLabels(MONDAY)).sort(), ['beef', 'salt']);
  });
});

describe('use what you bought', () => {
  it('is only offered for a deferred meal in a shopped week', async () => {
    await plan({ [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']) });
    assert.equal(await status(DAD, 'GET', `/meals/${MONDAY}/use-up`), 409);
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    assert.equal(await status(DAD, 'GET', `/meals/${MONDAY}/use-up`), 409);
  });

  it('moves the deferred meal to an open night', async () => {
    await plan({ [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']) });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    const { orphans, options } = await ok(DAD, 'GET', `/meals/${MONDAY}/use-up`);
    assert.deepEqual(orphans.map((item: any) => item.name), ['spinach']);
    assert.equal(options[0].type, 'move');
    const week = await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, { type: 'move', date: WEDNESDAY });
    assert.equal(week.days[0].meal, null);
    assert.equal(week.days[2].meal.recipe.name, 'Salad');
    assert.equal(week.days[2].meal.status, 'planned');
  });

  it('replaces a later meal, rolls it a week, and does not rebuy its perishables', async () => {
    await plan({
      [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']),
      [TUESDAY]: await addRecipe(DAD, 'Fish', ['1 lb salmon', '1 cup rice']),
    });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, { type: 'replace', date: TUESDAY });
    assert.deepEqual((await plannedNames()).slice(0, 2), [null, 'Salad']);
    assert.equal((await plannedNames(NEXT_MONDAY))[1], 'Fish');
    assert.deepEqual(await groceryLabels(NEXT_MONDAY), ['rice']);
  });

  it('cooks a different recipe that uses the orphans', async () => {
    const soup = await addRecipe(DAD, 'Soup', ['1 cup spinach', '1 cup rice']);
    await plan({ [MONDAY]: await addRecipe(DAD, 'Salad', ['2 cup spinach']) });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    const choice = { type: 'recipe', date: TUESDAY, recipeId: soup };
    const week = await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, choice);
    assert.equal(week.days[0].meal.status, 'deferred');
    assert.equal(week.days[1].meal.recipe.name, 'Soup');
    assert.equal(await status(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, choice), 409);
  });

  it('does not suggest last week\'s recipes or a third crockpot meal', async () => {
    const add = (name: string) => addRecipe(DAD, name, ['1 cup spinach']);
    const [salad, repeat, crockpot, fresh] = [await add('Salad'), await add('Repeat'), await add('Slow'), await add('Fresh')];
    const slowA = await addRecipe(DAD, 'Slow A', ['1 lb beef']);
    const slowB = await addRecipe(DAD, 'Slow B', ['1 lb beef']);
    await pool.query(
      "INSERT INTO recipe_tags (recipe_id, kind, value) SELECT unnest($1::bigint[]), 'method', 'crockpot'",
      [[crockpot, slowA, slowB]],
    );
    await plan({ '2026-12-30': repeat, [MONDAY]: salad, [TUESDAY]: slowA });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    const suggested = async () =>
      (await ok(DAD, 'GET', `/meals/${MONDAY}/use-up`)).options
        .flatMap((option: any) => (option.type === 'recipe' ? [option.recipeId] : []))
        .sort((a: number, b: number) => a - b);
    assert.deepEqual(await suggested(), [crockpot, fresh]);
    await plan({ [WEDNESDAY]: slowB });
    assert.deepEqual(await suggested(), [fresh]);
  });

  it('carries the last meal of the week over to next week until it is cooked', async () => {
    const salad = await addRecipe(DAD, 'Salad', ['2 cup spinach']);
    await plan({ [SUNDAY]: salad });
    await shop();
    await ok(DAD, 'PUT', `/meals/${SUNDAY}`, { status: 'deferred' });
    await plan({ [NEXT_MONDAY]: await addRecipe(DAD, 'Soup', ['1 cup spinach', '1 cup rice']) });
    assert.deepEqual(await groceryLabels(NEXT_MONDAY), ['rice']);
    await ok(DAD, 'PUT', `/meals/${SUNDAY}`, { status: 'planned' });
    assert.deepEqual((await groceryLabels(NEXT_MONDAY)).sort(), ['rice', 'spinach']);
  });
});

describe('prototype seed', () => {
  const recipe = { instructions: 'Cook.', prepSteps: ['Chop'], tips: [], active: true, rating: null };
  const seed: PrototypeSeed = {
    recipes: [
      { ...recipe, name: 'Crack Chicken', ingredients: ['1 lb chicken', '1 cup flour'], rating: 5 },
      { ...recipe, name: 'Pork Chops', ingredients: ['3 each pork'], active: false },
      { ...recipe, name: 'Flaky Pie', ingredients: ['1 cup flour'] },
      { ...recipe, name: 'Date Night', ingredients: [] },
    ],
    meals: [
      { date: MONDAY, recipe: 'Crack Chicken', status: 'made', notes: 'Tasty' },
      { date: TUESDAY, recipe: 'Date Night', status: 'planned', notes: null },
      { date: WEDNESDAY, recipe: 'Flaky Pie', status: 'deferred', notes: null },
    ],
  };
  const run = (importer: Importer) =>
    seedPrototype({
      seed,
      importer,
      householdName: 'Prototype',
      ownerEmails: ['Owner@example.com'],
      retryDelayMs: 0,
    });

  it('survives a failed recipe, completes on rerun, then changes nothing', async () => {
    let failures = 0;
    const flaky: Importer = {
      ...fakeImporter,
      async enrich(raw) {
        if (raw.name === 'Flaky Pie') {
          failures += 1;
          throw new Error('model down');
        }
        return fakeImporter.enrich(raw);
      },
    };
    assert.deepEqual(await run(flaky), { recipesAdded: 2, recipesFailed: 1, mealsAdded: 2, mealsSkipped: 1 });
    assert.equal(failures, 3);
    assert.deepEqual(await run(fakeImporter), { recipesAdded: 1, recipesFailed: 0, mealsAdded: 1, mealsSkipped: 2 });
    assert.deepEqual(await run(fakeImporter), { recipesAdded: 0, recipesFailed: 0, mealsAdded: 0, mealsSkipped: 3 });

    const owner = 'owner@example.com';
    const me = await ok(owner, 'GET', '/me');
    assert.equal(me.household.name, 'Prototype');
    assert.deepEqual(
      me.members.map((member: any) => [member.name, member.restrictions, member.usuallyEats]),
      [['Dad', [], true], ['Mom', ['gluten'], true], ['Daughter', [], true], ['Son', [], false]],
    );
    const { recipes } = await ok(owner, 'GET', '/recipes');
    assert.deepEqual(
      recipes.map((saved: any) => [saved.name, saved.rating, saved.active]),
      [['Crack Chicken', 5, true], ['Flaky Pie', null, true], ['Pork Chops', null, false]],
    );
    assert.ok(recipes.every((saved: any) => saved.tags.some((tag: any) => tag.value === 'household_ok' && tag.verified)));
    const { days } = await ok(owner, 'GET', `/weeks/${MONDAY}`);
    assert.deepEqual(
      days.slice(0, 3).map(({ meal }: any) => [meal.recipe?.name ?? meal.offReason, meal.status, meal.notes]),
      [['Crack Chicken', 'made', 'Tasty'], ['Date Night', 'planned', null], ['Flaky Pie', 'deferred', null]],
    );
  });
});

describe('response headers', () => {
  const contentSecurityPolicy = (frameSrc: string) =>
    "default-src 'self'; script-src 'self' https://apis.google.com; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: https:; connect-src 'self' https://identitytoolkit.googleapis.com " +
    `https://securetoken.googleapis.com https://www.googleapis.com; ${frameSrc}worker-src 'self'; ` +
    "manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

  function assertHeaders(response: Response, cacheControl: string, frameSrc = '') {
    const expected = {
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=()',
      'Content-Security-Policy': contentSecurityPolicy(frameSrc),
      'Cache-Control': cacheControl,
    };
    for (const [name, value] of Object.entries(expected)) assert.equal(response.headers.get(name), value, name);
  }

  it('covers API successes, errors and the grocery 304', async () => {
    assertHeaders(await send(DAD, 'GET', '/me'), 'no-store');
    assertHeaders(await send(DAD, 'GET', '/recipes/999'), 'no-store');
    assertHeaders(await send(DAD, 'GET', '/nowhere'), 'no-store');
    const path = `/weeks/${MONDAY}/grocery`;
    const etag = (await send(DAD, 'GET', path)).headers.get('ETag')!;
    const unchanged = await send(DAD, 'GET', path, undefined, { 'If-None-Match': etag });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get('ETag'), etag);
    assertHeaders(unchanged, 'no-store');
  });

  it('covers static files, caching only real hashed assets', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'cumin-web-'));
    process.env.FIREBASE_PROJECT_ID = 'cumin-test';
    try {
      await mkdir(join(webRoot, 'assets'));
      for (const file of ['index.html', 'sw.js', 'manifest.webmanifest', 'assets/index-abc.js']) {
        await writeFile(join(webRoot, file), file);
      }
      const web = createApp({ importer: fakeImporter, webRoot });
      const frameSrc = 'frame-src https://cumin-test.firebaseapp.com; ';
      for (const path of ['/', '/sw.js', '/manifest.webmanifest', '/plan', '/assets/gone.js']) {
        assertHeaders(await web.request(path), 'no-cache', frameSrc);
      }
      assertHeaders(await web.request('/assets/index-abc.js'), 'public, max-age=31536000, immutable', frameSrc);
    } finally {
      delete process.env.FIREBASE_PROJECT_ID;
      await rm(webRoot, { recursive: true });
    }
  });
});
