const VULGAR: Record<string, string> = {
  '½': '1/2',
  '¼': '1/4',
  '¾': '3/4',
  '⅓': '1/3',
  '⅔': '2/3',
  '⅛': '1/8',
};

const UNITS: Record<string, string[]> = {
  tsp: ['tsp', 'tsps', 'teaspoon', 'teaspoons'],
  tbsp: ['tbsp', 'tbsps', 'tbs', 'tbl', 'tablespoon', 'tablespoons'],
  cup: ['cup', 'cups', 'c'],
  oz: ['oz', 'ounce', 'ounces'],
  floz: ['fl oz', 'floz', 'fluid ounce', 'fluid ounces'],
  lb: ['lb', 'lbs', 'pound', 'pounds'],
  g: ['g', 'gram', 'grams'],
  kg: ['kg', 'kgs', 'kilogram', 'kilograms'],
  ml: ['ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
  l: ['l', 'liter', 'liters', 'litre', 'litres'],
  can: ['can', 'cans'],
  clove: ['clove', 'cloves', 'garlic clove', 'garlic cloves'],
  slice: ['slice', 'slices'],
  packet: ['packet', 'packets', 'package', 'packages', 'pkg', 'pkgs', 'envelope', 'envelopes'],
  pinch: ['pinch', 'pinches'],
  each: ['each'],
};

const aliases = new Map(Object.entries(UNITS).flatMap(([unit, names]) => names.map((name) => [name, unit])));
const unitPattern = [...aliases.keys()].sort((a, b) => b.length - a.length).join('|');
const unitRegex = new RegExp(`^(${unitPattern}|t)(?![a-z])\\.?`, 'i');

const NUMBER = String.raw`(?:\d+(?:\s+|\s*-\s*|\s+and\s+)\d+\/\d+|\d+\/\d+|\d*\.\d+|\d+)`;
const quantityRegex = new RegExp(String.raw`^(${NUMBER})(?:\s*(?:-|–|—|to\b|or\b)\s*${NUMBER})?`, 'i');

function toNumber(text: string): number {
  const total = text
    .split(/\s*-\s*|\s+and\s+|\s+/)
    .map((part) => {
      const [top, bottom] = part.split('/');
      return bottom ? Number(top) / Number(bottom) : Number(top);
    })
    .reduce((sum, part) => sum + part, 0);
  return Math.round(total * 1000) / 1000;
}

function matchUnit(text: string): string | null {
  const found = unitRegex.exec(text)?.[1];
  if (!found) return null;
  if (found === 'T') return 'tbsp';
  if (found === 't') return 'tsp';
  return aliases.get(found.toLowerCase()) ?? null;
}

export function parseIngredient(line: string): { quantity: number | null; unit: string | null; optional: boolean } {
  const optional = /\boptional\b|\bfor serving\b|\bto serve\b|\bto taste\b|\bgarnish|\btoppings\b|\bfor topping\b|^\s*topping:/i.test(
    line,
  );
  let text = line
    .replace(/[½¼¾⅓⅔⅛]/g, (fraction) => ` ${VULGAR[fraction]}`)
    .replace(/⁄/g, '/')
    .replace(/\bfl\.\s*oz\b/gi, 'fl oz')
    .replace(/^[\s•*▢□–-]+/, '')
    .replace(/^(?:about|approximately|approx\.?)\s+/i, '');

  let quantity: number | null = null;
  const numeric = quantityRegex.exec(text);
  if (numeric) {
    quantity = toNumber(numeric[1]!);
    text = text.slice(numeric[0].length);
  } else {
    const article = /^(?:a|an)\s+/i.exec(text);
    if (article && matchUnit(text.slice(article[0].length))) {
      quantity = 1;
      text = text.slice(article[0].length);
    }
  }

  text = text
    .trimStart()
    .replace(/^\([^)]*\)\s*/, '')
    .replace(/^\d+(?:\.\d+)?[\s-]*(?:(?:fl|fluid)\.?[\s-]*)?(?:oz|ounces?)\.?\s+(?=(?:can|jar|package|packet|pkg)s?\b)/i, '')
    .replace(/^(?:(?:small|medium|large|heaping|heaped|scant|rounded)\s+)+/i, '');

  const unit = matchUnit(text) ?? (quantity === null ? null : 'each');
  if (unit === 'floz') {
    return { quantity: quantity === null ? null : Math.round((quantity / 8) * 1000) / 1000, unit: 'cup', optional };
  }
  return { quantity, unit, optional };
}
