import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import type { PrototypeSeed } from './seed-prototype.ts';

const sqlitePath = process.argv[2];
if (!sqlitePath) throw new Error('usage: node src/tools/export-prototype.ts <path to meals.db>');

const db = new DatabaseSync(sqlitePath, { readOnly: true });
const parseList = (json: unknown): string[] => (json ? JSON.parse(String(json)) : []);

const recipes = db
  .prepare('SELECT name, ingredients, instructions, prep_steps, tips, active, rating FROM recipes ORDER BY id')
  .all()
  .map((row) => ({
    name: String(row.name),
    ingredients: parseList(row.ingredients),
    instructions: String(row.instructions),
    prepSteps: parseList(row.prep_steps),
    tips: parseList(row.tips),
    active: row.active === 1,
    rating: row.rating as number | null,
  }));
const meals = db
  .prepare(
    `SELECT m.date, r.name AS recipe, m.status, m.notes
     FROM meals m JOIN recipes r ON r.id = m.recipe_id ORDER BY m.date`,
  )
  .all() as PrototypeSeed['meals'];
db.close();

const seed: PrototypeSeed = { recipes, meals };
await writeFile(new URL('./prototype-seed.json', import.meta.url), `${JSON.stringify(seed, null, 2)}\n`);
console.log(`exported ${recipes.length} recipes and ${meals.length} meals`);
