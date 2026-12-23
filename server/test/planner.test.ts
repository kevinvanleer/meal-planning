import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSafeFor, pickRecipe, planWeek, weigh } from '../src/planner.ts';
import type { PlannerContext, PlanningRecipe, TemplateSlot } from '../src/planner.ts';
import { ingredient, recipe, tag } from './factories.ts';

const MONDAY = '2027-01-04';
const FREE: TemplateSlot = { kind: 'free' };
const FREE_WEEK: TemplateSlot[] = Array.from({ length: 7 }, () => FREE);
const RNG_SAMPLES = [0, 0.13, 0.37, 0.5, 0.71, 0.99];

function context(recipes: PlanningRecipe[], overrides: Partial<PlannerContext> = {}): PlannerContext {
  return {
    recipes,
    members: [],
    previousWeekRecipeIds: [],
    onHandIngredientIds: [],
    rng: () => 0.5,
    ...overrides,
  };
}

function recipes(count: number, overrides: Partial<PlanningRecipe> = {}): PlanningRecipe[] {
  return Array.from({ length: count }, (_, index) => recipe(index + 1, overrides));
}

function plannedIds(ctx: PlannerContext, template = FREE_WEEK, existing: { date: string; recipeId: number | null }[] = []) {
  return planWeek(ctx, { monday: MONDAY, template, existing }).map((slot) => slot.recipeId);
}

describe('planWeek', () => {
  it('fills seven nights without repeating or using inactive and previous-week recipes', () => {
    const pool = [...recipes(9), recipe(10, { active: false })];
    for (const sample of RNG_SAMPLES) {
      const ids = plannedIds(context(pool, { previousWeekRecipeIds: [1, 2], rng: () => sample }));
      assert.deepEqual([...ids].sort(), [3, 4, 5, 6, 7, 8, 9]);
    }
  });

  it('never touches nights that already have a meal', () => {
    const slots = planWeek(context(recipes(10)), {
      monday: MONDAY,
      template: FREE_WEEK,
      existing: [{ date: '2027-01-05', recipeId: 4 }, { date: '2027-01-06', recipeId: null }],
    });
    assert.equal(slots.length, 5);
    assert.ok(!slots.some((slot) => ['2027-01-05', '2027-01-06'].includes(slot.date)));
    assert.ok(!slots.some((slot) => slot.recipeId === 4));
  });

  it('counts existing crockpot meals toward the limit of two', () => {
    const crockpot = { tags: [tag('method', 'crockpot')] };
    const pool = [recipe(1, crockpot), recipe(2, crockpot), recipe(3, crockpot), ...[4, 5, 6, 7, 8, 9].map((id) => recipe(id))];
    for (const sample of RNG_SAMPLES) {
      const ids = plannedIds(context(pool, { rng: () => sample }), FREE_WEEK, [{ date: MONDAY, recipeId: 1 }]);
      assert.ok(ids.filter((id) => id === 2 || id === 3).length <= 1);
    }
  });

  it('honors off, recipe and tag slots before free ones can take their recipes', () => {
    const template = [...FREE_WEEK];
    template[4] = { kind: 'tag', tagKind: 'cuisine', tagValue: 'mexican' };
    template[5] = { kind: 'off', offReason: 'Date night' };
    template[6] = { kind: 'recipe', recipeId: 1 };
    const pool = [recipe(1), recipe(2, { tags: [tag('cuisine', 'mexican')] }), ...[3, 4, 5, 6].map((id) => recipe(id))];
    for (const sample of RNG_SAMPLES) {
      const slots = planWeek(context(pool, { rng: () => sample }), { monday: MONDAY, template, existing: [] });
      assert.equal(slots[4]!.recipeId, 2);
      assert.deepEqual(slots[5], { date: '2027-01-09', recipeId: null, offReason: 'Date night' });
      assert.equal(slots[6]!.recipeId, 1);
    }
  });
});

