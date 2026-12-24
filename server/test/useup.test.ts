import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rankUseUpOptions } from '../src/useup.ts';
import type { UseUpInput, UseUpMeal } from '../src/useup.ts';
import { ingredient, recipe } from './factories.ts';

const perishable = (id: number) => ingredient(id, { perishable: true });
const DEFERRED = recipe(1, { ingredients: [perishable(1), perishable(2), ingredient(9)] });
const LIGHT = recipe(2, { ingredients: [perishable(3)] });
const HEAVY = recipe(3, { ingredients: [perishable(4), perishable(5)] });
const FULL_OVERLAP = recipe(4, { ingredients: [perishable(1), perishable(2), ingredient(20), ingredient(21)] });
const PARTIAL_OVERLAP = recipe(5, { ingredients: [perishable(1)] });
const UNRELATED = recipe(6, { ingredients: [ingredient(30)] });

const planned = (date: string, recipeId: number | null, mealType: UseUpMeal['mealType'] = 'dinner'): UseUpMeal => ({
  date,
  mealType,
  recipeId,
  sideRecipeIds: [],
  status: 'planned',
});
const deferred = (mealType: UseUpMeal['mealType'] = 'dinner'): UseUpMeal => ({
  date: '2027-01-08',
  mealType,
  recipeId: 1,
  sideRecipeIds: [],
  status: 'deferred',
});

function input(overrides: Partial<UseUpInput> = {}): UseUpInput {
  return {
    deferredDate: '2027-01-08',
    deferredMealType: 'dinner',
    weekMeals: [
      deferred(),
      planned('2027-01-09', 2),
      planned('2027-01-10', 3),
    ],
    nextWeekOccupiedDates: [],
    recipes: [DEFERRED, LIGHT, HEAVY, FULL_OVERLAP, PARTIAL_OVERLAP, UNRELATED],
    suggestibleRecipeIds: [4, 5, 6],
    stapleIngredientIds: [],
    ...overrides,
  };
}

const summarize = (result: ReturnType<typeof rankUseUpOptions>) =>
  result.options.map((option) => [option.type, option.orphans.length, option.extraIngredients.length]);

describe('rankUseUpOptions', () => {
  it('ranks by waste, then by extra purchases', () => {
    const result = rankUseUpOptions(input());
    assert.deepEqual(result.orphans.map((item) => item.ingredientId), [1, 2]);
    assert.deepEqual(summarize(result), [
      ['recipe', 0, 2],
      ['replace', 1, 0],
      ['recipe', 1, 0],
      ['carry_over', 2, 0],
    ]);
  });

  it('puts an open night first and never offers an off night', () => {
    const result = rankUseUpOptions(
      input({
        weekMeals: [deferred(), planned('2027-01-09', null)],
      }),
    );
    assert.deepEqual(
      result.options.filter((option) => option.type === 'move').map((option) => option.date),
      ['2027-01-10'],
    );
    assert.equal(result.options[0]!.type, 'move');
  });

  it('replaces the later meal with the fewest perishables whose next-week night is free', () => {
    const replaced = (nextWeekOccupiedDates: string[]) =>
      rankUseUpOptions(input({ nextWeekOccupiedDates })).options.flatMap((option) =>
        option.type === 'replace' ? [[option.date, option.displacedTo]] : [],
      );
    assert.deepEqual(replaced([]), [['2027-01-09', '2027-01-16']]);
    assert.deepEqual(replaced(['2027-01-16']), [['2027-01-10', '2027-01-17']]);
    assert.deepEqual(replaced(['2027-01-16', '2027-01-17']), []);
  });

  it('does not count a perishable another remaining meal needs, or a staple as an extra', () => {
    const shares = recipe(2, { ingredients: [perishable(1)] });
    const result = rankUseUpOptions(
      input({ recipes: [DEFERRED, shares, HEAVY, FULL_OVERLAP], stapleIngredientIds: [20] }),
    );
    assert.deepEqual(result.orphans.map((item) => item.ingredientId), [2]);
    const alternative = result.options.find((option) => option.type === 'recipe');
    assert.deepEqual(alternative?.extraIngredients, ['ingredient 21']);
  });

  it('counts every later meal, the same day included, and only moves within its own meal', () => {
    const shares = recipe(2, { ingredients: [perishable(1)] });
    const result = rankUseUpOptions(
      input({
        deferredMealType: 'lunch',
        weekMeals: [
          planned('2027-01-08', 4, 'breakfast'),
          deferred('lunch'),
          planned('2027-01-08', 2, 'dinner'),
          planned('2027-01-09', 3, 'lunch'),
          planned('2027-01-10', 6, 'dinner'),
        ],
        recipes: [DEFERRED, shares, HEAVY, FULL_OVERLAP, UNRELATED],
        suggestibleRecipeIds: [],
      }),
    );
    assert.deepEqual(result.orphans.map((item) => item.ingredientId), [2]);
    assert.deepEqual(
      result.options.map((option) => [option.type, 'date' in option ? option.date : null]),
      [['move', '2027-01-10'], ['carry_over', null], ['replace', '2027-01-09']],
    );
  });

  it('counts the sides of skipped, remaining and moved meals', () => {
    const greens = recipe(7, { course: 'side', ingredients: [perishable(6)] });
    const slaw = recipe(8, { course: 'side', ingredients: [perishable(2)] });
    const recipes = [DEFERRED, LIGHT, HEAVY, greens, slaw];
    const skipped = { ...deferred(), sideRecipeIds: [7] };
    const orphans = (weekMeals: UseUpMeal[]) =>
      rankUseUpOptions(input({ weekMeals, recipes })).orphans.map((item) => item.ingredientId);
    assert.deepEqual(orphans([skipped, planned('2027-01-09', 2)]), [1, 2, 6]);
    assert.deepEqual(orphans([skipped, { ...planned('2027-01-09', 2), sideRecipeIds: [8] }]), [1, 6]);
    const { options } = rankUseUpOptions(input({ weekMeals: [skipped, planned('2027-01-09', 2)], recipes }));
    assert.deepEqual(options.find((option) => option.type === 'move')?.orphans, []);
  });

  it('proposes a side for the next planned meal, never as a main', () => {
    const slaw = recipe(8, { course: 'side', ingredients: [perishable(1), ingredient(40)] });
    const proposed = (next: Partial<UseUpMeal>) =>
      rankUseUpOptions(
        input({
          weekMeals: [deferred(), { ...planned('2027-01-09', 2), ...next }],
          recipes: [DEFERRED, LIGHT, slaw],
          suggestibleRecipeIds: [8],
        }),
      ).options.filter((option) => option.type === 'recipe' || option.type === 'side');
    assert.deepEqual(proposed({}), [
      {
        type: 'side',
        date: '2027-01-09',
        recipeId: 8,
        orphans: [{ ingredientId: 2, name: 'ingredient 2' }],
        extraIngredients: ['ingredient 40'],
      },
    ]);
    assert.deepEqual(proposed({ sideRecipeIds: [8] }), []);
    assert.deepEqual(proposed({ mealType: 'lunch' }), []);
  });
});
