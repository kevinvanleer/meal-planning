import type { Nutrition } from './types.ts';

type Nourishing = { nutrition: Nutrition | null };
type PlannedMeal = { status: 'planned' | 'made' | 'deferred'; recipe: Nourishing | null; sides: Nourishing[] };

export type Total = { kcal: number; proteinG: number; carbsG: number; fatG: number; partial: boolean };

const USABLE_COVERAGE = 0.5;
const COMPLETE_COVERAGE = 0.9;

export function usableNutrition({ nutrition }: Nourishing): Nutrition['perServing'] | null {
  return nutrition && nutrition.coverage >= USABLE_COVERAGE ? nutrition.perServing : null;
}

export function isPartialEstimate({ nutrition }: Nourishing): boolean {
  return nutrition !== null && nutrition.coverage < COMPLETE_COVERAGE;
}

const grams = (value: number) => `${Math.round(value)}g`;
const calories = (kcal: number) => `${Math.round(kcal).toLocaleString('en-US')} cal`;

export function caloriesLabel(recipe: Nourishing): string | null {
  const perServing = usableNutrition(recipe);
  return perServing && calories(perServing.kcal);
}

export function servingFacts(perServing: Nutrition['perServing']): string {
  return [
    calories(perServing.kcal),
    `${grams(perServing.proteinG)} protein`,
    `${grams(perServing.carbsG)} carbs`,
    `${grams(perServing.fatG)} fat`,
    `${grams(perServing.fiberG)} fiber`,
    `${Math.round(perServing.sodiumMg).toLocaleString('en-US')}mg sodium`,
  ].join(' · ');
}

function eatenRecipes(meals: PlannedMeal[]): Nourishing[] {
  return meals.flatMap((meal) => {
    if (meal.status === 'deferred') return [];
    return meal.recipe ? [meal.recipe, ...meal.sides] : meal.sides;
  });
}

export function dayTotal(meals: PlannedMeal[]): Total | null {
  const eaten = eatenRecipes(meals);
  const known = eaten.flatMap((recipe) => usableNutrition(recipe) ?? []);
  if (known.length === 0) return null;
  const sum = (key: 'kcal' | 'proteinG' | 'carbsG' | 'fatG') =>
    known.reduce((total, perServing) => total + perServing[key], 0);
  return {
    kcal: sum('kcal'),
    proteinG: sum('proteinG'),
    carbsG: sum('carbsG'),
    fatG: sum('fatG'),
    partial: known.length < eaten.length,
  };
}

export function dailyAverage(days: PlannedMeal[][]): Total | null {
  const totals = days.flatMap((meals) => dayTotal(meals) ?? []);
  if (totals.length === 0) return null;
  const cooking = days.filter((meals) => eatenRecipes(meals).length > 0);
  const mean = (key: 'kcal' | 'proteinG' | 'carbsG' | 'fatG') =>
    totals.reduce((sum, total) => sum + total[key], 0) / totals.length;
  return {
    kcal: mean('kcal'),
    proteinG: mean('proteinG'),
    carbsG: mean('carbsG'),
    fatG: mean('fatG'),
    partial: totals.length < cooking.length || totals.some((total) => total.partial),
  };
}

export function totalFacts(total: Total): string {
  return [
    `${total.partial ? '~' : ''}${calories(total.kcal)}`,
    `${grams(total.proteinG)} protein`,
    `${grams(total.carbsG)} carbs`,
    `${grams(total.fatG)} fat`,
  ].join(' · ');
}
