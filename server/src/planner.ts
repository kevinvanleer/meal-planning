import { daysBetween, weekDates } from './dates.ts';
import { MEAL_TYPES } from './import/types.ts';
import type { Course, MealType, Provides } from './import/types.ts';

export type PlanningIngredient = {
  ingredientId: number | null;
  name: string;
  optional: boolean;
  perishable: boolean;
  allergens: string[];
};

export type PlanningRecipe = {
  id: number;
  name: string;
  active: boolean;
  rating: number | null;
  lastCooked: string | null;
  mealTypes: MealType[];
  course: Course;
  provides: Provides[];
  tags: { kind: string; value: string; verified: boolean }[];
  ingredients: PlanningIngredient[];
};

export type Eater = { restrictions: string[]; usuallyEats: boolean };

export type TemplateSlot =
  | { kind: 'free' }
  | { kind: 'tag'; tagKind: string; tagValue: string }
  | { kind: 'recipe'; recipeId: number }
  | { kind: 'off'; offReason: string | null };

export type PlannerContext = {
  recipes: PlanningRecipe[];
  members: Eater[];
  previousWeekRecipeIds: number[];
  onHandIngredientIds: number[];
  mealComponents: Provides[];
  rng: () => number;
};

export type PlannedSlot = {
  date: string;
  mealType: MealType;
  recipeId: number | null;
  sideRecipeIds: number[];
  offReason: string | null;
};

type SlotRequest = {
  date: string;
  mealType: MealType;
  slot: Exclude<TemplateSlot, { kind: 'off' }>;
  weekRecipeIds: number[];
  excludeRecipeId?: number;
};

export const MAX_SIDES = 4;
const MAX_AUTO_SIDES = 2;
const CROCKPOT_LIMIT = 2;
const UNRATED = 3;
const MAX_WEEKS_SINCE_COOKED = 8;
const REPEATED_TRAIT_FACTOR = 0.4;
const UNWANTED_COMPONENT_FACTOR = 0.5;
const DEFAULT_OFF_REASON = 'Off';
const FILL_ORDER = { off: 0, recipe: 1, tag: 2, free: 3 };

function hasTag(recipe: PlanningRecipe, kind: string, value: string): boolean {
  return recipe.tags.some((tag) => tag.kind === kind && tag.value === value);
}

const isCrockpot = (recipe: PlanningRecipe) => hasTag(recipe, 'method', 'crockpot');

export function isSafeFor(recipe: PlanningRecipe, members: Eater[]): boolean {
  const vouchedFor = recipe.tags.some(
    (tag) => tag.kind === 'diet' && tag.value === 'household_ok' && tag.verified,
  );
  if (vouchedFor) return true;
  const restrictions = new Set(
    members.filter((member) => member.usuallyEats).flatMap((member) => member.restrictions),
  );
  const vegan = hasTag(recipe, 'diet', 'vegan');
  if (restrictions.has('vegan') && !vegan) return false;
  if (restrictions.has('vegetarian') && !vegan && !hasTag(recipe, 'diet', 'vegetarian')) return false;
  return !recipe.ingredients.some((ingredient) =>
    ingredient.allergens.some((allergen) => restrictions.has(allergen)),
  );
}

export function breaksCrockpotLimit(recipe: PlanningRecipe, weekRecipes: PlanningRecipe[]): boolean {
  return isCrockpot(recipe) && weekRecipes.filter(isCrockpot).length >= CROCKPOT_LIMIT;
}

function matchesSlot(recipe: PlanningRecipe, slot: SlotRequest['slot']): boolean {
  if (slot.kind === 'recipe') return recipe.id === slot.recipeId;
  if (slot.kind === 'tag') return hasTag(recipe, slot.tagKind, slot.tagValue);
  return true;
}

function traits(recipe: PlanningRecipe): string[] {
  return recipe.tags
    .filter((tag) => tag.kind === 'protein' || tag.kind === 'cuisine')
    .map((tag) => `${tag.kind}:${tag.value}`);
}

export function weigh(
  recipe: PlanningRecipe,
  date: string,
  weekRecipes: PlanningRecipe[],
  onHandIngredientIds: number[],
): number {
  const weeksSinceCooked = recipe.lastCooked
    ? Math.abs(daysBetween(recipe.lastCooked, date)) / 7
    : MAX_WEEKS_SINCE_COOKED;
  const recency = Math.min(Math.max(weeksSinceCooked, 1), MAX_WEEKS_SINCE_COOKED);
  const usedTraits = new Set(weekRecipes.flatMap(traits));
  const repeatedTraits = traits(recipe).filter((trait) => usedTraits.has(trait)).length;
  const usedIngredients = new Set(
    weekRecipes.flatMap((planned) => planned.ingredients.map(({ ingredientId }) => ingredientId)),
  );
  const ingredientIds = new Set(recipe.ingredients.map(({ ingredientId }) => ingredientId));
  const onHandUsed = onHandIngredientIds.filter(
    (id) => ingredientIds.has(id) && !usedIngredients.has(id),
  ).length;
  return (
    (recipe.rating ?? UNRATED) * recency * REPEATED_TRAIT_FACTOR ** repeatedTraits * (1 + onHandUsed)
  );
}

