import { api } from './api.ts';
import { label, weekdayName } from './format.ts';
import { loadTemplate } from './template.ts';
import { attempt } from './toast.ts';
import type { MealType, Recipe, TemplateDay } from './types.ts';
import { Pending, useBusy, useLoad } from './ui.tsx';
import { frequencyChanges, frequencyTag, pegMealType, pegsFor } from './weekly.ts';
import type { Frequency } from './weekly.ts';

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

export function HowOften({ recipe, mealTypes, onChange }: { recipe: Recipe; mealTypes: MealType[]; onChange: () => Promise<unknown> }) {
  const { data, error, reload } = useLoad(
    async () => {
      const [template, { recipes }] = await Promise.all([loadTemplate(mealTypes), api<{ recipes: Recipe[] }>('/recipes')]);
      return { template, recipes };
    },
    `often:${recipe.id}:${mealTypes.join()}`,
  );
  const [busy, run] = useBusy();
  if (!data) return <Pending error={error} retry={reload} />;

  const mealType = pegMealType(recipe.mealTypes, mealTypes);
  const pegs = pegsFor(data.template, recipe.id);
  const value = pegs.length > 1 ? 'many' : pegs[0] ? String(pegs[0].weekday) : recipe.weekly ? 'weekly' : 'auto';

  const occupant = (day: TemplateDay | undefined) => {
    if (!day || day.kind === 'free' || day.recipeId === recipe.id) return null;
    if (day.kind === 'off') return `is a night off (${day.offReason ?? 'Not cooking'})`;
    if (day.kind === 'tag') return `is set to ${label(day.tagValue ?? '')}`;
    return `already has ${data.recipes.find((other) => other.id === day.recipeId)?.name ?? 'another recipe'}`;
  };

  const choose = (choice: Frequency) => {
    if (typeof choice === 'number') {
      const taken = occupant(data.template.find((day) => day.weekday === choice && day.mealType === mealType));
      if (taken && !window.confirm(`${weekdayName(choice)} ${taken}. Replace it with ${recipe.name}?`)) return;
    }
    const { templates, weekly } = frequencyChanges(choice, pegs, mealType, recipe.id);
    void run(async () => {
      await attempt(async () => {
        for (const { path, body } of templates) await api(path, 'PUT', body);
        await api(`/recipes/${recipe.id}`, 'PATCH', { weekly });
      });
      await reload();
      await onChange();
    });
  };

  return (
    <label>
      How often
      <select
        value={value}
        disabled={busy}
        onChange={(event) => {
          const next = event.target.value;
          choose(next === 'auto' || next === 'weekly' ? next : Number(next));
        }}
      >
        <option value="auto">Let Cumin decide</option>
        <option value="weekly">Every week</option>
        {value === 'many' && (
          <option value="many" disabled>
            {frequencyTag(recipe.weekly, pegs, weekdayName)}
          </option>
        )}
        <optgroup label="Every week on…">
          {WEEKDAYS.map((weekday) => (
            <option key={weekday} value={weekday}>
              Every {weekdayName(weekday)}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  );
}
