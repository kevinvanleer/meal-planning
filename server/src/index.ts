import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { devAuthEmail } from './auth.ts';
import { importer } from './import/index.ts';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!process.env.FIREBASE_PROJECT_ID && !devAuthEmail()) {
  throw new Error('FIREBASE_PROJECT_ID is required');
}

serve({ fetch: createApp({ importer }).fetch, port: Number(process.env.PORT ?? 8080) }, ({ port }) =>
  console.log(`listening on ${port}`),
);
