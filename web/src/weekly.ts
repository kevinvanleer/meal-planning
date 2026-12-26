import type { MealType, TemplateDay } from './types.ts';

export type Frequency = 'auto' | 'weekly' | number;

export const pegsFor = (template: TemplateDay[], recipeId: number) =>
  template.filter((day) => day.kind === 'recipe' && day.recipeId === recipeId);

export function pegMealType(recipeTypes: MealType[], householdTypes: MealType[]): MealType {
  const shared = householdTypes.filter((mealType) => recipeTypes.includes(mealType));
  const usable = shared.length ? shared : householdTypes;
  return usable.includes('dinner') ? 'dinner' : usable[0]!;
}

export function frequencyTag(weekly: boolean, pegs: TemplateDay[], weekdayName: (weekday: number) => string): string | null {
  if (pegs.length) return `Every ${[...new Set(pegs.map((day) => weekdayName(day.weekday)))].join(' and ')}`;
  return weekly ? 'Weekly' : null;
}

export function frequencyChanges(choice: Frequency, pegs: TemplateDay[], mealType: MealType, recipeId: number) {
  const path = (weekday: number, type: MealType) => `/template/${weekday}?mealType=${type}`;
  const pin =
    typeof choice === 'number' ? [{ path: path(choice, mealType), body: { kind: 'recipe', recipeId } }] : [];
  const clear = pegs
    .filter((day) => day.weekday !== choice || day.mealType !== mealType)
    .map((day) => ({ path: path(day.weekday, day.mealType), body: { kind: 'free' } }));
  return { templates: [...pin, ...clear], weekly: choice === 'weekly' };
}
