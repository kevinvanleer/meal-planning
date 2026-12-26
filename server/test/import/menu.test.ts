import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { importer } from '../../src/import/index.ts';
import { setModelCaller } from '../../src/import/model.ts';
import type { HouseholdProfile } from '../../src/import/types.ts';
import { fakeModel } from './fakes.ts';

afterEach(() => setModelCaller(null));

const profile: HouseholdProfile = {
  cuisines: ['mexican'],
  restrictions: ['gluten'],
  tasteText: null,
  excludeNames: ['Beef Tacos'],
  defaultServings: 3,
  preferences: { proteins: ['chicken'], dislikes: ['mushrooms'], maxWeeknightEffort: 2 },
};

test('one cheap call plans mains and sides within the household profile', async () => {
  const model = fakeModel({
    mains: ['beef tacos', 'Mushroom Risotto', 'Lemon Chicken', 'lemon chicken', 'Pork Chili', 'Turkey Bowls'],
    sides: ['Roasted Green Beans', 'Lemon Chicken', 'Cilantro Rice'],
  });
  setModelCaller(model.caller);
  assert.deepEqual(await importer.planDishes(profile, { mains: 2, sides: 2 }), [
    { name: 'Lemon Chicken', course: 'main' },
    { name: 'Pork Chili', course: 'main' },
    { name: 'Roasted Green Beans', course: 'side' },
    { name: 'Cilantro Rice', course: 'side' },
  ]);
  assert.equal(model.requests.length, 1);
  const { tier, prompt } = model.requests[0]!;
  assert.equal(tier, 'lite');
  for (const expected of [/2 main dishes/, /2 side dishes/, /gluten/, /"chicken"/, /"mushrooms"/, /at most 2/, /"mexican"/, /"Beef Tacos"/, /vegetable sides and starch sides/, /Servings per dish: 3/]) {
    assert.match(prompt, expected);
  }
});

test('sides follow the household meal composition', async () => {
  const model = fakeModel({ mains: [], sides: ['Slaw'] }, { mains: ['Steak'], sides: ['Slaw'] });
  setModelCaller(model.caller);
  await importer.planDishes({ ...profile, mealComponents: ['protein', 'veg'] }, { mains: 0, sides: 1 });
  assert.match(model.requests[0]!.prompt, /split evenly between vegetable sides\./);
  assert.match(model.requests[0]!.prompt, /low in carbohydrates/);
  const none = await importer.planDishes({ ...profile, mealComponents: ['protein'] }, { mains: 1, sides: 0 });
  assert.deepEqual(none, [{ name: 'Steak', course: 'main' }]);
  assert.doesNotMatch(model.requests[1]!.prompt, /Pick sides/);
});
