import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProposedMeal } from '../src/import/types.ts';
import type { PlannerContext, PlanningRecipe, TemplateSlot, Week } from '../src/planner.ts';
import { reviewProposal } from '../src/weekReview.ts';
import { ingredient, recipe, tag } from './factories.ts';

const MONDAY = '2027-01-04';
const DATES = ['2027-01-04', '2027-01-05', '2027-01-06'];
const FREE: TemplateSlot = { kind: 'free' };
const OFF: TemplateSlot = { kind: 'off', offReason: null };

function context(recipes: PlanningRecipe[], overrides: Partial<PlannerContext> = {}): PlannerContext {
  return {
    recipes,
    members: [{ restrictions: ['gluten'], usuallyEats: true }],
    nearestPlanned: {},
    onHandIngredientIds: [],
    mealComponents: ['protein', 'carb', 'veg'],
    preferences: { dislikes: ['mushrooms'], avoidProteins: ['pork'] },
    rng: () => 0.5,
    ...overrides,
  };
}

function week(template: TemplateSlot[] = [FREE, FREE, FREE], existing: Week['existing'] = []): Week {
  return { monday: MONDAY, mealTypes: ['dinner'], template: { dinner: [...template, OFF, OFF, OFF, OFF] }, existing };
}

const meal = (day: number, mainId: number, sideIds: number[] = []): ProposedMeal => ({
  date: DATES[day]!,
  mealType: 'dinner',
  mainId,
  sideIds,
});
const summary = ({ accepted, invalid }: ReturnType<typeof reviewProposal>) => ({
  accepted: accepted.map((slot) => [slot.date, slot.recipeId]).sort(),
  invalid: invalid.map((slot) => slot.date).sort(),
});
const good = [recipe(1), recipe(2), recipe(3), recipe(4)];

describe('reviewProposal', () => {
  it('accepts a valid week as proposed', () => {
    const result = reviewProposal(context(good), week(), [meal(0, 1), meal(1, 2), meal(2, 3)]);
    assert.deepEqual(summary(result), { accepted: [[DATES[0], 1], [DATES[1], 2], [DATES[2], 3]], invalid: [] });
    assert.deepEqual(result.problems, []);
  });

  it('rejects allergens, never-foods, avoided proteins, wrong courses and meals, inactive and invented recipes', () => {
    const bad = [
      recipe(11, { ingredients: [ingredient(1, { allergens: ['gluten'], optional: true })] }),
      recipe(12, { ingredients: [ingredient(2, { name: 'cremini mushroom' })] }),
      recipe(13, { tags: [tag('protein', 'pork')] }),
      recipe(14, { course: 'side' }),
      recipe(15, { mealTypes: ['breakfast'] }),
      recipe(16, { active: false }),
    ];
    for (const id of [11, 12, 13, 14, 15, 16, 999]) {
      const result = reviewProposal(context([...good, ...bad]), week([FREE, OFF, OFF]), [meal(0, id)]);
      assert.deepEqual(summary(result), { accepted: [], invalid: [DATES[0]] }, String(id));
      assert.equal(result.problems.length, 1);
    }
  });

  it('ignores answers for off, pegged and taken nights, and repeats within the week', () => {
    const taken = [{ date: DATES[1]!, mealType: 'dinner' as const, recipeId: 4 }];
    const result = reviewProposal(context(good), week([OFF, FREE, FREE], taken), [meal(0, 1), meal(1, 2), meal(2, 4)]);
    assert.deepEqual(summary(result), { accepted: [], invalid: [DATES[2]] });
    const twice = reviewProposal(context(good), week(), [meal(0, 1), meal(1, 1), meal(2, 2)]);
    assert.equal(twice.accepted.length, 2);
    assert.equal(twice.invalid.length, 1);
  });

  it('requires the tag of a pegged night', () => {
    const taco = recipe(5, { tags: [tag('cuisine', 'mexican')] });
    const tuesday: TemplateSlot = { kind: 'tag', tagKind: 'cuisine', tagValue: 'mexican' };
    const review = (id: number) => summary(reviewProposal(context([...good, taco]), week([tuesday, OFF, OFF]), [meal(0, id)]));
    assert.deepEqual(review(1), { accepted: [], invalid: [DATES[0]] });
    assert.deepEqual(review(5), { accepted: [[DATES[0], 5]], invalid: [] });
  });

  it('holds back recently planned recipes unless the box is too small', () => {
    const recent = { nearestPlanned: { 1: '2026-12-28' }, preferences: { repeatWeeks: 3 } };
    const review = (pool: PlanningRecipe[]) =>
      summary(reviewProposal(context(pool, recent), week([FREE, OFF, OFF]), [meal(0, 1)]));
    assert.deepEqual(review(good), { accepted: [], invalid: [DATES[0]] });
    assert.deepEqual(review([recipe(1)]), { accepted: [[DATES[0], 1]], invalid: [] });
  });

  it('does not call a night invalid when no recipe could fill it', () => {
    const result = reviewProposal(context([recipe(1)]), week(), [meal(0, 1)]);
    assert.deepEqual(summary(result), { accepted: [[DATES[0], 1]], invalid: [] });
  });

  it('gives up a night for a weekly recipe that was left out', () => {
    const weekly = recipe(9, { weekly: true });
    const result = reviewProposal(context([...good, weekly]), week(), [meal(0, 1), meal(1, 2), meal(2, 3)]);
    assert.equal(result.accepted.length, 2);
    assert.equal(result.invalid.length, 1);
    assert.match(result.problems.join(), /recipe 9 is weekly/);
    const placed = reviewProposal(context([...good, weekly]), week(), [meal(0, 1), meal(1, 9), meal(2, 3)]);
    assert.deepEqual([placed.accepted.length, placed.problems], [3, []]);
  });

  it('repairs sides: drops bad ones, keeps two at most and covers what is missing', () => {
    const main = recipe(1, { provides: ['protein'] });
    const side = (id: number, overrides: Partial<PlanningRecipe>) => recipe(id, { course: 'side', ...overrides });
    const pool = [
      main,
      side(21, { provides: ['veg'], ingredients: [ingredient(1, { allergens: ['gluten'] })] }),
      side(22, { provides: ['veg'] }),
      side(23, { provides: ['carb'] }),
      side(24, { provides: ['carb'] }),
    ];
    const sides = (ids: number[], overrides: Partial<PlannerContext> = {}) =>
      reviewProposal(context(pool, overrides), week([FREE, OFF, OFF]), [meal(0, 1, ids)]).accepted[0]!.sideRecipeIds;
    assert.deepEqual(sides([22, 23]), [22, 23]);
    assert.deepEqual(sides([21, 23, 999, 1]), [23, 22]);
    assert.equal(sides([22, 23, 24]).length, 2);
    assert.deepEqual(sides([23], { mealComponents: ['protein', 'veg'] }), [22]);
  });
});
