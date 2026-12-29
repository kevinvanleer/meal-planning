import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRoute } from '../src/routes.ts';

const parse = (hash: string) => parseRoute(hash, ['lunch', 'dinner']);
const plan = { tab: 'plan' };
const settings = { tab: 'settings', page: 'main' };

test('opens a slot only for a real date', () => {
  assert.deepEqual(parse('#plan/2028-02-29/dinner/side/veg'), {
    tab: 'plan',
    slot: { date: '2028-02-29', mealType: 'dinner', action: 'side', prefer: 'veg' },
  });
  for (const hash of [
    '#plan/2026-13-01/dinner/off',
    '#plan/2026-02-31/dinner/off',
    '#plan/junk/dinner/off',
    '#plan/0000-01-01/dinner/off',
    '#plan/2026-03-01/brunch/off',
    '#plan/2026-03-01/dinner/nope',
    '',
    '#nonsense',
  ]) {
    assert.deepEqual(parse(hash), plan, hash);
  }
});

test('opens a template picker only for a weekday and a planned meal', () => {
  assert.deepEqual(parse('#settings/template/6/lunch'), { tab: 'settings', page: 'template', weekday: 6, mealType: 'lunch' });
  for (const hash of [
    '#settings/template/abc/dinner/',
    '#settings/template/9/dinner',
    '#settings/template/-1/dinner',
    '#settings/template/1/breakfast',
    '#settings/reset/x',
  ]) {
    assert.deepEqual(parse(hash), settings, hash);
  }
});

test('reads recipe routes and ignores ids that are not positive whole numbers', () => {
  assert.deepEqual(parse('#recipes/5/change/9'), { tab: 'recipes', page: 'draft', draftId: 9, replaceId: 5 });
  assert.deepEqual(parse('#recipes/draft/9'), { tab: 'recipes', page: 'draft', draftId: 9 });
  assert.deepEqual(parse('#recipes/5/change/x'), { tab: 'recipes', page: 'change', id: 5 });
  for (const hash of ['#recipes/1.5', '#recipes/-2', '#recipes/draft/0', '#recipes/abc/edit']) {
    assert.deepEqual(parse(hash), { tab: 'recipes', page: 'list' }, hash);
  }
});
