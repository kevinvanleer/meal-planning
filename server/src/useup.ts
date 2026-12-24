import { addDays, weekDates, mondayOf } from './dates.ts';
import { MEAL_TYPES } from './import/types.ts';
import type { MealType } from './import/types.ts';
import { MAX_SIDES } from './planner.ts';
import type { PlanningRecipe } from './planner.ts';

export type UseUpMeal = {
  date: string;
  mealType: MealType;
  recipeId: number | null;
  sideRecipeIds: number[];
  status: 'planned' | 'made' | 'deferred';
};

export type Perishable = { ingredientId: number; name: string };

type Outcome = { orphans: Perishable[]; extraIngredients: string[] };

export type UseUpOption = Outcome &
  (
    | { type: 'move'; date: string }
    | { type: 'replace'; date: string; displacedRecipeId: number; displacedTo: string }
    | { type: 'recipe'; date: string; recipeId: number }
    | { type: 'side'; date: string; recipeId: number }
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
const MAX_SIDE_OPTIONS = 2;

type Slot = { date: string; mealType: MealType };

export function isLaterSlot(slot: Slot, than: Slot): boolean {
  if (slot.date !== than.date) return slot.date > than.date;
  return MEAL_TYPES.indexOf(slot.mealType) > MEAL_TYPES.indexOf(than.mealType);
}

function requiredPerishables(dishes: PlanningRecipe[]): Perishable[] {
  return dishes
    .flatMap((dish) => dish.ingredients)
    .flatMap(({ ingredientId, name, perishable, optional }) =>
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
  const sidesOf = (meal: UseUpMeal) => meal.sideRecipeIds.flatMap((id) => recipeById.get(id) ?? []);
  const deferredMain = recipeById.get(deferredMeal?.recipeId ?? -1);
  if (!deferredMeal || !deferredMain) return { orphans: [], options: [] };
  const deferredSides = sidesOf(deferredMeal);
  const deferred = [deferredMain, ...deferredSides];

  const remaining = weekMeals.flatMap((meal) => {
    const main = recipeById.get(meal.recipeId ?? -1);
    return isLaterSlot(meal, deferredSlot) && meal.status === 'planned' && main
      ? [{ date: meal.date, mealType: meal.mealType, main, dishes: [main, ...sidesOf(meal)] }]
      : [];
  });
  const remainingRecipes = remaining.flatMap(({ dishes }) => dishes);
  const bought = uniqueById(requiredPerishables([...deferred, ...remainingRecipes]));
  const orphansGiven = (cooked: PlanningRecipe[]) => {
    const needed = new Set(requiredPerishables(cooked).map((item) => item.ingredientId));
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
    orphans: orphansGiven([...remainingRecipes, ...deferred]),
    extraIngredients: [],
  }));

  const replaceable = remaining
    .filter(
      ({ date, mealType }) =>
        mealType === deferredMealType && !input.nextWeekOccupiedDates.includes(addDays(date, 7)),
    )
    .sort((a, b) => requiredPerishables(a.dishes).length - requiredPerishables(b.dishes).length)[0];
  const replacements: UseUpOption[] = replaceable
    ? [
        {
          type: 'replace',
          date: replaceable.date,
          displacedRecipeId: replaceable.main.id,
          displacedTo: addDays(replaceable.date, 7),
          orphans: orphansGiven([
            ...remaining.filter((meal) => meal !== replaceable).flatMap(({ dishes }) => dishes),
            ...deferred,
          ]),
          extraIngredients: [],
        },
      ]
    : [];

  const inWeek = new Set(weekMeals.map((meal) => meal.recipeId));
  const orphanIds = new Set(orphans.map((item) => item.ingredientId));
  const spareIds = new Set([
    ...input.stapleIngredientIds,
    ...deferred.flatMap((dish) => dish.ingredients).map((ingredient) => ingredient.ingredientId),
  ]);
  const suggestible = recipes.filter(
    (recipe) =>
      input.suggestibleRecipeIds.includes(recipe.id) &&
      requiredPerishables([recipe]).some((item) => orphanIds.has(item.ingredientId)),
  );
  const extrasFor = (recipe: PlanningRecipe) =>
    recipe.ingredients
      .filter(({ optional, ingredientId }) => !optional && (ingredientId === null || !spareIds.has(ingredientId)))
      .map(({ name }) => name);
  const sidesLeftInPlace = openNights.length > 0 ? [] : deferredSides;
  const alternatives: UseUpOption[] = suggestible
    .filter((recipe) => recipe.course === 'main' && !inWeek.has(recipe.id))
    .map((recipe) => ({
      type: 'recipe' as const,
      date: openNights[0] ?? deferredDate,
      recipeId: recipe.id,
      orphans: orphansGiven([...remainingRecipes, ...sidesLeftInPlace, recipe]),
      extraIngredients: extrasFor(recipe),
    }))
    .sort(byWaste)
    .slice(0, MAX_RECIPE_OPTIONS);

  const nextMeal = remaining.find(
    ({ mealType, dishes }) => mealType === deferredMealType && dishes.length <= MAX_SIDES,
  );
  const extraSides: UseUpOption[] = nextMeal
    ? suggestible
        .filter((recipe) => recipe.course === 'side' && !nextMeal.dishes.includes(recipe))
        .map((recipe) => ({
          type: 'side' as const,
          date: nextMeal.date,
          recipeId: recipe.id,
          orphans: orphansGiven([...remainingRecipes, recipe]),
          extraIngredients: extrasFor(recipe),
        }))
        .sort(byWaste)
        .slice(0, MAX_SIDE_OPTIONS)
    : [];

  const carryOver: UseUpOption = { type: 'carry_over', orphans, extraIngredients: [] };
  return {
    orphans,
    options: [...moves, ...replacements, ...alternatives, ...extraSides, carryOver].sort(byWaste),
  };
}
