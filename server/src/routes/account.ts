import { Hono } from 'hono';
import { z } from 'zod';
import { isAdmin } from '../auth.ts';
import { lockHousehold, pool, tx } from '../db.ts';
import type { Db } from '../db.ts';
import { syncUpcomingLists } from '../grocery.ts';
import { callImporter, fail, idSchema, mealTypesSchema, providesSchema, readBody, readParam } from '../http.ts';
import type { AppEnv, User } from '../http.ts';
import { reserveImport } from '../importCap.ts';
import { ALLERGENS, METHODS, VARIETIES } from '../import/types.ts';
import type { Importer, MealType, Preferences, Provides } from '../import/types.ts';

type Household = {
  id: number;
  name: string;
  defaultServings: number;
  cuisines: string[];
  tasteText: string | null;
  importCapMonthly: number;
  mealTypes: MealType[];
  mealComponents: Provides[];
  preferences: Preferences;
};

type Member = { id: number; name: string; restrictions: string[]; usuallyEats: boolean };

const HOUSEHOLD_COLUMNS = `id, name, default_servings AS "defaultServings", cuisines,
  taste_text AS "tasteText", import_cap_monthly AS "importCapMonthly",
  meal_types AS "mealTypes", meal_components AS "mealComponents", preferences`;
const MEMBER_COLUMNS = `id, name, restrictions, usually_eats AS "usuallyEats"`;

const RESTRICTIONS = [...ALLERGENS, 'vegetarian', 'vegan'] as const;
const MAX_MEMBERS = 20;
const MAX_CUISINES = 50;

const nameSchema = z.string().trim().min(1).max(200);
const servingsSchema = z.number().int().min(1).max(50);
const cuisinesSchema = z.array(z.string().trim().toLowerCase().min(1).max(50)).max(MAX_CUISINES);
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

const foodList = (maxItems: number, maxLength: number) =>
  z
    .array(z.string().trim().toLowerCase().min(1).max(maxLength))
    .max(maxItems)
    .transform((values) => [...new Set(values)])
    .optional();
const preferencesSchema = z.object({
  proteins: foodList(20, 50),
  avoidProteins: foodList(20, 50),
  dislikes: foodList(30, 50),
  favorites: foodList(20, 80),
  maxWeeknightEffort: z.number().int().min(1).max(5).optional(),
  methods: z
    .array(z.enum(METHODS))
    .max(METHODS.length)
    .transform((values) => [...new Set(values)])
    .optional(),
  variety: z.enum(VARIETIES).optional(),
  repeatWeeks: z.number().int().min(1).max(12).optional(),
});

const householdCreate = z.object({ name: nameSchema, defaultServings: servingsSchema.default(3) });
const householdPatch = z.object({
  name: nameSchema.optional(),
  defaultServings: servingsSchema.optional(),
  cuisines: cuisinesSchema.optional(),
  tasteText: z.string().trim().max(2000).nullable().optional(),
  mealTypes: mealTypesSchema.optional(),
  mealComponents: providesSchema.refine((values) => values.length > 0, 'pick at least one').optional(),
  preferences: preferencesSchema.optional(),
});
const memberCreate = z.object({
  name: nameSchema,
  restrictions: z
    .array(z.enum(RESTRICTIONS))
    .max(RESTRICTIONS.length)
    .transform((values) => [...new Set(values)])
    .default([]),
  usuallyEats: z.boolean().default(true),
});
const memberPatch = z.object({
  name: nameSchema.optional(),
  restrictions: memberCreate.shape.restrictions.unwrap().optional(),
  usuallyEats: z.boolean().optional(),
});

export async function getHousehold(db: Db, id: number): Promise<Household> {
  const { rows } = await db.query<Household>(`SELECT ${HOUSEHOLD_COLUMNS} FROM households WHERE id = $1`, [id]);
  return rows[0]!;
}

export async function listMembers(db: Db, householdId: number): Promise<Member[]> {
  const { rows } = await db.query<Member>(
    `SELECT ${MEMBER_COLUMNS} FROM members WHERE household_id = $1 ORDER BY id`,
    [householdId],
  );
  return rows;
}

async function describeAccount({ householdId, ...user }: User) {
  return {
    user,
    admin: isAdmin(user.email),
    household: householdId === null ? null : await getHousehold(pool, householdId),
    members: householdId === null ? [] : await listMembers(pool, householdId),
  };
}

export function accountRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/me', async (c) => c.json(await describeAccount(c.get('user'))));

  app.post('/household', async (c) => {
    const body = await readBody(c, householdCreate);
    const user = c.get('user');
    const householdId = await tx(async (client) => {
      const { rows } = await client.query<{ id: number }>(
        'INSERT INTO households (name, default_servings) VALUES ($1, $2) RETURNING id',
        [body.name, body.defaultServings],
      );
      const { rowCount } = await client.query(
        'UPDATE users SET household_id = $2 WHERE id = $1 AND household_id IS NULL',
        [user.id, rows[0]!.id],
      );
      if (rowCount === 0) fail(409, 'already_in_household');
      return rows[0]!.id;
    });
    return c.json(await describeAccount({ ...user, householdId }), 201);
  });

  return app;
}

