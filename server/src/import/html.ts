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

type Block = { name: string; attributes: string; body: string | null; start: number; end: number };

function* opaqueBlocks(html: string): Generator<Block> {
  const opening = /<!--|<(script|style|noscript|svg|template)(?![\w-])/gi;
  for (let match = opening.exec(html); match; match = opening.exec(html)) {
    const name = match[1]?.toLowerCase() ?? '';
    const block: Block = { name, attributes: '', body: null, start: match.index, end: html.length };
    if (!name) {
      const close = html.indexOf('-->', opening.lastIndex);
      if (close !== -1) block.end = close + 3;
    } else {
      const tagEnd = html.indexOf('>', opening.lastIndex);
      if (tagEnd !== -1) {
        block.attributes = html.slice(opening.lastIndex, tagEnd);
        if (name !== 'script' && block.attributes.endsWith('/')) {
          block.end = tagEnd + 1;
        } else {
          const closing = new RegExp(`</${name}(?![\\w-])`, 'gi');
          closing.lastIndex = tagEnd + 1;
          const close = closing.exec(html);
          const closeEnd = close ? html.indexOf('>', closing.lastIndex) : -1;
          if (close && closeEnd !== -1) {
            block.body = html.slice(tagEnd + 1, close.index);
            block.end = closeEnd + 1;
          }
        }
      }
    }
    yield block;
    opening.lastIndex = block.end;
  }
}

export function htmlToText(html: string): string {
  const visible: string[] = [];
  let position = 0;
  for (const { start, end } of opaqueBlocks(html)) {
    visible.push(html.slice(position, start));
    position = end;
  }
  visible.push(html.slice(position));
  const stripped = visible
    .join(' ')
    .replace(/<\/?(p|div|li|ul|ol|br|h[1-6]|tr|section|article)\b[^<>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ');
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
    .replace(/<\/?[a-z][^<>]*>/gi, ' ')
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

type JsonLdRecipe = {
  raw: Omit<RawRecipe, 'sourceUrl'>;
  description: string;
  categories: string[];
  keywords: string[];
};

function labels(value: unknown): string[] {
  return [value]
    .flat()
    .flatMap((entry) => clean(entry).split(','))
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function extractJsonLd(html: string): JsonLdRecipe | null {
  for (const { name: tag, attributes, body } of opaqueBlocks(html)) {
    if (tag !== 'script' || body === null || !/\btype\s*=\s*["']?application\/ld\+json/i.test(attributes)) continue;
    const node = findRecipeNode(parseJson(body));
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
      categories: labels(node.recipeCategory),
      keywords: labels(node.keywords),
    };
  }
  return null;
}
