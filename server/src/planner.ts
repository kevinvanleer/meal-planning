import { daysBetween, mondayOf, weekDates, weekdayIndex } from './dates.ts';
import { mentionsDislike } from './import/preferences.ts';
import { MEAL_TYPES } from './import/types.ts';
import type { Course, MealType, Preferences, Provides } from './import/types.ts';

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
  filler: boolean;
  weekly: boolean;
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
  nearestPlanned: Record<number, string>;
  onHandIngredientIds: number[];
  mealComponents: Provides[];
  preferences: Preferences;
  rng: () => number;
};

export type Week = {
  monday: string;
  mealTypes: MealType[];
  template: Partial<Record<MealType, TemplateSlot[]>>;
  existing: { date: string; mealType: MealType; recipeId: number | null }[];
  from?: string;
  kinds?: TemplateSlot['kind'][];
};

export type OpenSlot = { date: string; mealType: MealType; slot: TemplateSlot };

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
export const MAX_AUTO_SIDES = 2;
const CROCKPOT_LIMIT = 2;
const UNRATED = 3;
const MAX_WEEKS_SINCE_COOKED = 8;
const REPEATED_TRAIT_FACTOR = 0.4;
const UNWANTED_COMPONENT_FACTOR = 0.5;
const LIKED_FACTOR = 1.5;
const UNRATED_FILLER_FACTOR = 0.05;
const DEFAULT_REPEAT_WEEKS = 2;
const WEEKNIGHT_EFFORT_FACTOR = 0.3;
const LAST_WEEKNIGHT = 3;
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

export function fitsPreferences(recipe: PlanningRecipe, preferences: Preferences): boolean {
  const avoided = (preferences.avoidProteins ?? []).filter(
    (protein) => recipe.course === 'main' || protein !== 'vegetarian',
  );
  return (
    !avoided.some((protein) => hasTag(recipe, 'protein', protein)) &&
    !mentionsDislike(recipe.ingredients.map((ingredient) => ingredient.name), preferences)
  );
}

function preference(recipe: PlanningRecipe, date: string, context: PlannerContext): number {
  const { proteins = [], methods = [], maxWeeknightEffort = Infinity } = context.preferences;
  const wanted = recipe.provides.every((component) => context.mealComponents.includes(component));
  const tooMuchEffort =
    weekdayIndex(date) <= LAST_WEEKNIGHT &&
    recipe.tags.some((tag) => tag.kind === 'effort' && Number(tag.value) > maxWeeknightEffort);
  return (
    (wanted ? 1 : UNWANTED_COMPONENT_FACTOR) *
    (proteins.some((protein) => hasTag(recipe, 'protein', protein)) ? LIKED_FACTOR : 1) *
    (methods.some((method) => hasTag(recipe, 'method', method)) ? LIKED_FACTOR : 1) *
    (tooMuchEffort ? WEEKNIGHT_EFFORT_FACTOR : 1) *
    (recipe.filler && recipe.rating === null ? UNRATED_FILLER_FACTOR : 1)
  );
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

export function eligibleMains(context: PlannerContext, request: SlotRequest): PlanningRecipe[] {
  const { mealType, slot, weekRecipeIds, excludeRecipeId } = request;
  return context.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.course === 'main' &&
      recipe.id !== excludeRecipeId &&
      !weekRecipeIds.includes(recipe.id) &&
      recipe.mealTypes.includes(mealType) &&
      matchesSlot(recipe, slot) &&
      isSafeFor(recipe, context.members) &&
      (slot.kind === 'recipe' || fitsPreferences(recipe, context.preferences)),
  );
}

export function weeksFromNearest(context: PlannerContext, recipe: PlanningRecipe, date: string): number {
  const nearest = context.nearestPlanned[recipe.id];
  return nearest ? Math.abs(daysBetween(mondayOf(nearest), mondayOf(date))) / 7 : Infinity;
}

export function mainCandidates(context: PlannerContext, request: SlotRequest): PlanningRecipe[] {
  const { date, weekRecipeIds } = request;
  const { repeatWeeks } = context.preferences;
  const weekRecipes = context.recipes.filter((recipe) => weekRecipeIds.includes(recipe.id));
  const eligible = eligibleMains(context, request);
  const withinCrockpotLimit = eligible.filter((recipe) => !breaksCrockpotLimit(recipe, weekRecipes));
  const weeksRested = (recipe: PlanningRecipe) => weeksFromNearest(context, recipe, date);
  const rested = withinCrockpotLimit.filter(
    (recipe) => recipe.weekly || weeksRested(recipe) >= (repeatWeeks ?? DEFAULT_REPEAT_WEEKS),
  );
  const mostRested = (stage: PlanningRecipe[]) => {
    const longest = Math.max(...stage.map(weeksRested));
    return repeatWeeks ? stage.filter((recipe) => weeksRested(recipe) === longest) : stage;
  };
  return [rested, mostRested(withinCrockpotLimit), mostRested(eligible)].find((stage) => stage.length > 0) ?? [];
}

