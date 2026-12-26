import { api } from './api.ts';
import type { MealType, TemplateDay } from './types.ts';

export async function loadTemplate(mealTypes: MealType[]): Promise<TemplateDay[]> {
  const templates = await Promise.all(
    mealTypes.map((mealType) => api<{ days: TemplateDay[] }>(`/template?mealType=${mealType}`)),
  );
  return templates.flatMap(({ days }) => days);
}
