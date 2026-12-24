import { toGrams } from './units.ts';
import type { Portion } from './units.ts';

export type Nutrients = {
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  fiberG: number;
  sodiumMg: number;
};

export type NutritionIngredient = {
  quantity: number | null;
  unit: string | null;
  original: string;
  optional: boolean;
  aisle: string;
  gramsPerEach: number | null;
  per100g: { [Key in keyof Nutrients]: number | null } | null;
  portions: Portion[];
};

export type Nutrition = { perServing: Nutrients; coverage: number };

const DECIMALS: Nutrients = { kcal: 0, proteinG: 1, fatG: 1, carbsG: 1, fiberG: 1, sodiumMg: 0 };
const KEYS = Object.keys(DECIMALS) as (keyof Nutrients)[];

export function computeNutrition(ingredients: NutritionIngredient[], servings: number): Nutrition {
  const total: Nutrients = { kcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0, sodiumMg: 0 };
  const counted = ingredients.filter(({ optional, original }) => !optional && !/\bto taste\b/i.test(original));
  let converted = 0;
  for (const ingredient of counted) {
    const { per100g } = ingredient;
    if (per100g === null || per100g.kcal === null) continue;
    const grams = toGrams({ ...ingredient, fatG: per100g.fatG });
    if (grams === null) continue;
    converted += 1;
    for (const key of KEYS) total[key] += ((per100g[key] ?? 0) * grams) / 100;
  }
  for (const key of KEYS) {
    const factor = 10 ** DECIMALS[key];
    total[key] = Math.round((total[key] / servings) * factor) / factor;
  }
  return { perServing: total, coverage: counted.length > 0 ? converted / counted.length : 0 };
}
