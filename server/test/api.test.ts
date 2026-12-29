import './testDatabase.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { clock } from '../src/dates.ts';
import { pool } from '../src/db.ts';
import type { GroceryList } from '../src/grocery.ts';
import { ImportError } from '../src/import/index.ts';
import type { ClassifyInput, Course, HouseholdProfile, Importer, Provides, WantedDishes, WeekProposal, WeekRequest } from '../src/import/types.ts';
import { migrate } from '../src/migrate.ts';
import { starterLimits } from '../src/starter.ts';
import type { StarterResult } from '../src/starter.ts';
import { classifyRecipes } from '../src/tools/classify-recipes.ts';
import { seedPrototype } from '../src/tools/seed-prototype.ts';
import type { PrototypeSeed } from '../src/tools/seed-prototype.ts';
import { planningLimits } from '../src/weekPlanning.ts';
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

const setToday = (date: string) => {
  clock.now = () => Date.parse(`${date}T18:00:00Z`);
};

before(async () => {
  setToday('2026-12-01');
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
      ['DELETE', '/admin/households/1'],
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

  it('resets a household completely, sends its people back to onboarding and leaves others alone', async () => {
    const stew = await addRecipe(DAD, 'Stew', ['1 lb chicken', '1 tsp salt']);
    const slaw = await addRecipe(DAD, 'Slaw Side', ['1 cup cabbage']);
    await addRecipe(DAD, 'Chili', ['1 lb beef']);
    await ok(DAD, 'PATCH', `/recipes/${stew}`, { shared: true });
    await ok(DAD, 'POST', '/members', { name: 'Kid' });
    await ok(DAD, 'PUT', '/template/1', { kind: 'recipe', recipeId: stew });
    await plan({ [MONDAY]: stew, [SUNDAY]: stew });
    await ok(DAD, 'POST', `/meals/${MONDAY}/sides`, { recipeId: slaw });
    const { ingredients } = await ok(DAD, 'GET', `/recipes/${stew}`);
    await ok(DAD, 'PUT', `/pantry/${ingredients[1].ingredientId}`);
    await shop();
    await ok(DAD, 'PUT', `/meals/${SUNDAY}`, { status: 'deferred' });
    await ok(DAD, 'DELETE', `/meals/${MONDAY}`);
    await ok(DAD, 'POST', `/weeks/${NEXT_MONDAY}/generate`);
    await ok(DAD, 'POST', '/invites', { email: 'pending@example.com' });
    await ok(DAD, 'POST', '/recipes/drafts', { request: 'soup' });
    await ok(NEIGHBOR, 'POST', `/recipes/shared/${stew}/add`);
    await ok(MOM, 'GET', '/me');
    const { id } = (await ok(DAD, 'GET', '/me')).household;
    const { rows: tables } = await pool.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'household_id' ORDER BY 1`,
    );
    const rowsOf = async (householdId: number) => {
      const counts: Record<string, number> = {};
      for (const { name } of tables) {
        const { rowCount } = await pool.query(`SELECT 1 FROM ${name} WHERE household_id = $1`, [householdId]);
        counts[name] = rowCount!;
      }
      return counts;
    };
    const ours = await rowsOf(id);
    assert.deepEqual(Object.keys(ours).filter((name) => ours[name] === 0), []);
    const neighborId = (await ok(NEIGHBOR, 'GET', '/me')).household.id;
    const theirs = await rowsOf(neighborId);

    assert.equal(await status(DAD, 'DELETE', `/admin/households/${id}`), 403);
    assert.equal(await status(ADMIN, 'DELETE', `/admin/households/${id}`), 204);
    assert.equal(await status(ADMIN, 'DELETE', `/admin/households/${id}`), 404);
    assert.ok(Object.values(await rowsOf(id)).every((count) => count === 0));
    for (const [child, parent, key] of [
      ['recipe_ingredients', 'recipes', 'recipe_id'],
      ['recipe_tags', 'recipes', 'recipe_id'],
      ['meal_sides', 'meals', 'meal_id'],
      ['grocery_list_items', 'grocery_lists', 'list_id'],
    ]) {
      const orphans = await pool.query(`SELECT 1 FROM ${child} WHERE ${key} NOT IN (SELECT id FROM ${parent})`);
      assert.equal(orphans.rowCount, 0, child);
    }
    assert.deepEqual(await rowsOf(neighborId), theirs);
    assert.equal((await ok(NEIGHBOR, 'GET', '/recipes')).recipes[0].name, 'Stew');

    for (const email of [DAD, MOM]) assert.equal((await ok(email, 'GET', '/me')).household, null);
    assert.equal(await status('pending@example.com', 'GET', '/me'), 403);
    assert.equal((await ok(DAD, 'POST', '/household', { name: 'Again' })).household.name, 'Again');
    assert.deepEqual((await ok(DAD, 'GET', '/recipes')).recipes, []);
  });

  it("refuses to reset the admin's own household", async () => {
    const { household } = await ok(ADMIN, 'POST', '/household', { name: 'Real' });
    const response = await send(ADMIN, 'DELETE', `/admin/households/${household.id}`);
    assert.deepEqual([response.status, await response.json()], [409, { error: 'own_household' }]);
    assert.equal((await ok(ADMIN, 'GET', '/me')).household.name, 'Real');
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
      preferences: {},
    });
  });
});

describe('recipe drafts', () => {
  it('drafts, amends and saves a new recipe without touching the one it started from', async () => {
    const before = (await ok(DAD, 'GET', '/recipes')).recipes.length;
    const typed = await ok(DAD, 'POST', '/recipes', {
      name: 'Pork Tenderloin Marinade',
      servings: 3,
      instructions: 'Grill.',
      ingredientLines: ['2 lb pork tenderloin', '3 Tbsp brown sugar'],
    });
    const draft = await ok(DAD, 'POST', '/recipes/drafts', { request: 'pork tenderloin marinade but chicken breast' });
    assert.match(draft.recipe.name, /^Pork Tenderloin Marinade \(/);
    assert.equal(draft.amendmentsLeft, 10);
    assert.ok(draft.recipe.ingredientLines.includes('3 Tbsp brown sugar'));
    assert.equal((await ok(DAD, 'GET', '/recipes')).recipes.length, before + 1);

    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/drafts/${draft.id}/amend`, { request: 'less sugar' }), 404);
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/drafts/${draft.id}/save`, { version: draft.version }), 404);

    const amended = await ok(DAD, 'POST', `/recipes/drafts/${draft.id}/amend`, { request: 'less sugar' });
    assert.deepEqual(await ok(DAD, 'GET', `/recipes/drafts/${draft.id}`), { ...amended, note: null });
    assert.equal(await status(NEIGHBOR, 'GET', `/recipes/drafts/${draft.id}`), 404);
    assert.equal(amended.amendmentsLeft, 9);
    assert.ok(amended.recipe.name.endsWith('(less sugar)'));

    assert.notEqual(amended.version, draft.version);
    const imports = async () => (await pool.query('SELECT 1 FROM import_log')).rowCount;
    const used = await imports();
    assert.equal(await status(DAD, 'POST', `/recipes/drafts/${draft.id}/save`, { version: draft.version }), 409);
    assert.equal(await imports(), used);
    const saved = await ok(DAD, 'POST', `/recipes/drafts/${draft.id}/save`, { version: amended.version });
    assert.deepEqual([saved.name, saved.generated, saved.sourceUrl], [amended.recipe.name, true, null]);
    assert.equal((await ok(DAD, 'GET', `/recipes/${typed.id}`)).name, 'Pork Tenderloin Marinade');
    assert.equal(await status(DAD, 'POST', `/recipes/drafts/${draft.id}/save`, { version: amended.version }), 404);
  });

  it('stops after ten amendments and refuses requests that are not food', async () => {
    const draft = await ok(DAD, 'POST', '/recipes/drafts', { request: 'beef stew' });
    for (let turn = 0; turn < 10; turn += 1) await ok(DAD, 'POST', `/recipes/drafts/${draft.id}/amend`, { request: 'salt' });
    assert.equal(await status(DAD, 'POST', `/recipes/drafts/${draft.id}/amend`, { request: 'salt' }), 409);
    assert.equal(await status(DAD, 'POST', '/recipes/drafts', { request: 'not food' }), 422);
    const stew = await addRecipe(DAD, 'Stew', ['1 lb chicken']);
    const variation = await ok(DAD, 'POST', '/recipes/drafts', { request: 'spicy', fromRecipeId: stew });
    assert.equal(variation.recipe.name, 'Stew (spicy)');
    assert.equal(await status(NEIGHBOR, 'POST', '/recipes/drafts', { request: 'spicy', fromRecipeId: stew }), 404);
    assert.equal(variation.note, null);
    const refused = await ok(DAD, 'POST', `/recipes/drafts/${variation.id}/amend`, { request: 'regular soy sauce' });
    assert.equal(refused.note, 'Kept gluten-free soy sauce.');
    const forced = await ok(DAD, 'POST', `/recipes/drafts/${variation.id}/amend`, { request: 'regular soy sauce', override: true });
    assert.deepEqual([forced.note, forced.recipe.name.endsWith('overridden')], [null, true]);
    const later = await ok(DAD, 'POST', `/recipes/drafts/${variation.id}/amend`, { request: 'more salt' });
    assert.ok(later.recipe.name.endsWith('overridden'));
  });

  it('replaces a recipe in place from a draft or a hand edit, keeping its id, rating and plan', async () => {
    const stew = await addRecipe(DAD, 'Grill Stew', ['1 lb chicken']);
    await ok(DAD, 'PATCH', `/recipes/${stew}`, { rating: 5 });
    const count = (await ok(DAD, 'GET', '/recipes')).recipes.length;
    const draft = await ok(DAD, 'POST', '/recipes/drafts', { request: 'grilled', fromRecipeId: stew });
    assert.equal(await status(NEIGHBOR, 'POST', `/recipes/drafts/${draft.id}/save`, { version: draft.version, replaceRecipeId: stew }), 404);
    const replaced = await ok(DAD, 'POST', `/recipes/drafts/${draft.id}/save`, { version: draft.version, replaceRecipeId: stew });
    assert.deepEqual([replaced.id, replaced.name, replaced.rating], [stew, 'Grill Stew (grilled)', 5]);
    assert.ok(replaced.ingredients.some((ingredient: any) => ingredient.original === '1 cup grilled'));
    assert.equal((await ok(DAD, 'GET', '/recipes')).recipes.length, count);

    const edited = await ok(DAD, 'PUT', `/recipes/${stew}`, {
      name: 'Grill Stew',
      servings: 4,
      instructions: 'Grill it outside.',
      ingredientLines: ['2 lb chicken', '1 tsp salt'],
      method: 'grill',
    });
    assert.deepEqual([edited.id, edited.name, edited.servings, edited.rating], [stew, 'Grill Stew', 4, 5]);
    assert.deepEqual(edited.ingredients.map((ingredient: any) => ingredient.original), ['2 lb chicken', '1 tsp salt']);
    assert.deepEqual(edited.tags.filter((tag: any) => tag.kind === 'method').map((tag: any) => tag.value), ['grill']);
    assert.equal(await status(NEIGHBOR, 'PUT', `/recipes/${stew}`, { name: 'x', servings: 1, ingredientLines: ['1 egg'] }), 404);
  });
});

describe('generated recipes', () => {
  const requests: [string, HouseholdProfile][] = [];
  const writer = createApp({
    importer: {
      ...fakeImporter,
      async draftRecipe(request, profile, course, context) {
        requests.push([request, profile]);
        if (request === 'a poem') throw new ImportError('no_recipe', 'Not a recipe request');
        if (request === 'model-down') throw new ImportError('model_failed', 'The AI model call failed');
        return fakeImporter.draftRecipe(request, profile, course, context);
      },
    },
  });
  const post = (path: string, body: unknown) => {
    process.env.DEV_AUTH_EMAIL = DAD;
    return writer.request(`/api/recipes/drafts${path}`, { method: 'POST', body: JSON.stringify(body) });
  };
  const saveDraft = async (request: string) => {
    const { id, version } = (await (await post('', { request })).json()) as { id: number; version: string };
    return post(`/${id}/save`, { version });
  };

  it('saves a shared, generated recipe whose copies stay generated', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    const response = await saveDraft('  lemon chicken  ');
    assert.equal(response.status, 201);
    const recipe: any = await response.json();
    assert.deepEqual([recipe.name, recipe.sourceUrl, recipe.generated, recipe.shared], ['Draft lemon chicken', null, true, true]);
    const [request, profile] = requests.at(-1)!;
    assert.deepEqual([request, profile.restrictions, profile.defaultServings], ['lemon chicken', ['gluten'], 3]);
    assert.equal((await ok(DAD, 'GET', '/recipes')).recipes[0].generated, true);
    assert.equal((await ok(NEIGHBOR, 'GET', '/recipes/shared')).recipes[0].generated, true);
    assert.equal((await ok(NEIGHBOR, 'POST', `/recipes/shared/${recipe.id}/add`)).generated, true);
    assert.equal((await ok(DAD, 'POST', '/imports/url', { url: 'https://example.com/tacos' })).generated, false);
  });

  it('maps writer failures, and counts saves toward the cap', async () => {
    const refusals = [];
    for (const request of ['a poem', 'model-down']) {
      const response = await post('', { request });
      refusals.push([response.status, ((await response.json()) as { error: string }).error]);
    }
    assert.deepEqual(refusals, [[422, 'no_recipe'], [502, 'model_failed']]);
    await pool.query("UPDATE households SET import_cap_monthly = 1 WHERE name = 'Ours'");
    assert.equal((await saveDraft('lemon chicken')).status, 201);
    assert.equal((await saveDraft('beef stew')).status, 429);
    const { rows } = await pool.query('SELECT source_kind FROM import_log');
    assert.deepEqual(rows.map((row) => row.source_kind), ['generated']);
  });

  it('rejects empty, oversized, NUL and unknown-course requests before asking the writer', async () => {
    const calls = requests.length;
    for (const request of ['   ', 'x'.repeat(501), 'soup\0', undefined]) {
      assert.equal((await post('', { request })).status, 400);
    }
    assert.equal((await post('', { request: 'beans', course: 'soup' })).status, 400);
    assert.equal(requests.length, calls);
    assert.equal((await pool.query('SELECT 1 FROM recipe_drafts')).rowCount, 0);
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
        filler: false,
        weekly: false,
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

  it('plans a recipe marked weekly every week, and repick still replaces it', async () => {
    const tacos = await addRecipe(DAD, 'Tacos', ['1 lb beef']);
    for (let index = 0; index < 8; index += 1) await addRecipe(DAD, `Dish ${index}`, ['1 lb beef']);
    assert.equal((await ok(DAD, 'PATCH', `/recipes/${tacos}`, { weekly: true })).weekly, true);
    assert.equal((await ok(DAD, 'PATCH', `/recipes/${tacos}`, { rating: 1 })).weekly, true);
    for (const monday of [MONDAY, NEXT_MONDAY]) {
      await ok(DAD, 'POST', `/weeks/${monday}/generate`);
      assert.equal((await plannedNames(monday)).filter((name) => name === 'Tacos').length, 1);
    }
    const night = (await ok(DAD, 'GET', `/weeks/${MONDAY}`)).days.find((day: any) => day.meal.recipe.id === tacos).date;
    assert.notEqual((await ok(DAD, 'POST', `/meals/${night}/repick`)).meal.recipe.id, tacos);
  });

  it('rests recipes across weeks for as long as the household asked', async () => {
    await ok(DAD, 'PATCH', '/household', { preferences: { repeatWeeks: 3 } });
    const [old, recent] = [await addRecipe(DAD, 'Old', ['1 lb beef']), await addRecipe(DAD, 'Recent', ['1 lb beef'])];
    await addRecipe(DAD, 'Fresh', ['1 lb beef']);
    await plan({ '2026-12-14': old, '2026-12-21': recent });
    await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    const names = await plannedNames();
    assert.deepEqual(names.slice(0, 2).sort(), ['Fresh', 'Old']);
    assert.equal(names[2], 'Recent');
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
    const { id: draftId, version } = await ok(DAD, 'POST', '/recipes/drafts', { request: 'beans', course: 'side' });
    assert.equal((await ok(DAD, 'POST', `/recipes/drafts/${draftId}/save`, { version })).course, 'side');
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

describe('preferences', () => {
  it('starts empty, cleans what it stores, replaces the whole object and keeps it through other edits', async () => {
    assert.deepEqual((await ok(DAD, 'GET', '/me')).household.preferences, {});
    const preferences = {
      proteins: [' Chicken ', 'chicken'],
      avoidProteins: ['pork'],
      dislikes: ['Mushrooms'],
      favorites: ['Tacos'],
      maxWeeknightEffort: 2,
      methods: ['grill', 'crockpot'],
      variety: 'mix',
      repeatWeeks: 3,
      unknown: true,
    };
    const saved = await ok(DAD, 'PATCH', '/household', { preferences });
    assert.deepEqual(saved.preferences, {
      proteins: ['chicken'],
      avoidProteins: ['pork'],
      dislikes: ['mushrooms'],
      favorites: ['tacos'],
      maxWeeknightEffort: 2,
      methods: ['grill', 'crockpot'],
      variety: 'mix',
      repeatWeeks: 3,
    });
    assert.deepEqual((await ok(DAD, 'PATCH', '/household', { name: 'Renamed' })).preferences, saved.preferences);
    const replaced = { variety: 'familiar' };
    assert.deepEqual((await ok(DAD, 'PATCH', '/household', { preferences: replaced })).preferences, replaced);
    assert.deepEqual((await ok(DAD, 'GET', '/me')).household.preferences, replaced);
  });

  it('rejects values outside the limits', async () => {
    const invalid = [
      { proteins: Array.from({ length: 21 }, (_, index) => `p${index}`) },
      { dislikes: Array.from({ length: 31 }, (_, index) => `d${index}`) },
      { dislikes: ['x'.repeat(51)] },
      { dislikes: [' '] },
      { favorites: ['x'.repeat(81)] },
      { maxWeeknightEffort: 6 },
      { maxWeeknightEffort: 1.5 },
      { methods: ['microwave'] },
      { variety: 'wild' },
      { repeatWeeks: 0 },
      { repeatWeeks: 13 },
      [],
    ];
    for (const preferences of invalid) {
      assert.equal(await status(DAD, 'PATCH', '/household', { preferences }), 400, JSON.stringify(preferences));
    }
  });
});

describe('AI-planned weeks', () => {
  const defaults = { ...planningLimits };
  const NOTE = 'Quick meals first, tacos on Friday.';
  type Proposed = Omit<WeekProposal, 'usage'>;
  type Answer = (request: WeekRequest, attempt: number) => Proposed | Promise<Proposed>;

  const idOf = ({ recipes }: WeekRequest, name: string) => recipes.find((recipe) => recipe.name === name)?.id ?? -1;
  const inOrder = (request: WeekRequest, names: string[], note = NOTE): Proposed => ({
    meals: request.slots.flatMap(({ date, mealType }, index) =>
      names[index] ? [{ date, mealType, mainId: idOf(request, names[index]), sideIds: [] }] : [],
    ),
    note,
  });

  function planner(answer: Answer) {
    const requests: WeekRequest[] = [];
    const importer: Importer = {
      ...fakeImporter,
      async proposeWeek(_profile, request) {
        requests.push(request);
        return { ...(await answer(request, requests.length)), usage: { inputTokens: 3000, outputTokens: 200 } };
      },
    };
    const planned = createApp({ importer });
    const call = async (method: string, path: string, body?: unknown) => {
      process.env.DEV_AUTH_EMAIL = DAD;
      const response = await planned.request(`/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      assert.ok(response.ok, `${method} ${path} -> ${response.status} ${text}`);
      return text ? JSON.parse(text) : null;
    };
    const names = async (monday = MONDAY) =>
      (await call('GET', `/weeks/${monday}`)).days.map((day: any) => day.meal?.recipe?.name ?? day.meal?.offReason ?? null);
    return { requests, importer, call, names };
  }

  const DISHES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
  const stock = async (names = DISHES) => {
    const ids: Record<string, number> = {};
    for (const name of names) ids[name] = await addRecipe(DAD, name, [`1 lb ${name.toLowerCase()}-food`]);
    return ids;
  };
  const planLines = (lines: string[]) => lines.filter((line) => line.startsWith('planWeek '));

  beforeEach(() => setToday('2027-01-04'));
  afterEach(() => {
    setToday('2026-12-01');
    Object.assign(planningLimits, defaults);
  });

  it('plans the current week on first read, with its note and grocery list, and only once', async (t) => {
    const log = t.mock.method(console, 'log', () => {});
    await stock();
    const { call, names, requests } = planner((request) => inOrder(request, DISHES));
    const week = await call('GET', `/weeks/${MONDAY}`);
    assert.equal(week.note, NOTE);
    assert.deepEqual(week.days.map((day: any) => day.meal.recipe.name), DISHES.slice(0, 7));
    assert.equal((await pool.query('SELECT 1 FROM grocery_list_items')).rowCount, 7);
    assert.equal((await call('GET', `/weeks/${MONDAY}/grocery`)).items.length, 7);
    await names();
    assert.equal(requests.length, 1);
    const lines = planLines(log.mock.calls.map((entry) => String(entry.arguments[0])));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /slots=7 invalidFirst=0 invalidRetry=0 modelFailed=0 inputTokens=3000 outputTokens=200 filledByRules=0$/);
    assert.equal((await pool.query("SELECT 1 FROM import_log WHERE source_kind NOT IN ('manual')")).rowCount, 0);
  });

  it('plans this week and the next two in order, from any read, without repeating mains across them', async () => {
    await stock(Array.from({ length: 24 }, (_, index) => `Dish ${index}`));
    const { call, names, requests } = planner((request) => inOrder(request, request.recipes.map((recipe) => recipe.name)));
    const third = '2027-01-18';
    assert.equal((await call('GET', `/weeks/${third}/grocery`)).items.length, 7);
    assert.deepEqual(requests.map((request) => request.slots[0]!.date), [MONDAY, NEXT_MONDAY, third]);
    assert.deepEqual(requests.map((request) => request.history.length), [0, 7, 14]);
    const weeks = [await names(), await names(NEXT_MONDAY), await names(third)];
    assert.equal(new Set(weeks.flat()).size, 21);
    for (const monday of ['2027-01-25', '2026-12-28']) assert.deepEqual(await names(monday), Array(7).fill(null));
    assert.equal(requests.length, 3);

    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.equal(requests[3]!.history.length, 14);
    const again = await names();
    assert.ok(!again.some((name: string) => weeks[1]!.includes(name)));
  });

  it('leaves past nights of the current week alone', async () => {
    await stock();
    setToday('2027-01-07');
    const { names, requests } = planner((request) => inOrder(request, DISHES));
    assert.deepEqual(await names(), [null, null, null, 'A', 'B', 'C', 'D']);
    assert.equal(requests[0]!.slots.length, 4);
  });

  it('keeps meals placed by hand, off nights and pegs, and tells the model about them', async () => {
    const ids = await stock();
    await ok(DAD, 'PUT', '/template/4', { kind: 'off', offReason: 'Date night' });
    await ok(DAD, 'PUT', '/template/5', { kind: 'recipe', recipeId: ids.H });
    await plan({ [TUESDAY]: ids.I! });
    const { names, requests } = planner((request) => inOrder(request, DISHES));
    assert.deepEqual(await names(), ['A', 'I', 'B', 'C', 'Date night', 'H', 'D']);
    assert.equal(requests[0]!.slots.length, 4);
    assert.deepEqual(
      requests[0]!.planned.map(({ dishes, offReason }) => offReason ?? dishes[0]).sort(),
      ['Date night', 'H', 'I'],
    );
    assert.ok(!requests[0]!.recipes.some((recipe) => ['H', 'I'].includes(recipe.name)));
  });

  it('plans again by replacing only its own picks from today on', async () => {
    const ids = await stock([...DISHES, 'J', 'K', 'L', 'M', 'N']);
    const side = await addRecipe(DAD, 'Slaw Side', ['1 lb slaw']);
    await ok(DAD, 'PUT', '/template/6', { kind: 'recipe', recipeId: ids.G });
    const { call, names, requests } = planner((request, attempt) =>
      attempt === 1 ? inOrder(request, DISHES) : inOrder(request, ['K', 'L', 'M', 'N'], 'A fresh week.'),
    );
    assert.deepEqual(await names(), ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    setToday(TUESDAY);
    await call('POST', '/meals/swap', { dateA: '2027-01-08', dateB: '2027-01-09' });
    await call('DELETE', `/meals/${WEDNESDAY}`);
    const week = await call('POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await names(), ['A', 'K', null, 'L', 'F', 'E', 'G']);
    assert.equal(week.note, 'A fresh week.');
    assert.deepEqual(requests[1]!.replacing, ['B', 'D']);
    assert.deepEqual(week.days.map((day: any) => day.meal?.auto ?? null), [true, true, null, true, false, false, false]);

    await call('POST', `/meals/${TUESDAY}/sides`, { recipeId: side });
    await call('PUT', '/meals/2027-01-07', { offReason: 'Party' });
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await names(), ['A', 'K', null, 'Party', 'F', 'E', 'G']);
    assert.equal(requests.length, 2);
    const labels = (await call('GET', `/weeks/${MONDAY}/grocery`)).items.map((item: any) => item.label);
    assert.deepEqual(labels.sort(), ['a-food', 'e-food', 'f-food', 'g-food', 'k-food', 'slaw']);
  });

  it('keeps every kind of manual choice when planning again, and everything from before release', async () => {
    const ids = await stock();
    await plan({ [MONDAY]: ids.I! });
    const { call, names, requests } = planner((request) => inOrder(request, request.recipes.map((recipe) => recipe.name)));
    await names();
    await call('POST', `/meals/${TUESDAY}/repick`);
    await call('PUT', `/meals/${WEDNESDAY}`, { status: 'made' });
    await call('PUT', '/meals/2027-01-07', { notes: 'Grandma visits' });
    const before = await names();
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual((await names()).slice(0, 4), before.slice(0, 4));
    assert.equal(requests.at(-1)!.slots.length, 3);
  });

  it('limits requested AI plans per month, then plans again with the rules', async () => {
    await stock();
    const { call, names, requests } = planner((request) => inOrder(request, ['A', 'A', 'B']));
    await pool.query("UPDATE households SET import_cap_monthly = 0 WHERE name = 'Ours'");
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.equal(requests.length, 2);
    assert.equal((await pool.query('SELECT 1 FROM plan_log')).rowCount, 1);
    await pool.query("INSERT INTO plan_log (household_id) SELECT h.id FROM households h, generate_series(1, 18) WHERE h.name = 'Ours'");
    const weeks = [MONDAY, NEXT_MONDAY, '2027-01-18', '2027-01-25'];
    await Promise.all(weeks.map((monday) => call('POST', `/weeks/${monday}/generate`)));
    assert.equal((await pool.query('SELECT 1 FROM plan_log')).rowCount, 20);
    assert.ok(requests.length <= 4);
    assert.ok(!(await names()).includes(null));
    await pool.query("UPDATE plan_log SET created_at = now() - interval '40 days'");
    const spent = requests.length;
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.ok(requests.length > spent);
  });

  it('plans on request only from this week to eight weeks ahead', async () => {
    await stock();
    const path = (monday: string) => `/weeks/${monday}/generate`;
    assert.equal(await status(DAD, 'POST', path('2026-12-28')), 400);
    assert.equal(await status(DAD, 'POST', path('2027-03-08')), 400);
    assert.equal(await status(DAD, 'POST', path('2027-03-01')), 200);
  });

  it('asks the model at most once for an automatic plan, even when saving failed', async () => {
    await stock();
    const { names, requests } = planner((request) => inOrder(request, DISHES));
    await pool.query('INSERT INTO planned_weeks (household_id, week_start, model_asked_at) SELECT id, $1, now() FROM households', [MONDAY]);
    assert.ok(!(await names()).includes(null));
    assert.equal(requests.length, 0);
  });

  it('lets Clear win over a plan that is still being made', async () => {
    await stock();
    let clearNow = false;
    const { call, names } = planner(async (request) => {
      if (clearNow) await call('POST', `/weeks/${MONDAY}/clear`);
      return inOrder(request, DISHES);
    });
    await names();
    clearNow = true;
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.deepEqual(await names(), Array(7).fill(null));
  });

  it('follows the current template when planning again, unlike Clear', async () => {
    const ids = await stock();
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    await ok(DAD, 'PUT', '/template/1', { kind: 'off', offReason: 'Date night' });
    await ok(DAD, 'PUT', '/template/2', { kind: 'recipe', recipeId: ids.H });
    await ok(DAD, 'PUT', '/template/3', { kind: 'recipe', recipeId: ids.I });
    const { call, names } = planner((request) => inOrder(request, request.recipes.map((recipe) => recipe.name)));
    assert.deepEqual((await names()).slice(1, 4), ['Date night', 'H', 'I']);
    await call('POST', `/weeks/${MONDAY}/clear`);
    assert.deepEqual(await names(), [null, 'Date night', 'H', 'I', null, null, null]);

    await ok(DAD, 'PUT', '/template/1', { kind: 'free' });
    await ok(DAD, 'PUT', '/template/4', { kind: 'off', offReason: 'Party' });
    await pool.query("UPDATE recipe_ingredients SET allergens = '{gluten}' WHERE recipe_id = $1", [ids.H]);
    await call('POST', `/weeks/${MONDAY}/generate`);
    const again = await names();
    assert.ok(!again.includes(null) && !again.includes('H') && !again.includes('Date night'));
    assert.deepEqual([again[3], again[4]], ['I', 'Party']);
  });

  it('clears its own picks for planning by hand, and fills them again only when asked', async () => {
    const ids = await stock(DISHES.filter((name) => name !== 'I'));
    const hand = await addRecipe(DAD, 'Protein Hand', ['1 lb hand-food']);
    const autoSide = await addRecipe(DAD, 'Carb Rice Side', ['1 cup rice']);
    const ownSide = await addRecipe(DAD, 'Veg Bean Side', ['1 lb beans']);
    await ok(DAD, 'PUT', '/template/4', { kind: 'off', offReason: 'Date night' });
    await ok(DAD, 'PUT', '/template/5', { kind: 'recipe', recipeId: hand });
    const { call, names, requests } = planner((request) => inOrder(request, DISHES));
    assert.deepEqual(await names(), ['A', 'B', 'C', 'D', 'Date night', 'Protein Hand', 'E']);
    const saturday = '2027-01-09';
    const sides = async () => (await call('GET', `/weeks/${MONDAY}`)).days[5].meal.sides.map((side: any) => side.id);
    assert.deepEqual((await sides()).sort(), [autoSide, ownSide].sort());
    await call('DELETE', `/meals/${saturday}/sides/${ownSide}`);
    await call('POST', `/meals/${saturday}/sides`, { recipeId: ownSide });
    await call('PUT', `/meals/${WEDNESDAY}`, { recipeId: ids.H });
    setToday(TUESDAY);

    const cleared = await call('POST', `/weeks/${MONDAY}/clear`);
    assert.equal(cleared.note, null);
    const expected = ['A', null, 'H', null, 'Date night', 'Protein Hand', null];
    assert.deepEqual(cleared.days.map((day: any) => day.meal?.recipe?.name ?? day.meal?.offReason ?? null), expected);
    assert.deepEqual((await sides()).sort(), [autoSide, ownSide].sort());
    const labels = (await call('GET', `/weeks/${MONDAY}/grocery`)).items.map((item: any) => item.label);
    assert.deepEqual(labels.sort(), ['a-food', 'beans', 'h-food', 'hand-food', 'rice']);
    assert.deepEqual(await names(), expected);
    assert.equal(requests.length, 1);

    await call('POST', `/weeks/${MONDAY}/generate`);
    const again = await names();
    assert.ok(!again.includes(null));
    assert.deepEqual([again[0], again[2], again[4], again[5]], ['A', 'H', 'Date night', 'Protein Hand']);
  });

  it('lets a week be planned by hand from the start', async () => {
    await stock();
    const { call, names, requests } = planner((request) => inOrder(request, DISHES));
    await call('POST', `/weeks/${MONDAY}/clear`);
    assert.deepEqual(await names(), Array(7).fill(null));
    assert.equal(requests.length, 0);
    assert.equal(await status(NEIGHBOR, 'POST', `/weeks/${TUESDAY}/clear`), 400);
  });

  it('never refills a night the user cleared, until they fill it themselves', async () => {
    const ids = await stock();
    const { call, names, requests } = planner((request) => inOrder(request, request.recipes.map((recipe) => recipe.name)));
    await names();
    await call('DELETE', `/meals/${TUESDAY}`);
    assert.equal((await names())[1], null);
    assert.equal(requests.length, 1);
    await call('POST', `/weeks/${MONDAY}/generate`);
    assert.equal((await names())[1], null);
    await call('PUT', `/meals/${TUESDAY}`, { recipeId: ids.I });
    assert.equal((await names())[1], 'I');
    assert.equal((await pool.query('SELECT 1 FROM cleared_slots')).rowCount, 0);
  });

  it('shows the model only safe, wanted recipes and refuses the rest even when it insists', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    await ok(DAD, 'PATCH', '/household', { preferences: { dislikes: ['mushrooms'] } });
    await stock();
    const pasta = await addRecipe(DAD, 'Pasta', ['1 lb flour']);
    const risotto = await addRecipe(DAD, 'Risotto', ['1 lb mushroom']);
    const insist = [pasta, risotto, 999_999];
    const { names, requests } = planner((request) => ({
      meals: request.slots.map(({ date, mealType }, index) => ({ date, mealType, mainId: insist[index % 3]!, sideIds: [pasta] })),
      note: 'Trust me.',
    }));
    const week = await names();
    assert.ok(week.every((name: string) => DISHES.includes(name)));
    assert.equal(new Set(week).size, 7);
    assert.equal(requests.length, 2);
    assert.ok(!requests[0]!.recipes.some((recipe) => ['Pasta', 'Risotto'].includes(recipe.name)));
    assert.equal(requests[1]!.problems.length, 7);
  });

  it('asks again only for the nights that broke a rule, keeping the rest', async () => {
    await stock();
    const { call, requests } = planner((request, attempt) =>
      attempt === 1 ? inOrder(request, ['A', 'A', 'B', 'C', 'D', 'E', 'F']) : inOrder(request, ['G']),
    );
    const week = await call('GET', `/weeks/${MONDAY}`);
    const names = week.days.map((day: any) => day.meal.recipe.name);
    assert.deepEqual([...names].sort(), ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    assert.deepEqual([requests.length, requests[1]!.slots.length], [2, 1]);
    assert.match(requests[1]!.problems.join(), /already on this week/);
    assert.equal(week.note, NOTE);
  });

  it('falls back to the rules when the model fails or takes too long', async () => {
    await stock();
    const failing = planner(() => {
      throw new ImportError('model_failed', 'The AI model call failed');
    });
    assert.equal(new Set(await failing.names()).size, 7);
    assert.equal(failing.requests.length, 1);
    assert.equal((await failing.call('GET', `/weeks/${MONDAY}`)).note, null);

    Object.assign(planningLimits, { modelMs: 100 });
    const hanging = planner(() => new Promise(() => {}));
    const started = Date.now();
    const next = await hanging.names(NEXT_MONDAY);
    assert.ok(!next.includes(null) && Date.now() - started < 2000);
  });

  it('plans once when several devices read at the same moment', async () => {
    await stock();
    Object.assign(planningLimits, { pollMs: 10 });
    const { call, requests } = planner(async (request) => {
      await sleep(100);
      return inOrder(request, DISHES);
    });
    const paths = [`/weeks/${MONDAY}`, `/weeks/${MONDAY}/grocery`, `/weeks/${MONDAY}`, `/weeks/${MONDAY}/grocery`];
    const [week, list, otherWeek, otherList] = await Promise.all(paths.map((path) => call('GET', path)));
    assert.equal(requests.length, 1);
    assert.deepEqual([week, list], [otherWeek, otherList]);
    assert.ok(week.days.every((day: any) => day.meal));
    assert.equal(list.items.length, 7);
  });

  it('respects what the user changes while the model is thinking', async () => {
    const ids = await stock();
    await plan({ [WEDNESDAY]: ids.H! });
    const { names, call } = planner(async (request) => {
      await call('PUT', `/meals/${MONDAY}`, { recipeId: ids.B });
      await call('DELETE', `/meals/${WEDNESDAY}`);
      return inOrder(request, DISHES);
    });
    const week = await names();
    assert.deepEqual([week[0], week[2]], ['B', null]);
    assert.equal(week.filter((name: string) => name === 'B').length, 1);
    assert.equal(week.filter((name: string | null) => name === null).length, 1);
  });

  it('waits for recipes and for a running starter instead of marking the week planned', async () => {
    const { names, requests } = planner((request) => inOrder(request, DISHES));
    assert.deepEqual(await names(), Array(7).fill(null));
    await stock();
    await pool.query("UPDATE households SET starter_running_until = now() + interval '1 minute'");
    assert.deepEqual(await names(), Array(7).fill(null));
    assert.equal(requests.length, 0);
    await pool.query('UPDATE households SET starter_running_until = NULL');
    assert.ok(!(await names()).includes(null));
  });

  it('keeps the grocery list current, with checks and manual items, as the planned week changes', async () => {
    await stock();
    const { call, names } = planner((request) => inOrder(request, DISHES));
    await names();
    const list = await call('GET', `/weeks/${MONDAY}/grocery`);
    const kept = list.items.find((item: any) => item.label === 'b-food');
    await call('PUT', `/grocery/items/${kept.id}/check`, { checked: true });
    await call('POST', `/weeks/${MONDAY}/grocery/items`, { label: 'Paper towels' });
    await call('POST', `/meals/${MONDAY}/repick`);
    const { items } = await call('GET', `/weeks/${MONDAY}/grocery`);
    assert.ok(!items.some((item: any) => item.label === 'a-food'));
    assert.equal(items.length, 8);
    assert.equal(items.find((item: any) => item.id === kept.id).checked, true);
    assert.ok(items.some((item: any) => item.label === 'Paper towels'));
  });
});

