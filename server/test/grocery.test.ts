import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildGroceryLines, diffAgainstShopped } from '../src/grocery.ts';
import type { GroceryItem, GroceryLine, PlannedLine } from '../src/grocery.ts';

function planned(overrides: Partial<PlannedLine>): PlannedLine {
  return {
    date: '2027-01-04',
    scale: 1,
    ingredientId: 1,
    name: 'butter',
    aisle: 'dairy',
    quantity: 1,
    unit: 'tbsp',
    original: '1 tbsp butter',
    ...overrides,
  };
}

function line(overrides: Partial<GroceryLine>): GroceryLine {
  return { ingredientId: 1, label: 'beef', quantity: 1, unit: 'lb', aisle: 'meat_seafood', mealDates: [], ...overrides };
}

function bought(overrides: Partial<GroceryItem>): GroceryItem {
  return {
    ...line({}),
    id: 1,
    manual: false,
    checked: false,
    checkedById: null,
    checkedBy: null,
    checkedAt: null,
    ...overrides,
  };
}

describe('buildGroceryLines', () => {
  it('scales, converts to the largest unit and collects meal dates', () => {
    const lines = buildGroceryLines([
      planned({ quantity: 8, scale: 0.5, date: '2027-01-06' }),
      planned({ quantity: 1, unit: 'cup' }),
    ]);
    assert.deepEqual(lines, [
      {
        ingredientId: 1,
        label: 'butter',
        quantity: 1.25,
        unit: 'cup',
        aisle: 'dairy',
        mealDates: ['2027-01-04', '2027-01-06'],
      },
    ]);
  });

  it('merges ounces into pounds', () => {
    const [merged] = buildGroceryLines([planned({ quantity: 8, unit: 'oz' }), planned({ quantity: 1, unit: 'lb' })]);
    assert.equal(merged!.quantity, 1.5);
    assert.equal(merged!.unit, 'lb');
  });

  it('keeps incompatible units and unquantified lines apart', () => {
    const lines = buildGroceryLines([
      planned({ unit: 'cup' }),
      planned({ unit: 'lb' }),
      planned({ unit: 'clove' }),
      planned({ unit: 'clove' }),
      planned({ quantity: null, unit: null }),
    ]);
    assert.deepEqual(
      lines.map(({ quantity, unit }) => [quantity, unit]),
      [[1, 'cup'], [1, 'lb'], [2, 'clove'], [null, null]],
    );
  });
});

describe('diffAgainstShopped', () => {
  it('reports new items, shortfalls across units, and items no longer needed', () => {
    const shopped = [
      bought({ id: 1 }),
      bought({ id: 2, ingredientId: 2, label: 'spinach' }),
      bought({ id: 3, ingredientId: null, label: 'paper towels', manual: true }),
    ];
    const { toAdd, toRemove } = diffAgainstShopped(shopped, [
      line({ quantity: 24, unit: 'oz' }),
      line({ ingredientId: 3, label: 'rice' }),
    ]);
    assert.deepEqual(
      toAdd.map(({ label, quantity, unit }) => [label, quantity, unit]),
      [['beef', 8, 'oz'], ['rice', 1, 'lb']],
    );
    assert.deepEqual(toRemove.map((item) => item.id), [2]);
  });

  it('is empty when the purchase covers the plan', () => {
    assert.deepEqual(diffAgainstShopped([bought({ quantity: 2 })], [line({})]), { toAdd: [], toRemove: [] });
  });
});