export function pickRecipe(context: PlannerContext, request: SlotRequest): PlanningRecipe | null {
  const weekRecipes = context.recipes.filter((recipe) => request.weekRecipeIds.includes(recipe.id));
  const candidates = mainCandidates(context, request);
  const weights = candidates.map(
    (recipe) =>
      weigh(recipe, request.date, weekRecipes, context.onHandIngredientIds) *
      preference(recipe, request.date, context),
  );
  return pickWeighted(candidates, weights, context.rng);
}

export function missingComponents(wanted: Provides[], dishes: { provides: Provides[] }[]): Provides[] {
  return wanted.filter((component) => !dishes.some((dish) => dish.provides.includes(component)));
}

export function eligibleSides(context: PlannerContext, mealType: MealType): PlanningRecipe[] {
  return context.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.course === 'side' &&
      recipe.mealTypes.includes(mealType) &&
      isSafeFor(recipe, context.members) &&
      fitsPreferences(recipe, context.preferences),
  );
}

export function pickSides(
  context: PlannerContext,
  meal: { date: string; mealType: MealType; main: PlanningRecipe; keptSides: PlanningRecipe[] },
): PlanningRecipe[] {
  const { date, mealType, main, keptSides } = meal;
  const eligible = eligibleSides(context, mealType).filter((recipe) => !keptSides.includes(recipe));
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
        weigh(recipe, date, [], context.onHandIngredientIds) * preference(recipe, date, context),
    );
    picked.push(pickWeighted(candidates, weights, context.rng)!);
  }
  return picked;
}

function bySlot(a: { date: string; mealType: MealType }, b: { date: string; mealType: MealType }): number {
  return a.date.localeCompare(b.date) || MEAL_TYPES.indexOf(a.mealType) - MEAL_TYPES.indexOf(b.mealType);
}

export const slotKey = ({ date, mealType }: { date: string; mealType: MealType }) => `${date} ${mealType}`;

export function openSlots({ monday, mealTypes, template, existing, from = monday, kinds }: Week): OpenSlot[] {
  const occupied = new Set(existing.map(slotKey));
  return weekDates(monday)
    .flatMap((date, weekday) =>
      MEAL_TYPES.filter((mealType) => mealTypes.includes(mealType)).map((mealType) => ({
        date,
        mealType,
        slot: template[mealType]?.[weekday] ?? { kind: 'free' as const },
      })),
    )
    .filter((open) => open.date >= from && !occupied.has(slotKey(open)) && (kinds?.includes(open.slot.kind) ?? true))
    .sort((a, b) => FILL_ORDER[a.slot.kind] - FILL_ORDER[b.slot.kind]);
}

export function unplacedWeeklyMains(context: PlannerContext, week: Week, weekRecipeIds: number[]): PlanningRecipe[] {
  const pegged = week.mealTypes
    .flatMap((mealType) => week.template[mealType] ?? [])
    .flatMap((slot) => (slot.kind === 'recipe' ? slot.recipeId : []));
  return context.recipes
    .filter(
      (recipe) =>
        recipe.weekly &&
        recipe.active &&
        recipe.course === 'main' &&
        ![...pegged, ...weekRecipeIds].includes(recipe.id) &&
        isSafeFor(recipe, context.members),
    )
    .sort((a, b) => (b.rating ?? UNRATED) - (a.rating ?? UNRATED));
}

export function planWeek(context: PlannerContext, week: Week): PlannedSlot[] {
  const weekRecipeIds = week.existing.flatMap((meal) => meal.recipeId ?? []);
  const open = openSlots(week);
  const planned: PlannedSlot[] = [];
  const place = ({ date, mealType }: { date: string; mealType: MealType }, recipe: PlanningRecipe) => {
    weekRecipeIds.push(recipe.id);
    const sideRecipeIds = pickSides(context, { date, mealType, main: recipe, keptSides: [] }).map((side) => side.id);
    planned.push({ date, mealType, recipeId: recipe.id, sideRecipeIds, offReason: null });
  };
  const fill = ({ date, mealType, slot }: OpenSlot) => {
    if (slot.kind === 'off') {
      const offReason = slot.offReason ?? DEFAULT_OFF_REASON;
      planned.push({ date, mealType, recipeId: null, sideRecipeIds: [], offReason });
      return;
    }
    const recipe = pickRecipe(context, { date, mealType, slot, weekRecipeIds });
    if (recipe) place({ date, mealType }, recipe);
  };

  open.filter(({ slot }) => slot.kind !== 'free').forEach(fill);

  const free = open.filter(({ slot }) => slot.kind === 'free');
  for (const recipe of unplacedWeeklyMains(context, week, weekRecipeIds)) {
    const suited = free.filter(({ mealType }) => recipe.mealTypes.includes(mealType));
    const chosen = suited[Math.floor(context.rng() * suited.length)];
    if (!chosen) continue;
    free.splice(free.indexOf(chosen), 1);
    place(chosen, recipe);
  }

  free.forEach(fill);
  return planned.sort(bySlot);
}
