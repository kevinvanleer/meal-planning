import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIngredient } from '../../src/import/ingredient.ts';

const table: [string, number | null, string | null, boolean?][] = [
  ['2 lb boneless skinless chicken thighs', 2, 'lb'],
  ['2 lbs. chicken breast', 2, 'lb'],
  ['1/2 cup honey', 0.5, 'cup'],
  ['1 1/2 tsp lemon zest', 1.5, 'tsp'],
  ['1-1/2 cups shredded cheese', 1.5, 'cup'],
  ['1½ cups shredded cheddar cheese', 1.5, 'cup'],
  ['½ cup sliced green onions', 0.5, 'cup'],
  ['¼ teaspoon pepper', 0.25, 'tsp'],
  ['¾ cup broth', 0.75, 'cup'],
  ['⅓ cup oil', 0.333, 'cup'],
  ['⅔ cup rice', 0.667, 'cup'],
  ['⅛ tsp cayenne', 0.125, 'tsp'],
  ['2.5 pounds pork tenderloin', 2.5, 'lb'],
  ['10–12 lb bone-in smoked ham', 10, 'lb'],
  ['2 to 3 cloves garlic, minced', 2, 'clove'],
  ['3 garlic cloves', 3, 'clove'],
  ['3 Tbsp soy sauce', 3, 'tbsp'],
  ['1 T butter', 1, 'tbsp'],
  ['1 t salt', 1, 'tsp'],
  ['16 ounces cream cheese', 16, 'oz'],
  ['8 fl oz heavy cream', 1, 'cup'],
  ['16 fl oz broth', 2, 'cup'],
  ['2 fl. oz. bourbon', 0.25, 'cup'],
  ['12 fluid ounces evaporated milk', 1.5, 'cup'],
  ['1 fluid ounce lime juice', 0.125, 'cup'],
  ['1 can (15 fl oz) coconut milk', 1, 'can'],
  ['1 15-fl-oz can broth', 1, 'can'],
  ['1 15 fl. oz. can broth', 1, 'can'],
  ['200g flour', 200, 'g'],
  ['1 kg potatoes', 1, 'kg'],
  ['250 ml milk', 250, 'ml'],
  ['1 l water', 1, 'l'],
  ['1 can (15 oz) black beans, drained', 1, 'can'],
  ['1 (14.5 oz) can diced tomatoes', 1, 'can'],
  ['1 15-ounce can corn', 1, 'can'],
  ['1 oz packet ranch seasoning mix', 1, 'oz'],
  ['2 packets taco seasoning', 2, 'packet'],
  ['8 slices bacon (cooked and sliced)', 8, 'slice'],
  ['a pinch of salt', 1, 'pinch'],
  ['2 large eggs', 2, 'each'],
  ['1 green bell pepper', 1, 'each'],
  ['salt & pepper', null, null],
  ['salt and pepper to taste', null, null, true],
  ['cooked rice, for serving', null, null, true],
  ['1/4 cup cilantro (optional)', 0.25, 'cup', true],
  ['Toppings: shredded cheese, avocado, cilantro', null, null, true],
  ['fresh parsley for garnish', null, null, true],
  ['8 oz whipped topping', 8, 'oz'],
];

for (const [line, quantity, unit, optional = false] of table) {
  test(line, () => {
    assert.deepEqual(parseIngredient(line), { quantity, unit, optional });
  });
}
