import type { Course } from './types.ts';

const MAIN = /\b(mains?|dinners?|suppers?|entr(e|é)es?)\b/;
const SIDE = '(side( dish(es)?)?|sides)';
const OTHER =
  '(desserts?|drinks?|beverages?|cocktails?|sauces?|condiments?|dressings?|dips?|appeti[sz]ers?|starters?|snacks?|breads?|baked goods?)';
const patterns = [
  ['side', SIDE],
  ['other', OTHER],
] as const;

export function classifyCourse(categories: string[], keywords: string[]): Course | 'other' | null {
  if (categories.some((label) => MAIN.test(label))) return 'main';
  for (const [course, words] of patterns) {
    const category = new RegExp(`\\b${words}\\b`);
    if (categories.some((label) => category.test(label))) return course;
  }
  if (keywords.some((label) => MAIN.test(label))) return null;
  for (const [course, words] of patterns) {
    const keyword = new RegExp(`^${words}( recipes?)?$`);
    if (keywords.some((label) => keyword.test(label))) return course;
  }
  return null;
}
