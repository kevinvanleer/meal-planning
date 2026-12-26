import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  answersFrom,
  defaultAnswers,
  householdPayload,
  memberChanges,
  preferencesPayload,
  repeatOptions,
  servings,
  starterProgress,
  templateChanges,
} from '../src/interview.ts';
import type { Household, TemplateDay } from '../src/types.ts';

const person = (name: string, usuallyEats = true, id?: number) => ({ id, name, restrictions: [], usuallyEats });
const day = (weekday: number, kind: TemplateDay['kind']): TemplateDay => ({
  weekday,
  mealType: 'dinner',
  kind,
  tagKind: null,
  tagValue: null,
  recipeId: null,
  offReason: null,
});

test('serves the people who usually eat', () => {
  const people = [person('A'), person('B'), person('C', false), person('  ')];
  assert.equal(servings({ ...defaultAnswers(), people }), 2);
  assert.equal(servings({ ...defaultAnswers(), people: [person('C', false)] }), 1);
  assert.equal(servings(defaultAnswers()), 3);
  assert.equal(servings(defaultAnswers(), 5), 5);
});

test('leaves unanswered preferences out and keeps the preselected ones', () => {
  assert.deepEqual(preferencesPayload(defaultAnswers()), { maxWeeknightEffort: 3, variety: 'mix', repeatWeeks: 4 });
  assert.deepEqual(
    preferencesPayload({ ...defaultAnswers(), loved: ['beef'], never: ['fish'], dislikes: ['olives'], effort: 2 }),
    { proteins: ['beef'], avoidProteins: ['fish'], dislikes: ['olives'], maxWeeknightEffort: 2, variety: 'mix', repeatWeeks: 4 },
  );
});

test('builds the household update', () => {
  const payload = householdPayload({ ...defaultAnswers(), name: ' Home ', people: [person('A')], cuisines: ['italian'] });
  assert.equal(payload.name, 'Home');
  assert.equal(payload.defaultServings, 1);
  assert.deepEqual(payload.mealTypes, ['dinner']);
  assert.deepEqual(payload.mealComponents, ['protein', 'carb', 'veg']);
});

test('turns unselected nights into off nights without touching pinned ones', () => {
  const template = [day(0, 'tag'), day(1, 'off'), day(2, 'free'), day(3, 'off')];
  assert.deepEqual(templateChanges(template, [0, 1, 4, 5, 6], 'dinner'), [
    { path: '/template/1?mealType=dinner', body: { kind: 'free' } },
    { path: '/template/2?mealType=dinner', body: { kind: 'off', offReason: 'Not cooking' } },
  ]);
  assert.deepEqual(templateChanges([], [0, 1, 2, 3, 4, 5, 6], 'dinner'), []);
});

test('does not add a person twice and removes only on a retake', () => {
  const current = [
    { id: 1, name: 'A', restrictions: [], usuallyEats: true },
    { id: 2, name: 'B', restrictions: [], usuallyEats: true },
  ];
  const answers = { ...defaultAnswers(), people: [person('A'), person('C')] };
  const first = memberChanges(current, answers, false);
  assert.deepEqual(first.create.map((member) => member.name), ['C']);
  assert.deepEqual(first.update.map((member) => member.id), [1]);
  assert.deepEqual(first.remove, []);
  assert.deepEqual(memberChanges(current, answers, true).remove, [2]);
  assert.deepEqual(memberChanges(current, { ...answers, people: [person('Bee', true, 2)] }, true).remove, [1]);
  assert.deepEqual(memberChanges(current, { ...answers, people: [person('')] }, true).remove, []);
});

test('prefills a retake from what the household has', () => {
  const household: Household = {
    id: 1,
    name: 'Home',
    defaultServings: 4,
    cuisines: ['asian'],
    tasteText: null,
    mealTypes: ['dinner'],
    mealComponents: ['protein', 'veg'],
    preferences: { avoidProteins: ['pork'], maxWeeknightEffort: 4 },
  };
  const answers = answersFrom(household, [], [day(5, 'off')]);
  assert.deepEqual(answers.never, ['pork']);
  assert.deepEqual(answers.nights, [0, 1, 2, 3, 4, 6]);
  assert.equal(answers.effort, 5);
  assert.equal(answers.variety, 'mix');
});

test('reports recipes found against the target', () => {
  const step = { mains: 6, sides: 1, targetMains: 10, targetSides: 6, added: 1, done: false, reason: 'complete' as const };
  assert.equal(starterProgress(step), 'Writing and choosing recipes for your family… 7 of 16');
});

test('offers the current repeat setting when it is not one of the three', () => {
  assert.deepEqual(repeatOptions(4).map((option) => option.value), [2, 4, 8]);
  assert.deepEqual(repeatOptions(6).map((option) => option.value), [2, 4, 8, 6]);
});
