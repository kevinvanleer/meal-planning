import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caloriesLabel, dailyAverage, dayTotal, isPartialEstimate, servingFacts, totalFacts } from '../src/nutrition.ts';
import type { Nutrition } from '../src/types.ts';

const nutrition = (kcal: number, coverage = 1): Nutrition => ({
  perServing: { kcal, proteinG: 30.4, fatG: 20.5, carbsG: 45.2, fiberG: 6, sodiumMg: 1180 },
  coverage,
});
const meal = (value: Nutrition | null, status: 'planned' | 'made' | 'deferred' = 'planned') => ({
  status,
  recipe: { nutrition: value },
  sides: [] as { nutrition: Nutrition | null }[],
});

test('shows calories only for a usable estimate', () => {
  assert.equal(caloriesLabel({ nutrition: nutrition(1519.6) }), '1,520 cal');
  assert.equal(caloriesLabel({ nutrition: nutrition(520, 0.5) }), '520 cal');
  assert.equal(caloriesLabel({ nutrition: nutrition(520, 0.49) }), null);
  assert.equal(caloriesLabel({ nutrition: null }), null);
});

test('calls an estimate partial below nine tenths coverage', () => {
  assert.equal(isPartialEstimate({ nutrition: nutrition(520, 0.89) }), true);
  assert.equal(isPartialEstimate({ nutrition: nutrition(520, 0.9) }), false);
});

test('lists the facts for one serving', () => {
  assert.equal(
    servingFacts(nutrition(520).perServing),
    '520 cal · 30g protein · 45g carbs · 21g fat · 6g fiber · 1,180mg sodium',
  );
});

test('totals a day per person, skipping off nights and skipped meals', () => {
  const total = dayTotal([
    meal(nutrition(300)),
    meal(nutrition(500), 'made'),
    meal(nutrition(900), 'deferred'),
    { status: 'planned', recipe: null, sides: [] },
  ]);
  assert.deepEqual(total, { kcal: 800, proteinG: 60.8, carbsG: 90.4, fatG: 41, partial: false });
  assert.equal(totalFacts(total!), '800 cal · 61g protein · 90g carbs · 41g fat');
});

test('marks a day partial when a planned meal has no usable estimate, and gives none when no meal has', () => {
  const total = dayTotal([meal(nutrition(300)), meal(nutrition(500, 0.3)), meal(null)]);
  assert.equal(total!.kcal, 300);
  assert.equal(totalFacts(total!).startsWith('~300 cal'), true);
  assert.equal(dayTotal([meal(null), meal(nutrition(500, 0.3))]), null);
  assert.equal(dayTotal([]), null);
});

test('averages the days that have a total', () => {
  const offNight = { status: 'planned' as const, recipe: null, sides: [] };
  const average = dailyAverage([[meal(nutrition(300))], [], [offNight], [meal(nutrition(500))]]);
  assert.deepEqual([average!.kcal, average!.partial], [400, false]);
  assert.equal(dailyAverage([[meal(nutrition(300))], [meal(nutrition(500)), meal(null)]])!.partial, true);
  assert.equal(dailyAverage([[meal(nutrition(300))], [meal(null)]])!.partial, true);
  assert.equal(dailyAverage([[], [meal(null)]]), null);
});

test('counts sides like mains, including their coverage threshold', () => {
  const withSides = (...sides: (Nutrition | null)[]) => ({
    ...meal(nutrition(300)),
    sides: sides.map((value) => ({ nutrition: value })),
  });
  const full = dayTotal([withSides(nutrition(100), nutrition(50))]);
  assert.deepEqual([full!.kcal, full!.partial], [450, false]);
  const unsure = dayTotal([withSides(nutrition(100, 0.3), null)]);
  assert.deepEqual([unsure!.kcal, unsure!.partial], [300, true]);
  assert.equal(dayTotal([{ ...withSides(nutrition(100)), status: 'deferred' as const }]), null);
});
