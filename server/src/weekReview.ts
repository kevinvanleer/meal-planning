import {
  MAX_AUTO_SIDES,
  eligibleSides,
  fitsPreferences,
  mainCandidates,
  openSlots,
  pickSides,
  slotKey,
  unplacedWeeklyMains,
  weeksFromNearest,
} from './planner.ts';
import type { OpenSlot, PlannedSlot, PlannerContext, PlanningRecipe, Week } from './planner.ts';
import type { ProposedMeal } from './import/types.ts';

export type ChoiceSlot = OpenSlot & { slot: Exclude<OpenSlot['slot'], { kind: 'off' }> };

export type Review = { accepted: PlannedSlot[]; invalid: ChoiceSlot[]; problems: string[] };

export function choiceSlots(week: Week): ChoiceSlot[] {
  return openSlots(week).filter(({ slot }) => slot.kind === 'free' || slot.kind === 'tag') as ChoiceSlot[];
}

function settleSides(
  context: PlannerContext,
  meal: { slot: ChoiceSlot; main: PlanningRecipe; sideIds: number[] },
): number[] {
  const { slot, main, sideIds } = meal;
  const { date, mealType } = slot;
  const kept = eligibleSides(context, mealType)
    .filter(
      (recipe) =>
        sideIds.includes(recipe.id) &&
        recipe.provides.some((component) => context.mealComponents.includes(component)),
    )
    .slice(0, MAX_AUTO_SIDES);
  const added = pickSides(context, { date, mealType, main, keptSides: kept }).slice(0, MAX_AUTO_SIDES - kept.length);
  return [...kept, ...added].map((side) => side.id);
}

export function reviewProposal(context: PlannerContext, week: Week, proposed: ProposedMeal[]): Review {
  const open = choiceSlots(week);
  const recipeById = new Map(context.recipes.map((recipe) => [recipe.id, recipe]));
  const existingIds = week.existing.flatMap((meal) => meal.recipeId ?? []);
  const accepted = new Map<string, { slot: ChoiceSlot; main: PlanningRecipe; sideIds: number[] }>();
  const problems: string[] = [];
  const weekRecipeIds = () => [...existingIds, ...[...accepted.values()].map(({ main }) => main.id)];
  const candidatesFor = (slot: ChoiceSlot) => mainCandidates(context, { ...slot, weekRecipeIds: weekRecipeIds() });

  const rest = (meal: ProposedMeal) => {
    const main = recipeById.get(meal.mainId);
    return main ? weeksFromNearest(context, main, meal.date) : -1;
  };
  const mostRestedFirst = [...proposed].sort((a, b) => (rest(a) === rest(b) ? 0 : rest(b) - rest(a)));
  for (const meal of mostRestedFirst) {
    const slot = open.find((candidate) => slotKey(candidate) === slotKey(meal));
    if (!slot || accepted.has(slotKey(meal))) {
      problems.push(`${slotKey(meal)} is not an open slot`);
      continue;
    }
    const main = recipeById.get(meal.mainId);
    if (main && candidatesFor(slot).includes(main)) {
      accepted.set(slotKey(meal), { slot, main, sideIds: meal.sideIds });
    } else if (main && weekRecipeIds().includes(main.id)) {
      problems.push(`${slotKey(meal)}: recipe ${meal.mainId} is already on this week`);
    } else {
      problems.push(`${slotKey(meal)}: recipe ${meal.mainId} does not fit this slot or was planned too recently`);
    }
  }

  const unfilled = open.filter((slot) => !accepted.has(slotKey(slot)));
  for (const recipe of unplacedWeeklyMains(context, week, weekRecipeIds())) {
    const suits = ({ slot, mealType }: ChoiceSlot) => slot.kind === 'free' && recipe.mealTypes.includes(mealType);
    const spare = unfilled.findIndex(suits);
    if (spare !== -1) unfilled.splice(spare, 1);
    else {
      const replaced = [...accepted.values()].findLast(({ slot, main }) => suits(slot) && !main.weekly);
      if (!replaced) continue;
      accepted.delete(slotKey(replaced.slot));
    }
    if (fitsPreferences(recipe, context.preferences)) {
      problems.push(`recipe ${recipe.id} is weekly and must be on this week`);
    }
  }

  return {
    accepted: [...accepted.values()].map((meal) => ({
      date: meal.slot.date,
      mealType: meal.slot.mealType,
      recipeId: meal.main.id,
      sideRecipeIds: settleSides(context, meal),
      offReason: null,
    })),
    invalid: open.filter((slot) => !accepted.has(slotKey(slot)) && candidatesFor(slot).length > 0),
    problems,
  };
}
