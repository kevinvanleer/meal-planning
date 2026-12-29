import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repeatOptions, repeatWeeksOf } from '../src/repeats.ts';

test('offers the current repeat setting when it is not one of the three', () => {
  assert.deepEqual(repeatOptions(4).map((option) => option.value), [2, 4, 8]);
  assert.deepEqual(repeatOptions(6).map((option) => option.value), [2, 4, 8, 6]);
});

test('repeats after four weeks unless the household chose otherwise', () => {
  assert.equal(repeatWeeksOf(undefined), 4);
  assert.equal(repeatWeeksOf({ repeatWeeks: 8 }), 8);
});
