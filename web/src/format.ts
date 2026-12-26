export const CUISINES = ['mexican', 'italian', 'american', 'asian', 'mediterranean', 'indian', 'bbq', 'seafood', 'comfort'];
export const METHODS = ['crockpot', 'grill', 'oven', 'stovetop', 'sheet_pan', 'instant_pot', 'no_cook'];
export const RESTRICTIONS = [
  'gluten',
  'dairy',
  'egg',
  'peanut',
  'tree_nut',
  'soy',
  'fish',
  'shellfish',
  'sesame',
  'vegetarian',
  'vegan',
];
export const AISLES = [
  'produce',
  'meat_seafood',
  'dairy',
  'bakery',
  'frozen',
  'canned_jarred',
  'pantry_dry',
  'spices',
  'beverages',
  'other',
];
export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner'] as const;
export const PROVIDES = ['protein', 'carb', 'veg'] as const;
export const OFF_REASONS = ['Eating out', 'Date night', 'Party', 'Leftovers'];

const COMPONENT_NAMES = { protein: 'a protein', carb: 'a carb', veg: 'a vegetable' };

export function needs(missing: (keyof typeof COMPONENT_NAMES)[]): string {
  const names = missing.map((component) => COMPONENT_NAMES[component]);
  return `Needs ${[names.slice(0, -1).join(', '), ...names.slice(-1)].filter(Boolean).join(' and ')}`;
}

export function label(value: string): string {
  if (value === 'bbq') return 'BBQ';
  const text = value.replaceAll('_', ' ').replace('meat seafood', 'meat & seafood');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const toDate = (date: string) => new Date(`${date}T00:00:00Z`);

export function addDays(date: string, days: number): string {
  const next = toDate(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

export function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export const mondayOf = (date: string) => addDays(date, -((toDate(date).getUTCDay() + 6) % 7));

export const plannedWeeks = () => [0, 7, 14].map((days) => addDays(mondayOf(today()), days));
export const isAutoPlanned = (monday: string) => plannedWeeks().includes(monday);

const format = (date: string, options: Intl.DateTimeFormatOptions) =>
  toDate(date).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });

export const weekday = (date: string) => format(date, { weekday: 'long' });
export const shortDate = (date: string) => format(date, { month: 'short', day: 'numeric' });
export const weekdayName = (index: number) => weekday(addDays('2024-01-01', index));

export function amount(quantity: number | null, unit: string | null): string {
  return quantity === null ? '' : `${quantity}${unit ? ` ${unit}` : ''}`;
}
