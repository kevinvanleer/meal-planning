import { addDays, currentMonday, mondayOf } from './dates.ts';
import type { Db } from './db.ts';

export type PlannedLine = {
  date: string;
  scale: number;
  ingredientId: number | null;
  name: string | null;
  aisle: string | null;
  quantity: number | null;
  unit: string | null;
  original: string;
};

export type GroceryLine = {
  ingredientId: number | null;
  label: string;
  quantity: number | null;
  unit: string | null;
  aisle: string;
  mealDates: string[];
};

export type GroceryItem = GroceryLine & {
  id: number;
  manual: boolean;
  checked: boolean;
  checkedById: number | null;
  checkedBy: string | null;
  checkedAt: Date | null;
};

export type GroceryDiff = { toAdd: GroceryLine[]; toRemove: GroceryItem[] };

export type GroceryList = {
  weekStart: string;
  shoppedAt: Date | null;
  items: GroceryItem[];
  diff: GroceryDiff | null;
};

const CONVERTIBLE_UNITS: Record<string, { family: string; size: number }> = {
  ml: { family: 'volume', size: 1 },
  tsp: { family: 'volume', size: 4.92892 },
  tbsp: { family: 'volume', size: 14.78676 },
  cup: { family: 'volume', size: 236.588 },
  l: { family: 'volume', size: 1000 },
  g: { family: 'weight', size: 1 },
  oz: { family: 'weight', size: 28.34952 },
  lb: { family: 'weight', size: 453.59237 },
  kg: { family: 'weight', size: 1000 },
};

const unitSize = (unit: string | null) => CONVERTIBLE_UNITS[unit ?? '']?.size ?? 1;

const roundQuantity = (quantity: number) => Math.max(0.01, Math.round(quantity * 100) / 100);

function lineKey(line: Pick<GroceryLine, 'ingredientId' | 'label' | 'quantity' | 'unit'>): string {
  const item = line.ingredientId ?? line.label.toLowerCase();
  const family =
    line.quantity === null
      ? 'unquantified'
      : (CONVERTIBLE_UNITS[line.unit ?? '']?.family ?? `unit:${line.unit ?? ''}`);
  return JSON.stringify([item, family]);
}

function mergeInto(target: GroceryLine, line: GroceryLine): void {
  target.mealDates = [...new Set([...target.mealDates, ...line.mealDates])].sort();
  if (target.quantity === null || line.quantity === null) return;
  const unit = unitSize(line.unit) > unitSize(target.unit) ? line.unit : target.unit;
  const total = target.quantity * unitSize(target.unit) + line.quantity * unitSize(line.unit);
  target.quantity = total / unitSize(unit);
  target.unit = unit;
}

export function buildGroceryLines(planned: PlannedLine[]): GroceryLine[] {
  const merged = new Map<string, GroceryLine>();
  for (const { date, scale, ingredientId, name, aisle, quantity, unit, original } of planned) {
    const measurable = ingredientId !== null && quantity !== null;
    const line: GroceryLine = {
      ingredientId,
      label: name ?? original,
      quantity: measurable ? quantity * scale : null,
      unit: measurable ? unit : null,
      aisle: aisle ?? 'other',
      mealDates: [date],
    };
    const existing = merged.get(lineKey(line));
    if (existing) mergeInto(existing, line);
    else merged.set(lineKey(line), line);
  }
  return [...merged.values()].map((line) => ({
    ...line,
    quantity: line.quantity === null ? null : roundQuantity(line.quantity),
  }));
}

export function diffAgainstShopped(shopped: GroceryItem[], needed: GroceryLine[]): GroceryDiff {
  const neededKeys = new Set(needed.map(lineKey));
  const boughtByKey = new Map(shopped.map((item) => [lineKey(item), item]));
  const toAdd = needed.flatMap((line) => {
    const bought = boughtByKey.get(lineKey(line));
    if (!bought) return [line];
    if (line.quantity === null || bought.quantity === null) return [];
    const missing = line.quantity - (bought.quantity * unitSize(bought.unit)) / unitSize(line.unit);
    return missing > 0.01 ? [{ ...line, quantity: roundQuantity(missing) }] : [];
  });
  return { toAdd, toRemove: shopped.filter((item) => !item.manual && !neededKeys.has(lineKey(item))) };
}

