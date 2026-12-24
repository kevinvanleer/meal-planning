import { addDays, weekDates, mondayOf } from './dates.ts';
import { MEAL_TYPES } from './import/types.ts';
import type { MealType } from './import/types.ts';
import type { PlanningRecipe } from './planner.ts';

export type UseUpMeal = {
  date: string;
  mealType: MealType;
  recipeId: number | null;
  status: 'planned' | 'made' | 'deferred';
};

export type Perishable = { ingredientId: number; name: string };

type Outcome = { orphans: Perishable[]; extraIngredients: string[] };

export type UseUpOption = Outcome &
  (
    | { type: 'move'; date: string }
    | { type: 'replace'; date: string; displacedRecipeId: number; displacedTo: string }
    | { type: 'recipe'; date: string; recipeId: number }
    | { type: 'carry_over' }
  );

export type UseUpInput = {
  deferredDate: string;
  deferredMealType: MealType;
  weekMeals: UseUpMeal[];
  nextWeekOccupiedDates: string[];
  recipes: PlanningRecipe[];
  suggestibleRecipeIds: number[];
  stapleIngredientIds: number[];
};

const MAX_RECIPE_OPTIONS = 3;

type Slot = { date: string; mealType: MealType };

export function isLaterSlot(slot: Slot, than: Slot): boolean {
  if (slot.date !== than.date) return slot.date > than.date;
  return MEAL_TYPES.indexOf(slot.mealType) > MEAL_TYPES.indexOf(than.mealType);
}

function requiredPerishables(recipe: PlanningRecipe): Perishable[] {
  return recipe.ingredients.flatMap(({ ingredientId, name, perishable, optional }) =>
    perishable && !optional && ingredientId !== null ? [{ ingredientId, name }] : [],
  );
}

function uniqueById(items: Perishable[]): Perishable[] {
  return [...new Map(items.map((item) => [item.ingredientId, item])).values()];
}

function byWaste(a: Outcome, b: Outcome): number {
  return (
    a.orphans.length - b.orphans.length || a.extraIngredients.length - b.extraIngredients.length
  );
}

export function rankUseUpOptions(input: UseUpInput): { orphans: Perishable[]; options: UseUpOption[] } {
  const { deferredDate, deferredMealType, weekMeals, recipes } = input;
  const recipeById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const deferredSlot = { date: deferredDate, mealType: deferredMealType };
  const deferredMeal = weekMeals.find(
    (meal) => meal.date === deferredDate && meal.mealType === deferredMealType,
  );
  const deferred = recipeById.get(deferredMeal?.recipeId ?? -1);
  if (!deferred) return { orphans: [], options: [] };

  const remaining = weekMeals.flatMap((meal) => {
    const recipe = recipeById.get(meal.recipeId ?? -1);
    return isLaterSlot(meal, deferredSlot) && meal.status === 'planned' && recipe
      ? [{ date: meal.date, mealType: meal.mealType, recipe }]
      : [];
  });
  const remainingRecipes = remaining.map(({ recipe }) => recipe);
  const bought = uniqueById([deferred, ...remainingRecipes].flatMap(requiredPerishables));
  const orphansGiven = (cooked: PlanningRecipe[]) => {
    const needed = new Set(cooked.flatMap(requiredPerishables).map((item) => item.ingredientId));
    return bought.filter((item) => !needed.has(item.ingredientId));
  };
  const orphans = orphansGiven(remainingRecipes);

  const occupied = new Set(
    weekMeals.filter((meal) => meal.mealType === deferredMealType).map((meal) => meal.date),
  );
  const openNights = weekDates(mondayOf(deferredDate)).filter(
    (date) => date > deferredDate && !occupied.has(date),
  );
  const moves: UseUpOption[] = openNights.map((date) => ({
    type: 'move',
    date,
    orphans: orphansGiven([...remainingRecipes, deferred]),
    extraIngredients: [],
  }));

  const replaceable = remaining
    .filter(
      ({ date, mealType }) =>
        mealType === deferredMealType && !input.nextWeekOccupiedDates.includes(addDays(date, 7)),
    )
    .sort((a, b) => requiredPerishables(a.recipe).length - requiredPerishables(b.recipe).length)[0];
  const replacements: UseUpOption[] = replaceable
    ? [
        {
          type: 'replace',
          date: replaceable.date,
          displacedRecipeId: replaceable.recipe.id,
          displacedTo: addDays(replaceable.date, 7),
          orphans: orphansGiven([
            ...remaining.filter((meal) => meal !== replaceable).map(({ recipe }) => recipe),
            deferred,
          ]),
          extraIngredients: [],
        },
      ]
    : [];

  const inWeek = new Set(weekMeals.map((meal) => meal.recipeId));
  const orphanIds = new Set(orphans.map((item) => item.ingredientId));
  const spareIds = new Set([
    ...input.stapleIngredientIds,
    ...deferred.ingredients.map((ingredient) => ingredient.ingredientId),
  ]);
  const alternatives: UseUpOption[] = recipes
    .filter(
      (recipe) =>
        input.suggestibleRecipeIds.includes(recipe.id) &&
        !inWeek.has(recipe.id) &&
        requiredPerishables(recipe).some((item) => orphanIds.has(item.ingredientId)),
    )
    .map((recipe) => ({
      type: 'recipe' as const,
      date: openNights[0] ?? deferredDate,
      recipeId: recipe.id,
      orphans: orphansGiven([...remainingRecipes, recipe]),
      extraIngredients: recipe.ingredients
        .filter(({ optional, ingredientId }) => !optional && (ingredientId === null || !spareIds.has(ingredientId)))
        .map(({ name }) => name),
    }))
    .sort(byWaste)
    .slice(0, MAX_RECIPE_OPTIONS);

  const carryOver: UseUpOption = { type: 'carry_over', orphans, extraIngredients: [] };
  return {
    orphans,
    options: [...moves, ...replacements, ...alternatives, carryOver].sort(byWaste),
  };
}