function preference(recipe: PlanningRecipe, mealComponents: Provides[]): number {
  const wanted = recipe.provides.every((component) => mealComponents.includes(component));
  return wanted ? 1 : UNWANTED_COMPONENT_FACTOR;
}

function pickWeighted(
  candidates: PlanningRecipe[],
  weights: number[],
  rng: () => number,
): PlanningRecipe | null {
  let remaining = rng() * weights.reduce((sum, weight) => sum + weight, 0);
  for (const [index, candidate] of candidates.entries()) {
    remaining -= weights[index]!;
    if (remaining < 0) return candidate;
  }
  return candidates.at(-1) ?? null;
}

export function pickRecipe(context: PlannerContext, request: SlotRequest): PlanningRecipe | null {
  const { date, mealType, slot, weekRecipeIds, excludeRecipeId } = request;
  const weekRecipes = context.recipes.filter((recipe) => weekRecipeIds.includes(recipe.id));
  const eligible = context.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.course === 'main' &&
      recipe.id !== excludeRecipeId &&
      !weekRecipeIds.includes(recipe.id) &&
      recipe.mealTypes.includes(mealType) &&
      matchesSlot(recipe, slot) &&
      isSafeFor(recipe, context.members),
  );
  const withinCrockpotLimit = eligible.filter((recipe) => !breaksCrockpotLimit(recipe, weekRecipes));
  const notLastWeek = withinCrockpotLimit.filter(
    (recipe) => !context.previousWeekRecipeIds.includes(recipe.id),
  );
  const candidates = [notLastWeek, withinCrockpotLimit, eligible].find((stage) => stage.length > 0) ?? [];
  const weights = candidates.map(
    (recipe) =>
      weigh(recipe, date, weekRecipes, context.onHandIngredientIds) *
      preference(recipe, context.mealComponents),
  );
  return pickWeighted(candidates, weights, context.rng);
}

export function missingComponents(wanted: Provides[], dishes: { provides: Provides[] }[]): Provides[] {
  return wanted.filter((component) => !dishes.some((dish) => dish.provides.includes(component)));
}

export function pickSides(
  context: PlannerContext,
  meal: { date: string; mealType: MealType; main: PlanningRecipe; keptSides: PlanningRecipe[] },
): PlanningRecipe[] {
  const { date, mealType, main, keptSides } = meal;
  const eligible = context.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.course === 'side' &&
      recipe.mealTypes.includes(mealType) &&
      !keptSides.includes(recipe) &&
      isSafeFor(recipe, context.members),
  );
  const picked: PlanningRecipe[] = [];
  while (picked.length < MAX_AUTO_SIDES && keptSides.length + picked.length < MAX_SIDES) {
    const missing = missingComponents(context.mealComponents, [main, ...keptSides, ...picked]);
    const covers = (recipe: PlanningRecipe) =>
      missing.filter((component) => recipe.provides.includes(component)).length;
    const mostCovered = Math.max(0, ...eligible.map(covers));
    if (mostCovered === 0) break;
    const candidates = eligible.filter((recipe) => covers(recipe) === mostCovered);
    const weights = candidates.map(
      (recipe) =>
        weigh(recipe, date, [], context.onHandIngredientIds) * preference(recipe, context.mealComponents),
    );
    picked.push(pickWeighted(candidates, weights, context.rng)!);
  }
  return picked;
}

export function planWeek(
  context: PlannerContext,
  week: {
    monday: string;
    mealTypes: MealType[];
    template: Partial<Record<MealType, TemplateSlot[]>>;
    existing: { date: string; mealType: MealType; recipeId: number | null }[];
  },
): PlannedSlot[] {
  const slotKey = (slot: { date: string; mealType: MealType }) => `${slot.date} ${slot.mealType}`;
  const occupied = new Set(week.existing.map(slotKey));
  const weekRecipeIds = week.existing.flatMap((meal) => meal.recipeId ?? []);
  const mealTypes = MEAL_TYPES.filter((mealType) => week.mealTypes.includes(mealType));
  const open = weekDates(week.monday)
    .flatMap((date, weekday) =>
      mealTypes.map((mealType) => ({
        date,
        mealType,
        slot: week.template[mealType]?.[weekday] ?? { kind: 'free' as const },
      })),
    )
    .filter((slot) => !occupied.has(slotKey(slot)))
    .sort((a, b) => FILL_ORDER[a.slot.kind] - FILL_ORDER[b.slot.kind]);

  const planned: PlannedSlot[] = [];
  for (const { date, mealType, slot } of open) {
    if (slot.kind === 'off') {
      planned.push({ date, mealType, recipeId: null, sideRecipeIds: [], offReason: slot.offReason ?? DEFAULT_OFF_REASON });
      continue;
    }
    const recipe = pickRecipe(context, { date, mealType, slot, weekRecipeIds });
    if (!recipe) continue;
    weekRecipeIds.push(recipe.id);
    const sideRecipeIds = pickSides(context, { date, mealType, main: recipe, keptSides: [] }).map((side) => side.id);
    planned.push({ date, mealType, recipeId: recipe.id, sideRecipeIds, offReason: null });
  }
  return planned.sort(
    (a, b) =>
      a.date.localeCompare(b.date) || MEAL_TYPES.indexOf(a.mealType) - MEAL_TYPES.indexOf(b.mealType),
  );
}
