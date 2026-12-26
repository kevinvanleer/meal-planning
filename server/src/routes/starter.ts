import { Hono } from 'hono';
import type { AppEnv } from '../http.ts';
import type { Importer } from '../import/types.ts';
import { runStarterStep } from '../starter.ts';

export function starterRoutes(importer: Importer) {
  const app = new Hono<AppEnv>();
  app.post('/starter', async (c) => c.json(await runStarterStep(c.get('householdId'), importer)));
  return app;
}