describe('relaxation', () => {
  const crockpot = { tags: [tag('method', 'crockpot')] };
  const request = { date: '2027-01-06', slot: FREE as { kind: 'free' }, weekRecipeIds: [1, 2] };

  it('relaxes the previous-week repeat before the crockpot limit', () => {
    const pool = [recipe(1, crockpot), recipe(2, crockpot), recipe(3, crockpot), recipe(4)];
    assert.equal(pickRecipe(context(pool, { previousWeekRecipeIds: [4] }), request)?.id, 4);
  });

  it('relaxes the crockpot limit when nothing else is left', () => {
    const pool = [recipe(1, crockpot), recipe(2, crockpot), recipe(3, crockpot)];
    assert.equal(pickRecipe(context(pool), request)?.id, 3);
  });

  it('leaves the slot empty rather than relaxing restrictions, active, or same-week repeats', () => {
    const pool = [
      recipe(1),
      recipe(2),
      recipe(3, { active: false }),
      recipe(4, { ingredients: [ingredient(1, { allergens: ['gluten'] })] }),
    ];
    const members = [{ restrictions: ['gluten'], usuallyEats: true }];
    assert.equal(pickRecipe(context(pool, { members }), request), null);
  });
});

describe('isSafeFor', () => {
  const pasta = recipe(1, { ingredients: [ingredient(1, { allergens: ['gluten'] })] });
  const glutenFree = [{ restrictions: ['gluten'], usuallyEats: true }];

  it('excludes allergens in any ingredient, optional included, for people who usually eat', () => {
    assert.equal(isSafeFor(pasta, glutenFree), false);
    assert.equal(isSafeFor(pasta, [{ restrictions: ['gluten'], usuallyEats: false }]), true);
    const optional = recipe(2, { ingredients: [ingredient(1, { allergens: ['gluten'], optional: true })] });
    assert.equal(isSafeFor(optional, glutenFree), false);
    assert.equal(isSafeFor({ ...optional, tags: [tag('diet', 'household_ok', true)] }, glutenFree), true);
  });

  it('trusts household_ok only once verified', () => {
    assert.equal(isSafeFor({ ...pasta, tags: [tag('diet', 'household_ok', false)] }, glutenFree), false);
    assert.equal(isSafeFor({ ...pasta, tags: [tag('diet', 'household_ok', true)] }, glutenFree), true);
  });

  it('requires a diet tag for vegetarians and vegans', () => {
    const vegetarian = [{ restrictions: ['vegetarian'], usuallyEats: true }];
    const vegan = [{ restrictions: ['vegan'], usuallyEats: true }];
    assert.equal(isSafeFor(recipe(1), vegetarian), false);
    assert.equal(isSafeFor(recipe(1, { tags: [tag('diet', 'vegetarian')] }), vegetarian), true);
    assert.equal(isSafeFor(recipe(1, { tags: [tag('diet', 'vegetarian')] }), vegan), false);
    assert.equal(isSafeFor(recipe(1, { tags: [tag('diet', 'vegan')] }), vegetarian), true);
  });
});

describe('weigh', () => {
  const base = weigh(recipe(1), MONDAY, [], []);

  it('treats unrated as three stars and scales with rating', () => {
    assert.equal(weigh(recipe(1, { rating: 3 }), MONDAY, [], []), base);
    assert.ok(weigh(recipe(1, { rating: 5 }), MONDAY, [], []) > base);
  });

  it('prefers recipes cooked longer ago, up to a cap', () => {
    const cooked = (lastCooked: string) => weigh(recipe(1, { lastCooked }), MONDAY, [], []);
    assert.ok(cooked('2026-12-21') < cooked('2026-12-07'));
    assert.equal(cooked('2026-01-01'), base);
  });

  it('penalizes a repeated protein and rewards unused on-hand ingredients', () => {
    const chicken = { tags: [tag('protein', 'chicken')] };
    assert.ok(weigh(recipe(1, chicken), MONDAY, [recipe(2, chicken)], []) < base);
    const spinach = { ingredients: [ingredient(7)] };
    assert.ok(weigh(recipe(1, spinach), MONDAY, [], [7]) > base);
    assert.equal(weigh(recipe(1, spinach), MONDAY, [recipe(2, spinach)], [7]), base);
  });
});
