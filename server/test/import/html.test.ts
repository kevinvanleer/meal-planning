import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractJsonLd, htmlToText } from '../../src/import/html.ts';
import { fixture } from './fakes.ts';

test('plain Recipe', () => {
  const found = extractJsonLd(fixture('plain'))!;
  assert.equal(found.raw.name, 'Sheet Pan Chicken Fajitas');
  assert.equal(found.raw.servings, 4);
  assert.equal(found.raw.ingredientLines.length, 4);
  assert.equal(found.raw.instructions, 'Heat oven to 425F.\nToss everything and roast 20 minutes.');
  assert.equal(found.description, 'Easy weeknight fajitas.');
});

test('@graph with HowToStep', () => {
  const { raw } = extractJsonLd(fixture('graph'))!;
  assert.equal(raw.name, 'Crack Chicken');
  assert.equal(raw.servings, 6);
  assert.equal(raw.instructions, 'Place chicken in slow cooker.\nCook on low 7 hours.');
});

test('array @type, numeric yield, string instructions, invalid block skipped', () => {
  const { raw } = extractJsonLd(fixture('array-type'))!;
  assert.equal(raw.name, 'Beef Tacos');
  assert.equal(raw.servings, 8);
  assert.equal(raw.instructions, 'Brown the beef.\nWarm the tortillas.');
});

test('nested HowToSection', () => {
  const { raw } = extractJsonLd(fixture('sections'))!;
  assert.equal(raw.servings, null);
  assert.equal(raw.instructions, 'Mix chicken and cheese.\nRoll the tortillas.\nBake 20 minutes.');
});

test('entity-encoded strings', () => {
  const { raw } = extractJsonLd(fixture('entities'))!;
  assert.equal(raw.name, "Mac & Cheese – Mom's");
  assert.deepEqual(raw.ingredientLines, ['½ cup milk', '8 oz gluten-free pasta', 'salt & pepper']);
  assert.equal(raw.instructions, 'Boil pasta – drain.');
});

test('page with no recipe', () => {
  assert.equal(extractJsonLd(fixture('no-recipe')), null);
  const text = htmlToText(fixture('no-recipe'));
  assert.match(text, /Grandma's Soup/);
  assert.match(text, /2 cups broth/);
  assert.doesNotMatch(text, /secret|color|Article/);
});

const hostile: [string, string][] = ['<', '<!--', '<script ', '<script type="application/ld+json">', '<style>', '<svg/>', '<p '].map(
  (unit) => [unit, unit.repeat(Math.ceil((1024 * 1024) / unit.length))],
);

for (const [unit, input] of hostile) {
  test(`1 MB of repeated ${unit} is processed quickly`, () => {
    for (const run of [extractJsonLd, htmlToText]) {
      const started = performance.now();
      run(input);
      assert.ok(performance.now() - started < 500, run.name);
    }
  });
}

test('unterminated and self-closing blocks', () => {
  assert.equal(htmlToText('a<!-- b'), 'a');
  assert.equal(htmlToText('a<script>b'), 'a');
  assert.equal(htmlToText('a<svg/>b<SCRIPT>c</SCRIPT >d'), 'a b d');
});
