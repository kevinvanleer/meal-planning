import { useState } from 'react';
import { api } from './api.ts';
import { label, PROVIDES } from './format.ts';
import { caloriesLabel } from './nutrition.ts';
import type { Course, MealType, Provides, Recipe } from './types.ts';
import { Page, Pending, useLoad } from './ui.tsx';

export function ProvidesTags({ recipe }: { recipe: Recipe }) {
  if (!recipe.provides.length) return null;
  return (
    <span className="provides">
      {recipe.provides.map((component) => (
        <span key={component} className="badge">
          {label(component)}
        </span>
      ))}
    </span>
  );
}

export function tagSummary(recipe: Recipe): string {
  return recipe.tags
    .filter((tag) => tag.kind === 'cuisine' || tag.kind === 'method')
    .map((tag) => label(tag.value))
    .join(' · ');
}

export function quickFacts(recipe: Recipe): string {
  return [tagSummary(recipe), caloriesLabel(recipe)].filter(Boolean).join(' · ');
}

export function RecipePicker({
  title,
  mealType,
  course = 'main',
  exclude = [],
  prefer,
  onPick,
  back,
  disabled = false,
}: {
  title: string;
  mealType: MealType;
  course?: Course;
  exclude?: number[];
  prefer?: Provides;
  onPick: (recipe: Recipe) => void;
  back: string;
  disabled?: boolean;
}) {
  const { data, error, reload } = useLoad(() => api<{ recipes: Recipe[] }>('/recipes'), 'picker');
  const [query, setQuery] = useState('');
  const [component, setComponent] = useState(prefer);
  const fitsSlot = (recipe: Recipe) => Number(recipe.mealTypes.includes(mealType));
  const found = data?.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.course === course &&
      (course === 'side' || recipe.mealTypes.includes(mealType)) &&
      !exclude.includes(recipe.id) &&
      (!component || recipe.provides.includes(component)) &&
      recipe.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const matches = found?.sort((a, b) => fitsSlot(b) - fitsSlot(a));
  return (
    <Page title={title} back={back}>
      <input type="search" aria-label="Search recipes" placeholder="Search recipes" value={query} onChange={(event) => setQuery(event.target.value)} />
      {course === 'side' && (
        <div className="chips filters" role="group" aria-label="Side provides">
          {[undefined, ...PROVIDES].map((value) => (
            <button key={value ?? 'all'} className="chip" aria-pressed={component === value} onClick={() => setComponent(value)}>
              {value ? label(value) : 'All sides'}
            </button>
          ))}
        </div>
      )}
      {!matches && <Pending error={error} retry={reload} />}
      {matches?.length === 0 && <p className="muted">No matching {course === 'side' ? 'sides' : `${mealType} recipes`}. Add some on the Recipes tab.</p>}
      <ul className="list">
        {matches?.map((recipe) => (
          <li key={recipe.id}>
            <button className="list-button" disabled={disabled} onClick={() => onPick(recipe)}>
              <span>{recipe.name}</span>
              <small className="muted">{quickFacts(recipe)}</small>
              <ProvidesTags recipe={recipe} />
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}
