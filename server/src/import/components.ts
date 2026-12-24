import { PROVIDES } from './types.ts';
import type { HouseholdProfile, Provides } from './types.ts';

const AVOID: Record<Provides, string> = {
  protein: 'not built around meat, fish or another protein',
  carb: 'low in carbohydrates, with no rice, pasta, potatoes or bread',
  veg: 'not built around vegetables',
};

export function includes(profile: HouseholdProfile, part: Provides): boolean {
  return profile.mealComponents?.includes(part) ?? true;
}

export function leftOut(profile: HouseholdProfile): string {
  return PROVIDES.filter((part) => !includes(profile, part))
    .map((part) => AVOID[part])
    .join('; ');
}
