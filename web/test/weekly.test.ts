import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TemplateDay } from '../src/types.ts';
import { frequencyChanges, frequencyTag, pegMealType, pegsFor } from '../src/weekly.ts';

const day = (weekday: number, recipeId: number | null, kind: TemplateDay['kind'] = 'recipe'): TemplateDay => ({
  weekday,
  mealType: 'dinner',
  kind,
  tagKind: null,
  tagValue: null,
  recipeId,
  offReason: null,
});
const name = (weekday: number) => ['Monday', 'Tuesday', 'Wednesday'][weekday]!;

test('finds the nights that peg a recipe and labels them', () => {
  const pegs = pegsFor([day(0, 7), day(1, 7), day(2, 8)], 7);
  assert.equal(frequencyTag(false, pegs, name), 'Every Monday and Tuesday');
  assert.equal(frequencyTag(true, [], name), 'Weekly');
  assert.equal(frequencyTag(false, [], name), null);
});

test('pins the chosen night and frees the others', () => {
  assert.deepEqual(frequencyChanges(1, [day(0, 7)], 'dinner', 7), {
    weekly: false,
    templates: [
      { path: '/template/1?mealType=dinner', body: { kind: 'recipe', recipeId: 7 } },
      { path: '/template/0?mealType=dinner', body: { kind: 'free' } },
    ],
  });
});

test('clears pins when Cumin decides or the recipe is simply weekly', () => {
  const freed = [{ path: '/template/0?mealType=dinner', body: { kind: 'free' } }];
  assert.deepEqual(frequencyChanges('auto', [day(0, 7)], 'dinner', 7), { weekly: false, templates: freed });
  assert.deepEqual(frequencyChanges('weekly', [day(0, 7)], 'dinner', 7), { weekly: true, templates: freed });
});

test('pegs dinner when it can, otherwise a meal both share', () => {
  assert.equal(pegMealType(['lunch', 'dinner'], ['lunch', 'dinner']), 'dinner');
  assert.equal(pegMealType(['breakfast'], ['breakfast', 'dinner']), 'breakfast');
  assert.equal(pegMealType(['breakfast'], ['dinner']), 'dinner');
});
