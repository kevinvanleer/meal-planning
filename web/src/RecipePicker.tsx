import { useState } from 'react';
import { api } from './api.ts';
import { label } from './format.ts';
import { caloriesLabel } from './nutrition.ts';
import type { MealType, Recipe } from './types.ts';
import { Modal, Pending, useLoad } from './ui.tsx';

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
  onPick,
  onClose,
}: {
  title: string;
  mealType: MealType;
  onPick: (recipe: Recipe) => void;
  onClose: () => void;
}) {
  const { data, error, reload } = useLoad(() => api<{ recipes: Recipe[] }>('/recipes'), 'picker');
  const [query, setQuery] = useState('');
  const matches = data?.recipes.filter(
    (recipe) =>
      recipe.active &&
      recipe.mealTypes.includes(mealType) &&
      recipe.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <Modal title={title} onClose={onClose}>
      <input type="search" aria-label="Search recipes" placeholder="Search recipes" value={query} onChange={(event) => setQuery(event.target.value)} />
      {!matches && <Pending error={error} retry={reload} />}
      {matches?.length === 0 && <p className="muted">No matching {mealType} recipes. Add some on the Recipes tab.</p>}
      <ul className="list">
        {matches?.map((recipe) => (
          <li key={recipe.id}>
            <button className="list-button" onClick={() => onPick(recipe)}>
              <span>{recipe.name}</span>
              <small className="muted">{quickFacts(recipe)}</small>
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
