import { createReadStream } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { pool, tx } from '../db.ts';
import type { Db } from '../db.ts';

const USAGE = `usage: node src/tools/load-usda.ts <directory>

<directory> holds the extracted USDA FoodData Central CSV downloads, one folder each.
Download from https://fdc.nal.usda.gov/download-datasets and unzip:
  https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_csv_2018-04.zip
  https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-04-30.zip
The 2026-10-29 Foundation CSV zip lacks food.csv, food_nutrient.csv and food_portion.csv.
Set DATABASE_URL to the target database.`;

const GENERIC_TYPES = new Set(['sr_legacy_food', 'foundation_food']);

const NUTRIENT_IDS = {
  kcal: ['1008', '2048', '2047'],
  protein: ['1003'],
  fat: ['1004', '1085'],
  carbs: ['1005', '1050'],
  fiber: ['1079', '2033'],
  sodium: ['1093'],
};

const wantedNutrients = new Set(Object.values(NUTRIENT_IDS).flat());

type Food = { fdcId: number; dataType: string; description: string; amounts: Map<string, number> };
type Portion = { fdcId: number; description: string; gramWeight: number };

function fields(record: string): string[] {
  return [...record.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(
    (match) => match[1]?.replaceAll('""', '"') ?? match[2] ?? '',
  );
}

async function* readCsv(path: string): AsyncGenerator<Record<string, string>> {
  let header: string[] | null = null;
  let record = '';
  let quotes = 0;
  for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
    record += record ? `\n${line}` : line;
    quotes += line.split('"').length - 1;
    if (quotes % 2 !== 0) continue;
    const values = fields(header ? record : record.replace(/^\uFEFF/, ''));
    record = '';
    quotes = 0;
    if (header) yield Object.fromEntries(header.map((name, index) => [name, values[index] ?? '']));
    else header = values;
  }
}

const exists = (path: string) => access(path).then(() => true, () => false);

async function datasetDirectories(root: string): Promise<string[]> {
  if (await exists(join(root, 'food.csv'))) return [root];
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(
    entries.filter((entry) => entry.isDirectory()).map((entry) => datasetDirectories(join(root, entry.name))),
  );
  return nested.flat().sort();
}

async function readDataset(directory: string): Promise<{ foods: Food[]; portions: Portion[] }> {
  let current: Set<string> | null = null;
  if (await exists(join(directory, 'foundation_food.csv'))) {
    current = new Set();
    for await (const row of readCsv(join(directory, 'foundation_food.csv'))) current.add(row.fdc_id!);
  }

  const foods = new Map<string, Food>();
  for await (const row of readCsv(join(directory, 'food.csv'))) {
    const { fdc_id: id = '', data_type: dataType = '', description = '' } = row;
    if (!GENERIC_TYPES.has(dataType) || (dataType === 'foundation_food' && current && !current.has(id))) continue;
    foods.set(id, { fdcId: Number(id), dataType, description, amounts: new Map() });
  }

  for await (const row of readCsv(join(directory, 'food_nutrient.csv'))) {
    if (!wantedNutrients.has(row.nutrient_id!) || !row.amount) continue;
    foods.get(row.fdc_id!)?.amounts.set(row.nutrient_id!, Number(row.amount));
  }

  const units = new Map<string, string>();
  for await (const row of readCsv(join(directory, 'measure_unit.csv'))) units.set(row.id!, row.name!);

  const portions: Portion[] = [];
  for await (const row of readCsv(join(directory, 'food_portion.csv'))) {
    const food = foods.get(row.fdc_id!);
    const gramWeight = Number(row.gram_weight) / (Number(row.amount) || 1);
    if (!food || !(gramWeight > 0)) continue;
    const unit = units.get(row.measure_unit_id!);
    const description = [unit === 'undetermined' ? '' : unit, row.portion_description, row.modifier]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (description) portions.push({ fdcId: food.fdcId, description, gramWeight });
  }

  return { foods: [...foods.values()], portions };
}

const amount = (food: Food, ids: string[]) => {
  const id = ids.find((candidate) => food.amounts.has(candidate));
  return id === undefined ? null : food.amounts.get(id)!;
};

async function save(db: Db, foods: Food[], portions: Portion[]): Promise<void> {
  const nutrient = (ids: string[]) => foods.map((food) => amount(food, ids));
  await db.query(
    `INSERT INTO usda_foods (fdc_id, data_type, description, kcal, protein_g, fat_g, carbs_g, fiber_g, sodium_mg)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::float8[], $5::float8[], $6::float8[],
                          $7::float8[], $8::float8[], $9::float8[])
     ON CONFLICT (fdc_id) DO UPDATE SET
       data_type = excluded.data_type, description = excluded.description, kcal = excluded.kcal,
       protein_g = excluded.protein_g, fat_g = excluded.fat_g, carbs_g = excluded.carbs_g,
       fiber_g = excluded.fiber_g, sodium_mg = excluded.sodium_mg`,
    [
      foods.map((food) => food.fdcId),
      foods.map((food) => food.dataType),
      foods.map((food) => food.description),
      nutrient(NUTRIENT_IDS.kcal),
      nutrient(NUTRIENT_IDS.protein),
      nutrient(NUTRIENT_IDS.fat),
      nutrient(NUTRIENT_IDS.carbs),
      nutrient(NUTRIENT_IDS.fiber),
      nutrient(NUTRIENT_IDS.sodium),
    ],
  );
  await db.query('DELETE FROM usda_portions WHERE fdc_id = ANY($1::bigint[])', [foods.map((food) => food.fdcId)]);
  await db.query(
    `INSERT INTO usda_portions (fdc_id, description, gram_weight)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::float8[])`,
    [
      portions.map((portion) => portion.fdcId),
      portions.map((portion) => portion.description),
      portions.map((portion) => portion.gramWeight),
    ],
  );
}

export async function loadUsda(root: string): Promise<{ foods: number; portions: number }> {
  const directories = await datasetDirectories(root);
  if (directories.length === 0) throw new Error(`no food.csv found under ${root}`);
  const datasets = [];
  for (const directory of directories) datasets.push(await readDataset(directory));
  const foods = datasets.flatMap((dataset) => dataset.foods);
  const portions = datasets.flatMap((dataset) => dataset.portions);
  await tx((client) => save(client, foods, portions));
  return { foods: foods.length, portions: portions.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) {
    console.error(USAGE);
    process.exit(1);
  }
  const loaded = await loadUsda(resolve(directory));
  console.log(`loaded ${loaded.foods} foods and ${loaded.portions} portions`);
  await pool.end();
}
