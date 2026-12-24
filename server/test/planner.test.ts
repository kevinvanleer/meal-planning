import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSafeFor, pickRecipe, pickSides, planWeek, weigh } from '../src/planner.ts';
import type { MealType, Provides } from '../src/import/types.ts';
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
    mealComponents: ['protein', 'carb', 'veg'],
    rng: () => 0.5,
    ...overrides,
  };
}

function recipes(count: number, overrides: Partial<PlanningRecipe> = {}): PlanningRecipe[] {
  return Array.from({ length: count }, (_, index) => recipe(index + 1, overrides));
}

function plannedIds(ctx: PlannerContext, template = FREE_WEEK, existing: { date: string; recipeId: number | null }[] = []) {
  return planWeek(ctx, {
    monday: MONDAY,
    mealTypes: ['dinner'],
    template: { dinner: template },
    existing: existing.map((meal) => ({ ...meal, mealType: 'dinner' })),
  }).map((slot) => slot.recipeId);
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
      mealTypes: ['dinner'],
      template: { dinner: FREE_WEEK },
      existing: [
        { date: '2027-01-05', mealType: 'dinner', recipeId: 4 },
        { date: '2027-01-06', mealType: 'dinner', recipeId: null },
      ],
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
      const slots = planWeek(context(pool, { rng: () => sample }), {
        monday: MONDAY,
        mealTypes: ['dinner'],
        template: { dinner: template },
        existing: [],
      });
      assert.equal(slots[4]!.recipeId, 2);
      assert.deepEqual(slots[5], { date: '2027-01-09', mealType: 'dinner', recipeId: null, sideRecipeIds: [], offReason: 'Date night' });
      assert.equal(slots[6]!.recipeId, 1);
    }
  });
});

describe('planWeek with several meals a day', () => {
  const ALL: MealType[] = ['breakfast', 'lunch', 'dinner'];
  const suited = (ids: number[], mealTypes: MealType[]) => ids.map((id) => recipe(id, { mealTypes }));
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

  it('fills each slot only with recipes suited to that meal', () => {
    const pool = [
      ...suited(range(1, 7), ['breakfast']),
      ...suited(range(8, 14), ['lunch']),
      ...suited(range(15, 21), ['dinner']),
    ];
    for (const sample of RNG_SAMPLES) {
      const slots = planWeek(context(pool, { rng: () => sample }), {
        monday: MONDAY,
        mealTypes: ALL,
        template: {},
        existing: [],
      });
      assert.equal(slots.length, 21);
      assert.deepEqual(slots.slice(0, 3).map((slot) => [slot.date, slot.mealType]), [
        [MONDAY, 'breakfast'],
        [MONDAY, 'lunch'],
        [MONDAY, 'dinner'],
      ]);
      for (const slot of slots) {
        assert.deepEqual(pool.find((candidate) => candidate.id === slot.recipeId)!.mealTypes, [slot.mealType]);
      }
    }
  });

  it('never repeats a recipe across slots and leaves a slot empty when nothing suits it', () => {
    const pool = [...suited(range(1, 10), ['lunch', 'dinner']), ...suited(range(11, 13), ['breakfast'])];
    for (const sample of RNG_SAMPLES) {
      const slots = planWeek(context(pool, { rng: () => sample }), {
        monday: MONDAY,
        mealTypes: ALL,
        template: {},
        existing: [],
      });
      const ids = slots.map((slot) => slot.recipeId);
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(slots.filter((slot) => slot.mealType === 'breakfast').length, 3);
      assert.equal(slots.filter((slot) => slot.mealType !== 'breakfast').length, 10);
    }
  });

  it('plans exactly as before for a dinner-only household, whatever else the recipes suit', () => {
    const dinnerOnly = recipes(9);
    const versatile = [...suited(range(1, 9), ALL), ...suited(range(10, 15), ['breakfast'])];
    for (const sample of RNG_SAMPLES) {
      const week = { monday: MONDAY, mealTypes: ['dinner' as const], template: { dinner: FREE_WEEK }, existing: [] };
      const before = planWeek(context(dinnerOnly, { rng: () => sample }), week);
      const after = planWeek(context(versatile, { rng: () => sample }), week);
      assert.deepEqual(after, before);
      assert.equal(after.length, 7);
      assert.ok(after.every((slot) => slot.mealType === 'dinner'));
    }
  });

  it('applies pegs and off days to their own meal only', () => {
    const breakfast = [...FREE_WEEK];
    breakfast[0] = { kind: 'off', offReason: 'Sleeping in' };
    breakfast[1] = { kind: 'recipe', recipeId: 1 };
    const dinner = [...FREE_WEEK];
    dinner[0] = { kind: 'tag', tagKind: 'cuisine', tagValue: 'mexican' };
    dinner[1] = { kind: 'off', offReason: 'Date night' };
    const pool = [
      ...suited(range(1, 8), ['breakfast', 'dinner']),
      recipe(9, { mealTypes: ['breakfast', 'dinner'], tags: [tag('cuisine', 'mexican')] }),
      ...suited(range(10, 16), ['breakfast', 'dinner']),
    ];
    for (const sample of RNG_SAMPLES) {
      const slots = planWeek(context(pool, { rng: () => sample }), {
        monday: MONDAY,
        mealTypes: ['dinner', 'breakfast'],
        template: { breakfast, dinner },
        existing: [],
      });
      assert.deepEqual(slots.slice(0, 4), [
        { date: MONDAY, mealType: 'breakfast', recipeId: null, sideRecipeIds: [], offReason: 'Sleeping in' },
        { date: MONDAY, mealType: 'dinner', recipeId: 9, sideRecipeIds: [], offReason: null },
        { date: '2027-01-05', mealType: 'breakfast', recipeId: 1, sideRecipeIds: [], offReason: null },
        { date: '2027-01-05', mealType: 'dinner', recipeId: null, sideRecipeIds: [], offReason: 'Date night' },
      ]);
      assert.equal(slots.length, 14);
    }
  });

  it('leaves a pegged slot empty when the recipe does not suit the meal', () => {
    const lunch = [...FREE_WEEK];
    lunch[0] = { kind: 'recipe', recipeId: 1 };
    const slots = planWeek(context(recipes(3)), {
      monday: MONDAY,
      mealTypes: ['lunch'],
      template: { lunch },
      existing: [],
    });
    assert.deepEqual(slots, []);
  });

  it('keeps existing meals, their recipes and the crockpot limit across all meals', () => {
    const crockpot = { tags: [tag('method', 'crockpot')], mealTypes: ALL };
    const pool = [recipe(1, crockpot), recipe(2, crockpot), recipe(3, crockpot), ...suited(range(4, 30), ALL)];
    for (const sample of RNG_SAMPLES) {
      const slots = planWeek(context(pool, { rng: () => sample, previousWeekRecipeIds: [4] }), {
        monday: MONDAY,
        mealTypes: ALL,
        template: {},
        existing: [
          { date: MONDAY, mealType: 'dinner', recipeId: 1 },
          { date: MONDAY, mealType: 'lunch', recipeId: 5 },
        ],
      });
      const ids = slots.map((slot) => slot.recipeId);
      assert.equal(slots.length, 19);
      assert.deepEqual(slots[0], { date: MONDAY, mealType: 'breakfast', recipeId: ids[0], sideRecipeIds: [], offReason: null });
      assert.ok(!ids.includes(1) && !ids.includes(5) && !ids.includes(4));
      assert.ok(ids.filter((id) => id === 2 || id === 3).length <= 1);
    }
  });
});

