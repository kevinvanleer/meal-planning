import type { PlanningIngredient, PlanningRecipe } from '../src/planner.ts';

export function ingredient(
  ingredientId: number,
  overrides: Partial<PlanningIngredient> = {},
): PlanningIngredient {
  return {
    ingredientId,
    name: `ingredient ${ingredientId}`,
    optional: false,
    perishable: false,
    allergens: [],
    ...overrides,
  };
}

export function recipe(id: number, overrides: Partial<PlanningRecipe> = {}): PlanningRecipe {
  return {
    id,
    name: `recipe ${id}`,
    active: true,
    rating: null,
    filler: false,
    weekly: false,
    lastCooked: null,
    mealTypes: ['dinner'],
    course: 'main',
    provides: ['protein', 'carb', 'veg'],
    tags: [],
    ingredients: [],
    ...overrides,
  };
}

export function tag(kind: string, value: string, verified = false) {
  return { kind, value, verified };
}
