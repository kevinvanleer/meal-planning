export type Portion = { description: string; gramWeight: number };

export type Measured = {
  quantity: number | null;
  unit: string | null;
  original: string;
  aisle: string;
  fatG: number | null;
  gramsPerEach: number | null;
  portions: Portion[];
};

const GRAMS: Record<string, number> = { g: 1, kg: 1000, oz: 28.34952, lb: 453.59237 };
const MILLILITERS: Record<string, number> = {
  ml: 1,
  l: 1000,
  tsp: 4.92892,
  tbsp: 14.78676,
  cup: 236.588,
  pinch: 0.30806,
};
const FLUID_OUNCE_ML = 29.57353;

const PORTION_VOLUMES: [RegExp, number][] = [
  [/^cups?\b/, MILLILITERS.cup!],
  [/^(?:tbsp|tablespoons?)\b/, MILLILITERS.tbsp!],
  [/^(?:tsp|teaspoons?)\b/, MILLILITERS.tsp!],
  [/^fl\.? oz\b/, FLUID_OUNCE_ML],
  [/^(?:ml|milliliters?)\b/, 1],
  [/^(?:liters?|l)\b/, 1000],
];

const AISLE_DENSITY: Record<string, number> = { spices: 0.5, produce: 0.6, pantry_dry: 0.7 };
const OIL_DENSITY = 0.92;

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function density({ portions, fatG, aisle }: Measured): number {
  const measured = portions.flatMap(({ description, gramWeight }) => {
    const volume = PORTION_VOLUMES.find(([pattern]) => pattern.test(description));
    return volume ? [gramWeight / volume[1]] : [];
  });
  if (measured.length > 0) return median(measured);
  if (fatG !== null && fatG >= 90) return OIL_DENSITY;
  return AISLE_DENSITY[aisle] ?? 1;
}

function portionWeight(portions: Portion[], word: string): number | null {
  const pattern = new RegExp(`^(?:(?:small|medium|large) )?${word}\\b`);
  const weights = portions.filter(({ description }) => pattern.test(description)).map((p) => p.gramWeight);
  return weights.length > 0 ? median(weights) : null;
}

function containerSize(measured: Measured): number | null {
  const found = /(\d+(?:\.\d+)?)[\s-]*(fl\.?\s*oz|fluid ounces?|oz\b|ounces?\b|g\b|grams?\b)/i.exec(
    measured.original,
  );
  if (!found) return null;
  const size = Number(found[1]);
  const unit = found[2]!.toLowerCase();
  if (unit.startsWith('fl')) return size * FLUID_OUNCE_ML * density(measured);
  return unit.startsWith('g') ? size : size * GRAMS.oz!;
}

function gramsForOne(measured: Measured): number | null {
  const { unit, portions, gramsPerEach } = measured;
  if (unit === null) return null;
  if (Object.hasOwn(GRAMS, unit)) return GRAMS[unit]!;
  if (Object.hasOwn(MILLILITERS, unit)) return MILLILITERS[unit]! * density(measured);
  if (unit === 'each') return gramsPerEach;
  if (unit === 'clove') return portionWeight(portions, 'clove') ?? gramsPerEach;
  if (unit === 'slice') return portionWeight(portions, 'slice');
  if (unit === 'can' || unit === 'packet') {
    return containerSize(measured) ?? portionWeight(portions, unit === 'can' ? 'can' : '(?:packet|package)');
  }
  return null;
}

export function toGrams(measured: Measured): number | null {
  if (measured.quantity === null) return null;
  const one = gramsForOne(measured);
  return one === null ? null : measured.quantity * one;
}