describe('sides', () => {
  const protein = recipe(1, { provides: ['protein'] });
  const side = (id: number, provides: Provides[], overrides: Partial<PlanningRecipe> = {}) =>
    recipe(id, { course: 'side', provides, ...overrides });
  const pick = (pool: PlanningRecipe[], overrides: Partial<PlannerContext> = {}, keptSides: PlanningRecipe[] = []) =>
    pickSides(context(pool, overrides), { date: MONDAY, mealType: 'dinner', main: protein, keptSides }).map(({ id }) => id);
  const plan = (pool: PlanningRecipe[], template = FREE_WEEK, overrides: Partial<PlannerContext> = {}) =>
    planWeek(context(pool, overrides), { monday: MONDAY, mealTypes: ['dinner'], template: { dinner: template }, existing: [] });

  it('leaves a balanced bowl alone and completes a protein-only main', () => {
    const pool = [...recipes(6), recipe(7, { provides: ['protein'] }), side(8, ['carb']), side(9, ['veg'])];
    for (const sample of RNG_SAMPLES) {
      const slots = plan(pool, FREE_WEEK, { rng: () => sample });
      assert.deepEqual(slots.map((slot) => slot.recipeId).sort(), [1, 2, 3, 4, 5, 6, 7]);
      for (const { recipeId, sideRecipeIds } of slots) {
        assert.deepEqual([...sideRecipeIds].sort(), recipeId === 7 ? [8, 9] : []);
      }
    }
  });

  it('prefers one side covering both gaps over two, whatever the ratings', () => {
    const pool = [side(2, ['carb'], { rating: 5 }), side(3, ['veg'], { rating: 5 }), side(4, ['carb', 'veg'], { rating: 1 })];
    for (const sample of RNG_SAMPLES) assert.deepEqual(pick(pool, { rng: () => sample }), [4]);
  });

  it('never adds a side that covers nothing missing, and stops when none helps', () => {
    assert.deepEqual(pick([side(2, ['protein']), side(3, [])]), []);
    assert.deepEqual(pick([side(2, ['carb']), side(3, ['carb'])]).length, 1);
    assert.deepEqual(pick([]), []);
  });

  it('adds at most two sides, and none past the limit of four', () => {
    const bare = recipe(1, { provides: [] });
    const pool = [side(2, ['protein']), side(3, ['carb']), side(4, ['veg'])];
    const picked = pickSides(context(pool), { date: MONDAY, mealType: 'dinner', main: bare, keptSides: [] });
    assert.equal(picked.length, 2);
    const kept = [11, 12, 13].map((id) => side(id, ['protein']));
    assert.equal(pick(pool, {}, kept).length, 1);
  });

  it('counts kept sides toward coverage', () => {
    const pool = [side(2, ['carb']), side(3, ['veg'])];
    assert.deepEqual(pick(pool, {}, [side(4, ['carb'])]), [3]);
    assert.deepEqual(pick(pool, {}, [side(4, ['carb', 'veg'])]), []);
  });

  it('leaves out a component the household does not want', () => {
    const lowCarb = { mealComponents: ['protein', 'veg'] as Provides[] };
    const pool = [side(2, ['carb'], { rating: 5 }), side(3, ['veg'])];
    for (const sample of RNG_SAMPLES) assert.deepEqual(pick(pool, { ...lowCarb, rng: () => sample }), [3]);
    assert.deepEqual(pick([side(2, ['carb'])], lowCarb), []);
  });

  it('picks mains with an unwanted component less often, but still picks them', () => {
    const pasta = recipe(1, { provides: ['protein', 'carb', 'veg'] });
    const salad = recipe(2, { provides: ['protein', 'veg'] });
    const seeds = Array.from({ length: 60 }, (_, index) => index / 60);
    const pastaPicks = (pool: PlanningRecipe[], mealComponents: Provides[]) =>
      seeds.filter((seed) => {
        const request = { date: MONDAY, mealType: 'dinner' as const, slot: { kind: 'free' as const }, weekRecipeIds: [] };
        return pickRecipe(context(pool, { mealComponents, rng: () => seed }), request)?.id === 1;
      }).length;
    assert.equal(pastaPicks([pasta, salad], ['protein', 'carb', 'veg']), 30);
    assert.equal(pastaPicks([pasta, salad], ['protein', 'veg']), 20);
    assert.equal(pastaPicks([pasta], ['protein', 'veg']), 60);
  });

  it('picks the same side for the same seed, weighted by rating', () => {
    const pool = [side(2, ['carb', 'veg'], { rating: 1 }), side(3, ['carb', 'veg'], { rating: 4 })];
    const picks = RNG_SAMPLES.map((sample) => pick(pool, { rng: () => sample })[0]);
    assert.deepEqual(picks, [2, 2, 3, 3, 3, 3]);
  });

  it('repeats a side across the week and completes a pegged main', () => {
    const template = [...FREE_WEEK];
    template[6] = { kind: 'recipe', recipeId: 1 };
    const slots = plan([...recipes(7, { provides: ['protein', 'carb'] }), side(8, ['veg'])], template);
    assert.deepEqual(slots.map((slot) => slot.sideRecipeIds), Array(7).fill([8]));
    assert.equal(slots[6]!.recipeId, 1);
  });

  it('applies meal type, active and restrictions, honoring only a verified override', () => {
    const members = [{ restrictions: ['gluten'], usuallyEats: true }];
    const breaded = { ingredients: [ingredient(1, { allergens: ['gluten'], optional: true })] };
    const pool = [
      side(2, ['veg'], breaded),
      side(3, ['veg'], { active: false }),
      side(4, ['veg'], { mealTypes: ['breakfast'] }),
      side(5, ['veg'], { ...breaded, tags: [tag('diet', 'household_ok')] }),
    ];
    assert.deepEqual(pick(pool, { members }), []);
    const vouched = side(6, ['veg'], { ...breaded, tags: [tag('diet', 'household_ok', true)] });
    assert.deepEqual(pick([...pool, vouched], { members }), [6]);
  });

  it('exempts sides from the crockpot and last-week rules', () => {
    const slow = side(9, ['veg'], { tags: [tag('method', 'crockpot')] });
    const crockpots = recipes(2, { provides: ['protein', 'carb'], tags: [tag('method', 'crockpot')] });
    const slots = plan([...crockpots, slow], FREE_WEEK, { previousWeekRecipeIds: [9] });
    assert.deepEqual(slots.map((slot) => slot.sideRecipeIds), [[9], [9]]);
  });
});

describe('relaxation', () => {
  const crockpot = { tags: [tag('method', 'crockpot')] };
  const request = {
    date: '2027-01-06',
    mealType: 'dinner' as const,
    slot: FREE as { kind: 'free' },
    weekRecipeIds: [1, 2],
  };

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
