import type { RawRecipe } from './types.ts';

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  deg: '°',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  frac13: '⅓',
  frac23: '⅔',
  frac18: '⅛',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  eacute: 'é',
  egrave: 'è',
  ntilde: 'ñ',
  times: '×',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (match, entity: string) => {
    if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] ?? match;
    const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?(p|div|li|ul|ol|br|h[1-6]|tr|section|article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(stripped)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[\s]*/g, '\n')
    .trim()
    .slice(0, 30_000);
}

type Node = Record<string, unknown>;

function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  return decodeEntities(value)
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findRecipeNode(value: unknown): Node | null {
  if (typeof value !== 'object' || value === null) return null;
  if (!Array.isArray(value) && [(value as Node)['@type']].flat().includes('Recipe')) return value as Node;
  for (const child of Object.values(value)) {
    const found = findRecipeNode(child);
    if (found) return found;
  }
  return null;
}

function steps(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(/\n|<\/(?:p|li)>|<br\s*\/?>/i)
      .map(clean)
      .filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap(steps);
  if (typeof value !== 'object' || value === null) return [];
  const node = value as Node;
  if (node.itemListElement) return steps(node.itemListElement);
  return steps(node.text ?? node.name ?? node.item);
}

function parseServings(value: unknown): number | null {
  for (const entry of [value].flat()) {
    const found = /\d+/.exec(String(entry ?? ''));
    if (found && Number(found[0]) > 0) return Number(found[0]);
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/[\u0000-\u001f]+/g, ' '));
  } catch {
    return null;
  }
}

export function extractJsonLd(html: string): { raw: Omit<RawRecipe, 'sourceUrl'>; description: string } | null {
  const scripts = html.matchAll(
    /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi,
  );
  for (const [, body] of scripts) {
    const node = findRecipeNode(parseJson(body!));
    if (!node) continue;
    const name = clean(node.name);
    const ingredientLines = [node.recipeIngredient ?? node.ingredients].flat().map(clean).filter(Boolean);
    if (!name || ingredientLines.length === 0) continue;
    return {
      raw: {
        name,
        servings: parseServings(node.recipeYield),
        instructions: steps(node.recipeInstructions).join('\n'),
        prepSteps: [],
        tips: [],
        ingredientLines,
      },
      description: clean(node.description),
    };
  }
  return null;
}
