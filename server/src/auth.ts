import { createMiddleware } from 'hono/factory';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import { pool, tx } from './db.ts';
import { fail } from './http.ts';
import type { AppEnv, User } from './http.ts';

export type Identity = { email: string; firebaseUid: string | null; displayName: string | null };

const firebaseKeys = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

export async function verifyIdToken(
  token: string,
  projectId: string,
  keys: JWTVerifyGetKey = firebaseKeys,
): Promise<Identity> {
  const { payload } = await jwtVerify(token, keys, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp'],
  });
  if (payload.email_verified !== true || typeof payload.email !== 'string') {
    throw new Error('email is not verified');
  }
  return {
    email: payload.email.toLowerCase(),
    firebaseUid: payload.sub ?? null,
    displayName: typeof payload.name === 'string' ? payload.name : null,
  };
}

export function devAuthEmail(): string | undefined {
  return process.env.NODE_ENV === 'production' ? undefined : process.env.DEV_AUTH_EMAIL;
}

async function identify(authorization: string | undefined): Promise<Identity> {
  const devEmail = devAuthEmail();
  if (devEmail) return { email: devEmail.toLowerCase(), firebaseUid: null, displayName: null };
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!token || !projectId) fail(401, 'unauthenticated');
  try {
    return await verifyIdToken(token, projectId);
  } catch {
    fail(401, 'unauthenticated');
  }
}

const USER_COLUMNS = `id, email, display_name AS "displayName", household_id AS "householdId"`;

async function admit(identity: Identity): Promise<User> {
  const { rows } = await pool.query<User & { complete: boolean }>(
    `SELECT ${USER_COLUMNS},
            household_id IS NOT NULL
              AND (firebase_uid IS NOT NULL OR $2::text IS NULL)
              AND (display_name IS NOT NULL OR $3::text IS NULL) AS complete
     FROM users WHERE email = $1`,
    [identity.email, identity.firebaseUid, identity.displayName],
  );
  if (rows[0]?.complete) {
    const { complete, ...user } = rows[0];
    return user;
  }
  return tx(async (client) => {
    const invites = await client.query<{ householdId: number | null }>(
      'SELECT household_id AS "householdId" FROM invites WHERE email = $1 FOR SHARE',
      [identity.email],
    );
    const invite = invites.rows[0];
    if (!rows[0]?.householdId && !invite) fail(403, 'not_invited');
    const saved = await client.query<User>(
      `INSERT INTO users AS u (email, firebase_uid, display_name, household_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO UPDATE SET
         firebase_uid = COALESCE(u.firebase_uid, EXCLUDED.firebase_uid),
         display_name = COALESCE(u.display_name, EXCLUDED.display_name),
         household_id = COALESCE(u.household_id, EXCLUDED.household_id)
       RETURNING ${USER_COLUMNS}`,
      [identity.email, identity.firebaseUid, identity.displayName, invite?.householdId ?? null],
    );
    return saved.rows[0]!;
  });
}

export const authenticate = createMiddleware<AppEnv>(async (c, next) => {
  c.set('user', await admit(await identify(c.req.header('Authorization'))));
  await next();
});

export function isAdmin(email: string): boolean {
  const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map((entry) => entry.trim().toLowerCase());
  return admins.includes(email);
}

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!isAdmin(c.get('user').email)) fail(403, 'forbidden');
  await next();
});

export const requireHousehold = createMiddleware<AppEnv>(async (c, next) => {
  const { householdId } = c.get('user');
  if (householdId === null) fail(403, 'no_household');
  c.set('householdId', householdId);
  await next();
});
