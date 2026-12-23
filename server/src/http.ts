import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { weekdayIndex } from './dates.ts';
import { ImportError } from './import/index.ts';

export type User = {
  id: number;
  email: string;
  displayName: string | null;
  householdId: number | null;
};

export type AppEnv = { Variables: { user: User; householdId: number } };

export const dateSchema = z.iso.date();
export const mondaySchema = dateSchema.refine((date) => weekdayIndex(date) === 0, 'must be a Monday');
export const idSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export function fail(status: ContentfulStatusCode, error: string, details: object = {}): never {
  throw new HTTPException(status, { res: Response.json({ error, ...details }, { status }) });
}

function validate<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    fail(400, 'invalid_request', {
      issues: result.error.issues.map(({ path, message }) => ({ path: path.join('.'), message })),
    });
  }
  return result.data;
}

export async function readBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  const text = await c.req.text();
  let json: unknown;
  try {
    json = text === '' ? {} : JSON.parse(text);
  } catch {
    fail(400, 'invalid_json');
  }
  return validate(schema, json);
}

export function readParam<T extends z.ZodType>(c: Context, name: string, schema: T): z.output<T> {
  return validate(schema, c.req.param(name));
}

export async function callImporter<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    console.error('importer failed', error);
    if (!(error instanceof ImportError)) fail(502, 'importer_failed');
    const modelFault = error.code === 'model_failed' || error.code === 'invalid_model_response';
    fail(modelFault ? 502 : 422, error.code, { message: error.message });
  }
}
