import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { authenticate, requireHousehold } from './auth.ts';
import { fail } from './http.ts';
import type { AppEnv } from './http.ts';
import type { Importer } from './import/types.ts';
import { accountRoutes, householdRoutes } from './routes/account.ts';
import { adminRoutes } from './routes/admin.ts';
import { groceryRoutes } from './routes/grocery.ts';
import { planRoutes } from './routes/plan.ts';
import { recipeRoutes } from './routes/recipes.ts';
import { starterRoutes } from './routes/starter.ts';

const WEB_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));
const MAX_JSON_BYTES = 256 * 1024;
const FILE_IMPORT_PATH = '/api/imports/file';
const limitJsonBody = bodyLimit({ maxSize: MAX_JSON_BYTES, onError: () => fail(413, 'body_too_large') });

function securityHeaders() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  return secureHeaders({
    strictTransportSecurity: 'max-age=31536000; includeSubDomains',
    xFrameOptions: 'DENY',
    crossOriginOpenerPolicy: 'same-origin-allow-popups',
    permissionsPolicy: { camera: ['self'], microphone: [], geolocation: [], payment: [] },
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://apis.google.com'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: [
        "'self'",
        'https://identitytoolkit.googleapis.com',
        'https://securetoken.googleapis.com',
        'https://www.googleapis.com',
      ],
      ...(projectId && { frameSrc: [`https://${projectId}.firebaseapp.com`] }),
      workerSrc: ["'self'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
  });
}

function serveWeb(root: string, path?: string) {
  const hashedAssets = join(root, 'assets') + sep;
  return serveStatic({
    root,
    path,
    onFound: (file, c) =>
      c.header(
        'Cache-Control',
        file.startsWith(hashedAssets) ? 'public, max-age=31536000, immutable' : 'no-cache',
      ),
  });
}

export function createApp({ importer, webRoot = WEB_ROOT }: { importer: Importer; webRoot?: string }) {
  const api = new Hono<AppEnv>();
  api.get('/health', (c) => c.json({ status: 'ok' }));
  api.use(authenticate);
  api.use((c, next) => (c.req.path === FILE_IMPORT_PATH ? next() : limitJsonBody(c, next)));
  api.route('/', accountRoutes());
  api.route('/admin', adminRoutes());
  api.use(requireHousehold);
  api.route('/', householdRoutes(importer));
  api.route('/', recipeRoutes(importer));
  api.route('/', starterRoutes(importer));
  api.route('/', planRoutes(importer));
  api.route('/', groceryRoutes(importer));
  api.all('*', (c) => c.json({ error: 'not_found' }, 404));

  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error(error);
    return c.json({ error: 'internal_error' }, 500);
  });
  app.use(securityHeaders());
  app.use('/api/*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });
  app.route('/api', api);
  if (existsSync(webRoot)) {
    app.use(serveWeb(webRoot));
    app.get('*', serveWeb(webRoot, 'index.html'));
  }
  return app;
}