async function neededLines(db: Db, householdId: number, monday: string): Promise<GroceryLine[]> {
  const { rows } = await db.query<PlannedLine>(
    `SELECT m.date, COALESCE(m.headcount, h.default_servings)::float8 / r.servings AS scale,
            ri.ingredient_id AS "ingredientId", i.name, i.aisle, ri.quantity, ri.unit, ri.original
     FROM meals m
     JOIN households h ON h.id = m.household_id
     JOIN LATERAL (
       SELECT m.recipe_id AS id, -1 AS position
       UNION ALL SELECT s.recipe_id, s.position FROM meal_sides s WHERE s.meal_id = m.id
     ) dish ON true
     JOIN recipes r ON r.id = dish.id
     JOIN recipe_ingredients ri ON ri.recipe_id = r.id
     LEFT JOIN ingredients i ON i.id = ri.ingredient_id
     WHERE m.household_id = $1 AND m.date BETWEEN $2 AND $3
       AND m.status <> 'deferred' AND NOT ri.optional
       AND NOT EXISTS (
         SELECT 1 FROM pantry_staples p
         WHERE p.household_id = m.household_id AND p.ingredient_id = ri.ingredient_id)
       AND NOT (COALESCE(ri.ingredient_id, 0) = ANY($4::bigint[]))
     ORDER BY m.date, dish.position, ri.position, ri.id`,
    [householdId, monday, addDays(monday, 6), await onHandIngredientIds(db, householdId, monday)],
  );
  return buildGroceryLines(rows);
}

export async function onHandIngredientIds(db: Db, householdId: number, monday: string): Promise<number[]> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT DISTINCT ingredient_id AS id FROM on_hand_items
     WHERE household_id = $1 AND from_meal_date >= $2 AND from_meal_date < $3
       AND (used_at IS NULL OR used_at >= $4::date)`,
    [householdId, addDays(monday, -7), addDays(monday, 7), monday],
  );
  return rows.map((row) => row.id);
}

const ITEM_COLUMNS = `
  i.id, i.ingredient_id AS "ingredientId", i.label, i.quantity, i.unit, i.aisle, i.manual,
  i.meal_dates AS "mealDates", i.checked, i.checked_by AS "checkedById",
  COALESCE(u.display_name, u.email) AS "checkedBy", i.checked_at AS "checkedAt"`;

async function listItems(db: Db, listId: number): Promise<GroceryItem[]> {
  const { rows } = await db.query<GroceryItem>(
    `SELECT ${ITEM_COLUMNS} FROM grocery_list_items i LEFT JOIN users u ON u.id = i.checked_by
     WHERE i.list_id = $1 ORDER BY i.aisle, i.label, i.id`,
    [listId],
  );
  return rows;
}

export async function getItem(db: Db, itemId: number): Promise<GroceryItem | undefined> {
  const { rows } = await db.query<GroceryItem>(
    `SELECT ${ITEM_COLUMNS} FROM grocery_list_items i LEFT JOIN users u ON u.id = i.checked_by
     WHERE i.id = $1`,
    [itemId],
  );
  return rows[0];
}

export async function isShopped(db: Db, householdId: number, monday: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM grocery_lists
     WHERE household_id = $1 AND week_start = $2 AND shopped_at IS NOT NULL`,
    [householdId, monday],
  );
  return rowCount === 1;
}

export async function getGroceryList(db: Db, householdId: number, monday: string): Promise<GroceryList> {
  const { rows } = await db.query<{ id: number; shoppedAt: Date | null }>(
    `SELECT id, shopped_at AS "shoppedAt" FROM grocery_lists WHERE household_id = $1 AND week_start = $2`,
    [householdId, monday],
  );
  const list = rows[0];
  if (!list) return { weekStart: monday, shoppedAt: null, items: [], diff: null };
  const items = await listItems(db, list.id);
  const diff = list.shoppedAt
    ? diffAgainstShopped(items, await neededLines(db, householdId, monday))
    : null;
  return { weekStart: monday, shoppedAt: list.shoppedAt, items, diff };
}

