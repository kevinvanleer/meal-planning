import { Hono } from 'hono';
import { z } from 'zod';
import { requireAdmin } from '../auth.ts';
import { lockHousehold, pool, tx } from '../db.ts';
import { fail, idSchema, readBody, readParam } from '../http.ts';
import type { AppEnv } from '../http.ts';
import { emailSchema } from './account.ts';

export function adminRoutes() {
  const app = new Hono<AppEnv>();
  app.use(requireAdmin);

  app.get('/invites', async (c) => {
    const { rows } = await pool.query(
      `SELECT i.email, i.created_at AS "createdAt" FROM invites i
       WHERE i.household_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM users u WHERE u.email = i.email AND u.household_id IS NOT NULL)
       ORDER BY i.created_at, i.email`,
    );
    return c.json({ invites: rows });
  });

  app.post('/invites', async (c) => {
    const { email } = await readBody(c, z.object({ email: emailSchema }));
    const members = await pool.query('SELECT 1 FROM users WHERE email = $1 AND household_id IS NOT NULL', [email]);
    if (members.rowCount !== 0) fail(409, 'already_member');
    const { rows } = await pool.query(
      `INSERT INTO invites (email) VALUES ($1) ON CONFLICT (email) DO NOTHING
       RETURNING email, created_at AS "createdAt"`,
      [email],
    );
    if (!rows[0]) fail(409, 'already_invited');
    return c.json(rows[0], 201);
  });

  app.delete('/invites/:email', async (c) => {
    const { rowCount } = await pool.query('DELETE FROM invites WHERE email = $1 AND household_id IS NULL', [
      readParam(c, 'email', emailSchema),
    ]);
    if (rowCount === 0) fail(404, 'not_found');
    return c.body(null, 204);
  });

  app.get('/households', async (c) => {
    const { rows } = await pool.query(
      `SELECT h.id, h.name,
         (SELECT count(*) FROM users u WHERE u.household_id = h.id) AS users,
         (SELECT count(*) FROM recipes r WHERE r.household_id = h.id) AS recipes,
         (SELECT count(*) FROM import_log l
           WHERE l.household_id = h.id AND l.created_at >= date_trunc('month', now())) AS "importsThisMonth",
         h.import_cap_monthly AS "importCapMonthly", h.created_at AS "createdAt"
       FROM households h ORDER BY h.created_at, h.id`,
    );
    return c.json({ households: rows });
  });

  app.delete('/households/:id', async (c) => {
    const id = readParam(c, 'id', idSchema);
    if (id === c.get('user').householdId) fail(409, 'own_household');
    await tx(async (client) => {
      await lockHousehold(client, id);
      const users = await client.query<{ email: string }>('SELECT email FROM users WHERE household_id = $1', [id]);
      const { rowCount } = await client.query('DELETE FROM households WHERE id = $1', [id]);
      if (rowCount === 0) fail(404, 'not_found');
      await client.query(
        'INSERT INTO invites (email) SELECT unnest($1::text[]) ON CONFLICT (email) DO NOTHING',
        [users.rows.map((user) => user.email)],
      );
    });
    return c.body(null, 204);
  });

  return app;
}
