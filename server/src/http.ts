import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { weekdayIndex } from './dates.ts';
import { ImportError } from './import/index.ts';
import { MEAL_TYPES, PROVIDES } from './import/types.ts';
import type { MealType } from './import/types.ts';

export type User = {
  id: number;
  email: string;
  displayName: string | null;
  householdId: number | null;
};

export type AppEnv = { Variables: { user: User; householdId: number } };

const FIRST_DATE = '2000-01-01';
const LAST_DATE = '2099-12-31';

export const dateSchema = z.iso
  .date()
  .refine((date) => date >= FIRST_DATE && date <= LAST_DATE, `must be between ${FIRST_DATE} and ${LAST_DATE}`);
export const mondaySchema = dateSchema.refine((date) => weekdayIndex(date) === 0, 'must be a Monday');
export const mealTypeSchema = z.enum(MEAL_TYPES).default('dinner');
export const mealTypesSchema = z
  .array(z.enum(MEAL_TYPES))
  .min(1)
  .max(MEAL_TYPES.length)
  .transform((values) => MEAL_TYPES.filter((mealType) => values.includes(mealType)));
export const providesSchema = z
  .array(z.enum(PROVIDES))
  .max(PROVIDES.length)
  .transform((values) => PROVIDES.filter((component) => values.includes(component)));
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
  let hasNul = false;
  try {
    json = JSON.parse(text || '{}', (_key, value: unknown) => {
      hasNul ||= typeof value === 'string' && value.includes('\0');
      return value;
    });
  } catch {
    fail(400, 'invalid_json');
  }
  if (hasNul) fail(400, 'invalid_request', { issues: [{ path: '', message: 'must not contain NUL characters' }] });
  return validate(schema, json);
}

export function readParam<T extends z.ZodType>(c: Context, name: string, schema: T): z.output<T> {
  return validate(schema, c.req.param(name));
}

export function readMealType(c: Context): MealType {
  return validate(mealTypeSchema, c.req.query('mealType'));
}

function withStorableText<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, item: unknown) =>
    typeof item === 'string' ? item.replaceAll('\0', '').toWellFormed() : item,
  ) as T;
}

export async function callImporter<T>(work: () => Promise<T>): Promise<T> {
  try {
    return withStorableText(await work());
  } catch (error) {
    console.error('importer failed', error);
    if (!(error instanceof ImportError)) fail(502, 'importer_failed');
    const modelFault = error.code === 'model_failed' || error.code === 'invalid_model_response';
    fail(modelFault ? 502 : 422, error.code, { message: error.message });
  }
}
