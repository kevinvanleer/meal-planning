import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { authenticate, requireHousehold } from './auth.ts';
import { fail } from './http.ts';
import type { AppEnv } from './http.ts';
import type { Importer } from './import/types.ts';
import { accountRoutes, householdRoutes } from './routes/account.ts';
import { groceryRoutes } from './routes/grocery.ts';
import { planRoutes } from './routes/plan.ts';
import { recipeRoutes } from './routes/recipes.ts';

const WEB_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));
const MAX_JSON_BYTES = 256 * 1024;
const FILE_IMPORT_PATH = '/api/imports/file';
const limitJsonBody = bodyLimit({ maxSize: MAX_JSON_BYTES, onError: () => fail(413, 'body_too_large') });

export function createApp({ importer }: { importer: Importer }) {
  const api = new Hono<AppEnv>();
  api.get('/health', (c) => c.json({ status: 'ok' }));
  api.use(authenticate);
  api.use((c, next) => (c.req.path === FILE_IMPORT_PATH ? next() : limitJsonBody(c, next)));
  api.route('/', accountRoutes());
  api.use(requireHousehold);
  api.route('/', householdRoutes(importer));
  api.route('/', recipeRoutes(importer));
  api.route('/', planRoutes());
  api.route('/', groceryRoutes());
  api.all('*', (c) => c.json({ error: 'not_found' }, 404));

  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error(error);
    return c.json({ error: 'internal_error' }, 500);
  });
  app.route('/api', api);
  if (existsSync(WEB_ROOT)) {
    app.use(serveStatic({ root: WEB_ROOT }));
    app.get('*', serveStatic({ root: WEB_ROOT, path: 'index.html' }));
  }
  return app;
}