export function householdRoutes(importer: Importer) {
  const app = new Hono<AppEnv>();

  app.patch('/household', async (c) => {
    const body = await readBody(c, householdPatch);
    const householdId = c.get('householdId');
    const current = await getHousehold(pool, householdId);
    const { tasteText } = body;
    let inferred: string[] = [];
    if (tasteText && tasteText !== current.tasteText) {
      await reserveImport(householdId, 'taste');
      inferred = await callImporter(() => importer.tasteToCuisines(tasteText));
    }
    const household = await tx(async (client) => {
      await lockHousehold(client, householdId);
      const latest = await getHousehold(client, householdId);
      const next = { ...latest, ...body };
      const cuisines = [
        ...new Set([...next.cuisines, ...inferred.map((cuisine) => cuisine.trim().toLowerCase())]),
      ].slice(0, MAX_CUISINES);
      const { rows } = await client.query<Household>(
        `UPDATE households SET name = $2, default_servings = $3, cuisines = $4, taste_text = $5,
           meal_types = $6, meal_components = $7, preferences = $8
         WHERE id = $1 RETURNING ${HOUSEHOLD_COLUMNS}`,
        [
          householdId,
          next.name,
          next.defaultServings,
          cuisines,
          next.tasteText || null,
          next.mealTypes,
          next.mealComponents,
          JSON.stringify(next.preferences),
        ],
      );
      if (next.defaultServings !== latest.defaultServings) await syncUpcomingLists(client, householdId);
      return rows[0]!;
    });
    return c.json(household);
  });

  app.get('/invites', async (c) => {
    const { rows } = await pool.query(
      `SELECT i.email, i.created_at AS "createdAt", u.id IS NOT NULL AS accepted
       FROM invites i LEFT JOIN users u ON u.email = i.email AND u.household_id = i.household_id
       WHERE i.household_id = $1 ORDER BY i.created_at, i.email`,
      [c.get('householdId')],
    );
    return c.json({ invites: rows });
  });

  app.post('/invites', async (c) => {
    const { email } = await readBody(c, z.object({ email: emailSchema }));
    const { rows } = await pool.query(
      `INSERT INTO invites AS i (email, household_id)
       SELECT $1, $2 WHERE NOT EXISTS (
         SELECT 1 FROM users WHERE email = $1 AND household_id IS NOT NULL AND household_id <> $2)
       ON CONFLICT (email) DO UPDATE SET household_id = EXCLUDED.household_id
         WHERE i.household_id = EXCLUDED.household_id
       RETURNING email, created_at AS "createdAt",
         EXISTS (SELECT 1 FROM users u WHERE u.email = i.email AND u.household_id = i.household_id) AS accepted`,
      [email, c.get('householdId')],
    );
    if (!rows[0]) fail(409, 'belongs_to_another_household');
    return c.json(rows[0], 201);
  });

  app.delete('/invites/:email', async (c) => {
    const email = readParam(c, 'email', emailSchema);
    const householdId = c.get('householdId');
    if (email === c.get('user').email) fail(409, 'cannot_remove_self');
    await tx(async (client) => {
      const { rowCount } = await client.query('DELETE FROM invites WHERE email = $1 AND household_id = $2', [
        email,
        householdId,
      ]);
      if (rowCount === 0) fail(404, 'not_found');
      await client.query('UPDATE users SET household_id = NULL WHERE email = $1 AND household_id = $2', [
        email,
        householdId,
      ]);
    });
    return c.body(null, 204);
  });

  app.get('/members', async (c) => c.json({ members: await listMembers(pool, c.get('householdId')) }));

  app.post('/members', async (c) => {
    const body = await readBody(c, memberCreate);
    const householdId = c.get('householdId');
    const member = await tx(async (client) => {
      await lockHousehold(client, householdId);
      if ((await listMembers(client, householdId)).length >= MAX_MEMBERS) fail(409, 'member_limit_reached');
      const { rows } = await client.query<Member>(
        `INSERT INTO members (household_id, name, restrictions, usually_eats)
         VALUES ($1, $2, $3, $4) RETURNING ${MEMBER_COLUMNS}`,
        [householdId, body.name, body.restrictions, body.usuallyEats],
      );
      return rows[0]!;
    });
    return c.json(member, 201);
  });

  app.patch('/members/:id', async (c) => {
    const body = await readBody(c, memberPatch);
    const { rows } = await pool.query<Member>(
      `UPDATE members SET name = COALESCE($3, name), restrictions = COALESCE($4, restrictions),
         usually_eats = COALESCE($5, usually_eats)
       WHERE id = $1 AND household_id = $2 RETURNING ${MEMBER_COLUMNS}`,
      [readParam(c, 'id', idSchema), c.get('householdId'), body.name, body.restrictions, body.usuallyEats],
    );
    if (!rows[0]) fail(404, 'not_found');
    return c.json(rows[0]);
  });

  app.delete('/members/:id', async (c) => {
    const { rowCount } = await pool.query('DELETE FROM members WHERE id = $1 AND household_id = $2', [
      readParam(c, 'id', idSchema),
      c.get('householdId'),
    ]);
    if (rowCount === 0) fail(404, 'not_found');
    return c.body(null, 204);
  });

  return app;
}