describe('starter', () => {
  type Dish = { course: Course; provides: Provides[]; protein: string; line: string };
  const PROTEINS = ['chicken', 'beef', 'turkey', 'fish'];
  const defaults = { ...starterLimits };
  const mains = (count: number, prefix = 'Main'): [string, Dish][] =>
    Array.from({ length: count }, (_, index) => [
      `${prefix} ${index}`,
      { course: 'main', provides: ['protein'], protein: PROTEINS[index % 4]!, line: '1 lb meat' },
    ]);
  const sides = (count: number): [string, Dish][] =>
    Array.from({ length: count }, (_, index) => [
      `Side ${index}`,
      { course: 'side', provides: [index % 2 ? 'carb' : 'veg'], protein: 'vegetarian', line: '1 cup plants' },
    ]);

  function kitchen(dishes: [string, Dish][], broken: string[] = []) {
    const menu = new Map(dishes);
    const log = { planned: [] as WantedDishes[], written: [] as string[] };
    const usual: Dish = { course: 'main', provides: ['protein'], protein: 'beef', line: '1 lb beef' };
    const importer: Importer = {
      ...fakeImporter,
      async findRecipes() {
        assert.fail('the starter must not search the web');
      },
      async planDishes(profile, wanted) {
        log.planned.push(wanted);
        const owned = profile.excludeNames.map((name) => name.toLowerCase());
        const of = (course: Course, limit: number) =>
          [...menu]
            .filter(([name, dish]) => dish.course === course && !owned.includes(name.toLowerCase()))
            .slice(0, limit)
            .map(([name]) => ({ name, course }));
        return [...of('main', wanted.mains), ...of('side', wanted.sides)];
      },
      async draftRecipe(name, profile, course) {
        log.written.push(name);
        if (broken.includes(name)) throw new ImportError('model_failed', 'The AI model call failed');
        const recipe = {
          name: menu.has(name) ? name : `Homemade ${name}`,
          sourceUrl: null,
          servings: profile.defaultServings ?? 4,
          instructions: 'Cook.',
          prepSteps: [],
          tips: [],
          ingredientLines: [(menu.get(name) ?? usual).line],
          ...(course && { course }),
        };
        return { recipe, note: null };
      },
      async enrich(raw) {
        const dish = menu.get(raw.name) ?? usual;
        const recipe = await fakeImporter.enrich({ ...raw, course: raw.course ?? dish.course });
        return { ...recipe, provides: dish.provides, tags: [{ kind: 'protein', value: dish.protein, confidence: 1 }] };
      },
    };
    const kitchenApp = createApp({ importer });
    const step = async () => {
      process.env.DEV_AUTH_EMAIL = DAD;
      const response = await kitchenApp.request('/api/starter', { method: 'POST' });
      assert.equal(response.status, 200);
      return (await response.json()) as StarterResult;
    };
    return { log, step, importer };
  }

  const imports = async () => (await pool.query('SELECT 1 FROM import_log')).rowCount;
  const ownNames = async () => (await ok(DAD, 'GET', '/recipes')).recipes.map((recipe: any) => recipe.name);

  async function shareFromNeighbor(dishes: [string, Dish][]): Promise<void> {
    for (const [name, dish] of dishes) {
      const body = { name, servings: 3, ingredientLines: [dish.line], course: dish.course };
      const { id } = await ok(NEIGHBOR, 'POST', '/recipes', body);
      await ok(NEIGHBOR, 'PATCH', `/recipes/${id}`, { shared: true, provides: dish.provides });
      await pool.query("INSERT INTO recipe_tags (recipe_id, kind, value) VALUES ($1, 'protein', $2)", [id, dish.protein]);
      await pool.query('UPDATE recipes SET generated = true WHERE id = $1', [id]);
    }
  }

  afterEach(() => {
    Object.assign(starterLimits, defaults);
    setToday('2026-12-01');
  });

  it('fills an empty box, after which a new household can plan its week around an off night', async () => {
    const { step, log } = kitchen([...mains(20), ...sides(12)]);
    const result = await step();
    assert.deepEqual(result, {
      mains: 10,
      sides: 6,
      targetMains: 10,
      targetSides: 6,
      added: 16,
      done: true,
      reason: 'complete',
    });
    assert.deepEqual(log.planned, [{ mains: 12, sides: 8 }]);
    assert.equal(await imports(), 17);
    const { recipes } = await ok(DAD, 'GET', '/recipes');
    assert.ok(recipes.every((recipe: any) => recipe.filler && recipe.generated && recipe.shared && !recipe.sourceUrl && recipe.servings === 3));
    assert.deepEqual(await step(), { ...result, added: 0 });
    assert.deepEqual([await imports(), log.planned.length], [17, 1]);

    await ok(DAD, 'PUT', '/template/4', { kind: 'off', offReason: 'Date night' });
    const { days } = await ok(DAD, 'POST', `/weeks/${MONDAY}/generate`);
    assert.equal(days[4].meal.offReason, 'Date night');
    const cooked = days.filter((day: any) => day.date !== days[4].date).map((day: any) => day.meal);
    assert.ok(cooked.every((meal: any) => meal.recipe && meal.sides.length === 2 && meal.missing.length === 0));
  });

  it('copies fitting shared recipes first, varied by protein, without spending the cap', async () => {
    const chicken = mains(12, 'Chicken').map(([name, dish]): [string, Dish] => [name, { ...dish, protein: 'chicken' }]);
    const others = PROTEINS.slice(1).map((protein): [string, Dish] => [
      `One ${protein}`,
      { course: 'main', provides: ['protein'], protein, line: '1 lb meat' },
    ]);
    const unwanted: [string, Dish][] = [
      ['Pork Roast', { course: 'main', provides: ['protein'], protein: 'pork', line: '1 lb meat' }],
      ['Stroganoff', { course: 'main', provides: ['protein'], protein: 'beef', line: '1 lb mushroom' }],
      ['Breaded Fish', { course: 'main', provides: ['protein'], protein: 'fish', line: '1 cup flour' }],
    ];
    await shareFromNeighbor([...unwanted, ...chicken, ...others, ...sides(8)]);
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    await ok(DAD, 'PATCH', '/household', { preferences: { avoidProteins: ['pork'], dislikes: ['mushrooms'] } });
    const { step, log } = kitchen([]);
    const result = await step();
    assert.deepEqual([result.mains, result.sides, result.added, result.reason], [10, 6, 16, 'complete']);
    const names = await ownNames();
    for (const [name] of others) assert.ok(names.includes(name), name);
    for (const [name] of unwanted) assert.ok(!names.includes(name), name);
    const { recipes } = await ok(DAD, 'GET', '/recipes');
    const covering = (component: string) =>
      recipes.filter((recipe: any) => recipe.course === 'side' && recipe.provides.includes(component)).length;
    assert.deepEqual([covering('veg'), covering('carb')], [3, 3]);
    assert.deepEqual([log.planned, log.written], [[], []]);
    assert.equal((await pool.query("SELECT 1 FROM import_log l JOIN households h ON h.id = l.household_id WHERE h.name = 'Ours'")).rowCount, 0);
  });

  it('leaves room for favorites and fills it from shared recipes when one cannot be written', async () => {
    await shareFromNeighbor([...mains(12), ...sides(6), ['Beef Tacos', mains(1)[0]![1]]]);
    await ok(DAD, 'PATCH', '/household', { preferences: { favorites: ['taco', 'meatloaf', 'lasagna'] } });
    const { step, log } = kitchen([], ['lasagna']);
    const result = await step();
    assert.deepEqual([result.mains, result.reason], [10, 'complete']);
    assert.deepEqual(log.written.sort(), ['lasagna', 'meatloaf']);
    const names = await ownNames();
    assert.ok(names.includes('Beef Tacos') && names.includes('Homemade meatloaf'));
    assert.ok((await ok(DAD, 'GET', '/recipes')).recipes.every((recipe: any) => !recipe.filler));
  });

  it('marks only what it wrote on its own as filler, and writes less when the household has recipes', async () => {
    for (let index = 0; index < 4; index += 1) await addRecipe(DAD, `Ours ${index}`, ['1 lb beef']);
    const { id: draftId, version } = await ok(DAD, 'POST', '/recipes/drafts', { request: 'tacos' });
    await ok(DAD, 'POST', `/recipes/drafts/${draftId}/save`, { version });
    const { step } = kitchen([...mains(20), ...sides(12)]);
    const result = await step();
    assert.deepEqual([result.mains, result.added], [10, 11]);
    const { recipes } = await ok(DAD, 'GET', '/recipes');
    const filler = recipes.filter((recipe: any) => recipe.filler).map((recipe: any) => recipe.name);
    assert.equal(filler.length, 11);
    assert.ok(filler.every((name: string) => /^(Main|Side) /.test(name)));
    const copied = await ok(NEIGHBOR, 'POST', `/recipes/shared/${recipes.find((recipe: any) => recipe.filler).id}/add`);
    assert.equal(copied.filler, false);
  });

  it('scales the mains target to how often recipes may repeat and how many nights are cooked', async () => {
    const target = async (repeatWeeks?: number) => {
      await ok(DAD, 'PATCH', '/household', { preferences: { repeatWeeks } });
      return (await kitchen([]).step()).targetMains;
    };
    assert.deepEqual([await target(), await target(1), await target(2), await target(4)], [10, 10, 14, 20]);
    for (const weekday of [4, 5]) await ok(DAD, 'PUT', `/template/${weekday}`, { kind: 'off' });
    await ok(DAD, 'PUT', '/template/0?mealType=lunch', { kind: 'off' });
    assert.deepEqual([await target(2), await target(3)], [10, 15]);
  });

  it('lets a favorite be a side, even when the box has enough sides', async () => {
    await shareFromNeighbor(sides(6));
    await ok(DAD, 'PATCH', '/household', { preferences: { favorites: ['mashed potatoes'] } });
    const potatoes: Dish = { course: 'side', provides: ['carb'], protein: 'vegetarian', line: '1 lb potatoes' };
    const { step } = kitchen([['mashed potatoes', potatoes], ...mains(20)]);
    const result = await step();
    assert.deepEqual([result.mains, result.sides, result.reason], [10, 7, 'complete']);
    const { recipes } = await ok(DAD, 'GET', '/recipes');
    assert.equal(recipes.find((recipe: any) => recipe.name === 'mashed potatoes').course, 'side');
  });

  it('skips dishes that fail to write and replaces them, in the same step or the next', async () => {
    await ok(DAD, 'PATCH', '/household', { preferences: { favorites: ['pho'] } });
    const broken = ['Main 0', 'Main 1', 'Main 2', 'Main 3', 'Side 0', 'pho'];
    const dishes = [...mains(20), ...sides(12)];
    const first = await kitchen(dishes, broken).step();
    assert.deepEqual([first.mains, first.sides, first.done, first.reason], [7, 6, false, null]);
    const second = await kitchen(dishes, ['pho']).step();
    assert.deepEqual([second.mains, second.sides, second.reason], [10, 6, 'complete']);
  });

  it('stops cleanly at the import cap and keeps what it added', async () => {
    await pool.query("UPDATE households SET import_cap_monthly = 5 WHERE name = 'Ours'");
    const { step, log } = kitchen([...mains(20), ...sides(12)]);
    const result = await step();
    assert.deepEqual([result.mains + result.sides, result.added, result.done, result.reason], [4, 4, true, 'import_cap_reached']);
    assert.equal(log.written.length, 4);
    assert.equal(await imports(), 5);
    assert.deepEqual(await step(), { ...result, added: 0 });
  });

  it('reports when nothing more turns up', async () => {
    const { step } = kitchen([...mains(2)]);
    const first = await step();
    assert.deepEqual([first.mains, first.added, first.done, first.reason], [2, 2, false, null]);
    const second = await step();
    assert.deepEqual([second.mains, second.added, second.done, second.reason], [2, 0, true, 'no_more_found']);
  });

  it('drops recipes the household cannot use, and wants no sides for protein-only meals', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Mom', restrictions: ['gluten'] });
    await ok(DAD, 'PATCH', '/household', { mealComponents: ['protein'], preferences: { avoidProteins: ['beef'] } });
    const breaded: [string, Dish] = ['Breaded', { course: 'main', provides: ['protein'], protein: 'fish', line: '1 cup flour' }];
    const { step, log } = kitchen([breaded, ...mains(4), ...sides(4)]);
    const result = await step();
    assert.deepEqual([result.mains, result.sides, result.targetSides], [3, 0, 0]);
    assert.equal(log.planned[0]!.sides, 0);
    assert.deepEqual((await ownNames()).sort(), ['Main 0', 'Main 2', 'Main 3']);
  });

  it('refuses to write what breaks any member\'s restriction, even someone who rarely eats along', async () => {
    await ok(DAD, 'POST', '/members', { name: 'Son', restrictions: ['gluten'], usuallyEats: false });
    const breaded: [string, Dish] = ['Breaded', { course: 'main', provides: ['protein'], protein: 'fish', line: '1 cup flour' }];
    const { step, log } = kitchen([breaded, ...mains(2)]);
    await step();
    assert.ok(log.written.includes('Breaded'));
    assert.deepEqual((await ownNames()).sort(), ['Main 0', 'Main 1']);
    await ok(DAD, 'POST', '/members', { name: 'Aunt', restrictions: ['vegetarian'], usuallyEats: false });
    await pool.query('DELETE FROM recipes');
    await kitchen(mains(2)).step();
    assert.deepEqual(await ownNames(), []);
  });

  it('runs one step at a time per household, and recovers from one that died', async () => {
    const { step, log } = kitchen([...mains(20), ...sides(12)]);
    const results = await Promise.all([step(), step()]);
    const [idle, busy] = results.sort((a, b) => a.added - b.added);
    assert.deepEqual([idle!.added, idle!.done, idle!.reason, idle!.targetMains], [0, false, null, 10]);
    assert.deepEqual([busy!.added, busy!.reason, log.planned.length], [16, 'complete', 1]);
    assert.equal((await ownNames()).length, 16);

    await pool.query('DELETE FROM recipes');
    const leaseFor = (offset: string) =>
      pool.query('UPDATE households SET starter_running_until = now() + $1::interval', [offset]);
    await leaseFor('1 minute');
    assert.deepEqual((await step()).added, 0);
    await leaseFor('-1 second');
    assert.equal((await step()).added, 16);
    assert.equal((await pool.query('SELECT 1 FROM households WHERE starter_running_until IS NOT NULL')).rowCount, 1);
  });

  it('starts nothing it cannot finish, but keeps a write that runs long and stays claimed until then', async () => {
    Object.assign(starterLimits, { stepMs: 200, writeMs: 100 });
    const { importer } = kitchen([...mains(20), ...sides(12)]);
    const release = Promise.withResolvers<void>();
    let started = 0;
    const slow: Importer = {
      ...importer,
      async draftRecipe(...request) {
        started += 1;
        await release.promise;
        return importer.draftRecipe(...request);
      },
    };
    const slowApp = createApp({ importer: slow });
    process.env.DEV_AUTH_EMAIL = DAD;
    const step = async () => (await (await slowApp.request('/api/starter', { method: 'POST' })).json()) as StarterResult;
    const long = step();
    await sleep(300);
    const other = await step();
    assert.deepEqual([other.added, other.done, other.reason], [0, false, null]);
    release.resolve();
    const result = await long;
    assert.deepEqual([result.added, result.done, started], [8, false, 8]);
    assert.equal((await ownNames()).length, 8);
    assert.equal(await imports(), 9);
  });

  it('never copies a recipe another family typed in', async () => {
    await shareFromNeighbor([['Written', mains(1)[0]![1]], ['Linked', mains(1)[0]![1]], ['Typed', mains(1)[0]![1]]]);
    await pool.query("UPDATE recipes SET generated = false WHERE name <> 'Written'");
    await pool.query("UPDATE recipes SET source_url = 'https://example.com/linked' WHERE name = 'Linked'");
    await kitchen([]).step();
    assert.deepEqual((await ownNames()).sort(), ['Linked', 'Written']);
  });

  it('holds automatic planning until the box is done', async () => {
    setToday('2027-01-04');
    const box = kitchen([...mains(3)]);
    assert.equal((await box.step()).done, false);
    assert.deepEqual(await plannedNames(), Array(7).fill(null));
    assert.equal((await box.step()).done, true);
    assert.equal((await plannedNames()).filter(Boolean).length, 3);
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

  it('follows staples and household size without a rebuild, except on a shopped list', async () => {
    const recipe = await ok(DAD, 'GET', `/recipes/${await addRecipe(DAD, 'Stew', ['1 lb beef', '1 tsp salt'])}`);
    await plan({ [MONDAY]: recipe.id, [NEXT_MONDAY]: recipe.id });
    await ok(DAD, 'PUT', `/weeks/${NEXT_MONDAY}/grocery/shopped`, { shopped: true });
    const lines = async (monday = MONDAY) =>
      (await ok<GroceryList>(DAD, 'GET', `/weeks/${monday}/grocery`)).items.map((item) => [item.label, item.quantity]);
    const salt = `/pantry/${recipe.ingredients[1].ingredientId}`;
    await ok(DAD, 'PUT', salt);
    assert.deepEqual(await lines(), [['beef', 1]]);
    await ok(DAD, 'DELETE', salt);
    await ok(DAD, 'PATCH', '/household', { defaultServings: 6 });
    assert.deepEqual(await lines(), [['beef', 2], ['salt', 2]]);
    assert.deepEqual(await lines(NEXT_MONDAY), [['beef', 1], ['salt', 1]]);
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

  it('rolls a meal onto a night Cumin planned next week, but never onto one a person or a shopped list holds', async () => {
    const salad = await addRecipe(DAD, 'Salad', ['2 cup spinach']);
    const fish = await addRecipe(DAD, 'Fish', ['1 lb salmon']);
    const mine = await addRecipe(DAD, 'Mine', ['1 lb beef']);
    await addRecipe(DAD, 'Filler', ['1 lb pork']);
    const rolled = '2027-01-12';
    await plan({ [MONDAY]: salad, [TUESDAY]: fish });
    await shop();
    await ok(DAD, 'PUT', `/meals/${MONDAY}`, { status: 'deferred' });
    const replacement = async () =>
      (await ok(DAD, 'GET', `/meals/${MONDAY}/use-up`)).options.find((option: any) => option.type === 'replace');

    await plan({ [rolled]: mine });
    assert.equal(await replacement(), undefined);
    await pool.query('UPDATE meals SET auto = true WHERE date = $1', [rolled]);
    await ok(DAD, 'PUT', `/weeks/${NEXT_MONDAY}/grocery/shopped`, { shopped: true });
    assert.equal(await replacement(), undefined);
    await ok(DAD, 'PUT', `/weeks/${NEXT_MONDAY}/grocery/shopped`, { shopped: false });

    assert.equal((await replacement()).displacedTo, rolled);
    await ok(DAD, 'POST', `/meals/${MONDAY}/use-up/apply`, { type: 'replace', date: TUESDAY });
    const { days } = await ok(DAD, 'GET', `/weeks/${NEXT_MONDAY}`);
    assert.deepEqual([days[1].meal.recipe.name, days[1].meal.auto], ['Fish', false]);
    assert.deepEqual((await ok(DAD, 'GET', `/weeks/${NEXT_MONDAY}/grocery`)).items, []);
    assert.equal((await plannedNames())[1], 'Salad');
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