export async function touchList(
  db: Db,
  householdId: number,
  monday: string,
): Promise<{ id: number; shoppedAt: Date | null }> {
  const { rows } = await db.query<{ id: number; shoppedAt: Date | null }>(
    `INSERT INTO grocery_lists (household_id, week_start) VALUES ($1, $2)
     ON CONFLICT (household_id, week_start) DO UPDATE SET updated_at = now()
     RETURNING id, shopped_at AS "shoppedAt"`,
    [householdId, monday],
  );
  return rows[0]!;
}

export async function touchListOfItem(db: Db, householdId: number, itemId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE grocery_lists l SET updated_at = now() FROM grocery_list_items i
     WHERE i.id = $1 AND i.list_id = l.id AND l.household_id = $2`,
    [itemId, householdId],
  );
  return rowCount === 1;
}

export async function rebuildGroceryList(db: Db, householdId: number, monday: string): Promise<void> {
  const list = await touchList(db, householdId, monday);
  if (list.shoppedAt) return;
  const stale = new Map(
    (await listItems(db, list.id)).filter((item) => !item.manual).map((item) => [lineKey(item), item]),
  );
  for (const line of await neededLines(db, householdId, monday)) {
    const existing = stale.get(lineKey(line));
    stale.delete(lineKey(line));
    if (!existing) {
      await db.query(
        `INSERT INTO grocery_list_items (list_id, ingredient_id, label, quantity, unit, aisle, meal_dates)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [list.id, line.ingredientId, line.label, line.quantity, line.unit, line.aisle, line.mealDates],
      );
    } else if (existing.quantity === line.quantity && existing.unit === line.unit) {
      await db.query('UPDATE grocery_list_items SET meal_dates = $2 WHERE id = $1', [
        existing.id,
        line.mealDates,
      ]);
    } else {
      await db.query(
        `UPDATE grocery_list_items
         SET quantity = $2, unit = $3, meal_dates = $4, checked = false, checked_by = NULL, checked_at = NULL
         WHERE id = $1`,
        [existing.id, line.quantity, line.unit, line.mealDates],
      );
    }
  }
  await db.query('DELETE FROM grocery_list_items WHERE id = ANY($1::bigint[])', [
    [...stale.values()].map((item) => item.id),
  ]);
}

export async function syncGroceryLists(db: Db, householdId: number, dates: string[]): Promise<void> {
  for (const monday of [...new Set(dates.map(mondayOf))].sort()) {
    await rebuildGroceryList(db, householdId, monday);
  }
}

export async function syncUpcomingLists(db: Db, householdId: number): Promise<void> {
  const { rows } = await db.query<{ monday: string }>(
    `SELECT week_start AS monday FROM grocery_lists
     WHERE household_id = $1 AND week_start >= $2 AND shopped_at IS NULL`,
    [householdId, currentMonday()],
  );
  await syncGroceryLists(db, householdId, rows.map((row) => row.monday));
}

export async function awaitsFirstBuild(db: Db, householdId: number, monday: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 WHERE EXISTS (
         SELECT 1 FROM meals WHERE household_id = $1 AND date BETWEEN $2 AND $3)
       AND NOT EXISTS (SELECT 1 FROM grocery_lists WHERE household_id = $1 AND week_start = $2)`,
    [householdId, monday, addDays(monday, 6)],
  );
  return rowCount === 1;
}

export async function checkItem(db: Db, itemId: number, userId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE grocery_list_items SET checked = true, checked_by = $2, checked_at = now()
     WHERE id = $1 AND checked = false RETURNING id`,
    [itemId, userId],
  );
  return rowCount === 1;
}

export async function uncheckItem(db: Db, itemId: number): Promise<void> {
  await db.query(
    `UPDATE grocery_list_items SET checked = false, checked_by = NULL, checked_at = NULL
     WHERE id = $1 AND checked = true RETURNING id`,
    [itemId],
  );
}
