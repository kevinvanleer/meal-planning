import { Hono } from 'hono';
import { etag } from 'hono/etag';
import { z } from 'zod';
import { lockHousehold, pool, tx } from '../db.ts';
import {
  awaitsFirstBuild,
  checkItem,
  getGroceryList,
  getItem,
  rebuildGroceryList,
  syncUpcomingLists,
  touchList,
  touchListOfItem,
  uncheckItem,
} from '../grocery.ts';
import { fail, idSchema, mondaySchema, readBody, readParam } from '../http.ts';
import type { AppEnv } from '../http.ts';
import { AISLES } from '../import/types.ts';
import type { Importer } from '../import/types.ts';
import { createShoppingPage } from '../instacart.ts';
import { planBeforeReading } from '../weekPlanning.ts';

const MAX_MANUAL_ITEMS = 200;

const manualItem = z.object({
  label: z.string().trim().min(1).max(200),
  quantity: z.number().positive().max(100_000).nullable().default(null),
  unit: z.string().trim().toLowerCase().min(1).max(50).nullable().default(null),
  aisle: z.enum(AISLES).default('other'),
});

async function rebuild(householdId: number, monday: string): Promise<void> {
  await tx(async (client) => {
    await lockHousehold(client, householdId);
    await rebuildGroceryList(client, householdId, monday);
  });
}

async function buildIfMissing(householdId: number, monday: string): Promise<void> {
  if (await awaitsFirstBuild(pool, householdId, monday)) await rebuild(householdId, monday);
}

export function groceryRoutes(importer: Importer) {
  const app = new Hono<AppEnv>();

  app.get('/weeks/:monday/grocery', etag(), async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const householdId = c.get('householdId');
    await planBeforeReading(householdId, monday, importer);
    await buildIfMissing(householdId, monday);
    return c.json(await getGroceryList(pool, householdId, monday));
  });

  app.post('/weeks/:monday/grocery/rebuild', async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const householdId = c.get('householdId');
    await rebuild(householdId, monday);
    return c.json(await getGroceryList(pool, householdId, monday));
  });

  app.post('/weeks/:monday/grocery/items', async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const body = await readBody(c, manualItem);
    const householdId = c.get('householdId');
    await buildIfMissing(householdId, monday);
    const item = await tx(async (client) => {
      const list = await touchList(client, householdId, monday);
      const manualItems = await client.query<{ count: number }>(
        'SELECT count(*)::int FROM grocery_list_items WHERE list_id = $1 AND manual',
        [list.id],
      );
      if (manualItems.rows[0]!.count >= MAX_MANUAL_ITEMS) fail(409, 'item_limit_reached');
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO grocery_list_items (list_id, label, quantity, unit, aisle, manual)
         VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
        [list.id, body.label, body.quantity, body.unit, body.aisle],
      );
      return getItem(client, rows[0]!.id);
    });
    return c.json(item, 201);
  });

  app.put('/weeks/:monday/grocery/shopped', async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const { shopped } = await readBody(c, z.object({ shopped: z.boolean() }));
    const householdId = c.get('householdId');
    await buildIfMissing(householdId, monday);
    await tx(async (client) => {
      const list = await touchList(client, householdId, monday);
      await client.query(
        'UPDATE grocery_lists SET shopped_at = CASE WHEN $2 THEN COALESCE(shopped_at, now()) END WHERE id = $1',
        [list.id, shopped],
      );
    });
    return c.json(await getGroceryList(pool, householdId, monday));
  });

  app.delete('/grocery/items/:id', async (c) => {
    const id = readParam(c, 'id', idSchema);
    await tx(async (client) => {
      if (!(await touchListOfItem(client, c.get('householdId'), id))) fail(404, 'not_found');
      await client.query('DELETE FROM grocery_list_items WHERE id = $1', [id]);
    });
    return c.body(null, 204);
  });

  app.put('/grocery/items/:id/check', async (c) => {
    const id = readParam(c, 'id', idSchema);
    const { checked } = await readBody(c, z.object({ checked: z.boolean() }));
    const userId = c.get('user').id;
    const item = await tx(async (client) => {
      if (!(await touchListOfItem(client, c.get('householdId'), id))) fail(404, 'not_found');
      const claimed = checked ? await checkItem(client, id, userId) : true;
      if (!checked) await uncheckItem(client, id);
      const current = await getItem(client, id);
      if (!current) fail(404, 'not_found');
      if (!claimed && current.checkedById !== userId) {
        fail(409, 'already_checked', { checkedBy: current.checkedBy, checkedAt: current.checkedAt });
      }
      return current;
    });
    return c.json(item);
  });

  app.get('/pantry', async (c) => {
    const { rows } = await pool.query(
      `SELECT i.id AS "ingredientId", i.name, i.aisle
       FROM pantry_staples p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.household_id = $1 ORDER BY i.name`,
      [c.get('householdId')],
    );
    return c.json({ staples: rows });
  });

  app.put('/pantry/:ingredientId', async (c) => {
    const ingredientId = readParam(c, 'ingredientId', idSchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { rowCount } = await client.query(
        `INSERT INTO pantry_staples (household_id, ingredient_id)
         SELECT $1, i.id FROM ingredients i
         WHERE i.id = $2 AND (
           EXISTS (
             SELECT 1 FROM recipe_ingredients ri JOIN recipes r ON r.id = ri.recipe_id
             WHERE ri.ingredient_id = i.id AND r.household_id = $1)
           OR EXISTS (
             SELECT 1 FROM grocery_list_items gi JOIN grocery_lists l ON l.id = gi.list_id
             WHERE gi.ingredient_id = i.id AND l.household_id = $1))
         ON CONFLICT (household_id, ingredient_id) DO UPDATE SET ingredient_id = EXCLUDED.ingredient_id`,
        [householdId, ingredientId],
      );
      if (rowCount === 0) fail(404, 'not_found');
      await syncUpcomingLists(client, householdId);
    });
    return c.body(null, 204);
  });

  app.delete('/pantry/:ingredientId', async (c) => {
    const ingredientId = readParam(c, 'ingredientId', idSchema);
    const householdId = c.get('householdId');
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      await client.query('DELETE FROM pantry_staples WHERE household_id = $1 AND ingredient_id = $2', [
        householdId,
        ingredientId,
      ]);
      await syncUpcomingLists(client, householdId);
    });
    return c.body(null, 204);
  });

  app.post('/weeks/:monday/instacart', async (c) => {
    const monday = readParam(c, 'monday', mondaySchema);
    const apiKey = process.env.INSTACART_API_KEY;
    if (!apiKey) fail(501, 'not_configured');
    const householdId = c.get('householdId');
    await buildIfMissing(householdId, monday);
    const { items } = await getGroceryList(pool, householdId, monday);
    const unchecked = items.filter((item) => !item.checked);
    if (unchecked.length === 0) fail(409, 'nothing_to_buy');
    return c.json({ url: await createShoppingPage(monday, unchecked, apiKey) });
  });

  return app;
}
