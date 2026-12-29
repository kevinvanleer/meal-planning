import { MEAL_TYPES, PROVIDES } from './format.ts';
import type { MealType, Provides } from './types.ts';

export type Route =
  | { tab: 'plan'; slot?: { date: string; mealType: MealType; action: 'side' | 'choose' | 'off'; prefer?: Provides } }
  | { tab: 'grocery' }
  | { tab: 'recipes'; page: 'list' | 'add' | 'suggestions' }
  | { tab: 'recipes'; page: 'view' | 'edit' | 'change'; id: number }
  | { tab: 'recipes'; page: 'draft'; draftId: number; replaceId?: number }
  | { tab: 'settings'; page: 'main' }
  | { tab: 'settings'; page: 'reset'; householdId: number }
  | { tab: 'settings'; page: 'template'; weekday: number; mealType: MealType };

const positive = (value: string | undefined) => (value && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null);

function isDate(value: string): boolean {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function planRoute([date, meal, action, prefer]: string[]): Route {
  const mealType = MEAL_TYPES.find((value) => value === meal);
  if (date && isDate(date) && mealType && (action === 'side' || action === 'choose' || action === 'off')) {
    return { tab: 'plan', slot: { date, mealType, action, prefer: PROVIDES.find((value) => value === prefer) } };
  }
  return { tab: 'plan' };
}

function recipeRoute([second, third, fourth]: string[]): Route {
  if (second === 'add' || second === 'suggestions') return { tab: 'recipes', page: second };
  const draftId = positive(third);
  if (second === 'draft' && draftId) return { tab: 'recipes', page: 'draft', draftId };
  const id = positive(second);
  if (!id) return { tab: 'recipes', page: 'list' };
  if (third === 'edit') return { tab: 'recipes', page: 'edit', id };
  if (third !== 'change') return { tab: 'recipes', page: 'view', id };
  const changeDraft = positive(fourth);
  return changeDraft
    ? { tab: 'recipes', page: 'draft', draftId: changeDraft, replaceId: id }
    : { tab: 'recipes', page: 'change', id };
}

function settingsRoute([second, third, fourth]: string[], householdTypes: MealType[]): Route {
  const householdId = positive(third);
  if (second === 'reset' && householdId) return { tab: 'settings', page: 'reset', householdId };
  const mealType = householdTypes.find((value) => value === fourth);
  if (second === 'template' && third && /^[0-6]$/.test(third) && mealType) {
    return { tab: 'settings', page: 'template', weekday: Number(third), mealType };
  }
  return { tab: 'settings', page: 'main' };
}

export function parseRoute(hash: string, householdTypes: MealType[]): Route {
  const [tab, ...rest] = hash.replace(/^#/, '').split('/');
  if (tab === 'grocery') return { tab };
  if (tab === 'recipes') return recipeRoute(rest);
  if (tab === 'settings') return settingsRoute(rest, householdTypes);
  return planRoute(rest);
}
