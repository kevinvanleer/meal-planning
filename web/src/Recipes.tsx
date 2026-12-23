import { useState } from 'react';
import { api, errorMessage } from './api.ts';
import { label, shortDate } from './format.ts';
import { tagSummary } from './RecipePicker.tsx';
import { attempt } from './toast.ts';
import type { Recipe, RecipeDetail, Tag } from './types.ts';
import { Modal, Pending, useBusy, useLoad } from './ui.tsx';

const open = (id: number) => {
  window.location.hash = `recipes/${id}`;
};

export function Recipes() {
  const { data, error, reload } = useLoad(() => api<{ recipes: Recipe[] }>('/recipes'), 'recipes');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const matches = data?.recipes.filter((recipe) =>
    `${recipe.name} ${tagSummary(recipe)}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <>
      <h1>Recipes</h1>
      <div className="stack two">
        <button className="primary" onClick={() => setAdding(true)}>
          Add recipe
        </button>
        <button onClick={() => setSuggesting(true)}>Suggest recipes for us</button>
      </div>
      <input type="search" aria-label="Search recipes" placeholder="Search recipes" value={query} onChange={(event) => setQuery(event.target.value)} />
      {!matches && <Pending error={error} retry={reload} />}
      {data?.recipes.length === 0 && <p className="status muted">No recipes yet. Add a link, a photo, or type one in.</p>}
      {data && data.recipes.length > 0 && matches?.length === 0 && <p className="status muted">Nothing matches "{query}".</p>}
      <ul className="list">
        {matches?.map((recipe) => (
          <li key={recipe.id} className={`card${recipe.active ? '' : ' inactive'}`}>
            <a className="recipe-row" href={`#recipes/${recipe.id}`}>
              <span className="dish">{recipe.name}</span>
              <span className="muted">{tagSummary(recipe)}</span>
              <span className="muted">
                {recipe.rating && <span className="stars">{'★'.repeat(recipe.rating)} </span>}
                {recipe.lastCooked ? `Last cooked ${shortDate(recipe.lastCooked)}` : 'Not cooked yet'}
                {!recipe.active && ' · Never suggested'}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {adding && <AddRecipe onClose={() => setAdding(false)} />}
      {suggesting && <Suggestions onClose={() => setSuggesting(false)} onImported={() => void reload()} />}
    </>
  );
}

function AddRecipe({ onClose }: { onClose: () => void }) {
  const [busy, run] = useBusy();
  const [error, setError] = useState('');
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [servings, setServings] = useState(3);
  const [lines, setLines] = useState('');
  const [instructions, setInstructions] = useState('');

  const save = (path: string, body: unknown) =>
    run(async () => {
      setError('');
      try {
        open((await api<RecipeDetail>(path, 'POST', body)).id);
      } catch (failure) {
        setError(errorMessage(failure));
      }
    });
  const upload = (label: string, accept: string, capture?: 'environment') => (
    <label>
      {label}
      <input
        type="file"
        accept={accept}
        capture={capture}
        disabled={busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void save('/imports/file', file);
        }}
      />
    </label>
  );

  return (
    <Modal title="Add recipe" onClose={onClose}>
      <div aria-live="polite">
        {busy && (
          <p className="notice">
            <progress aria-label="Importing" />
            Reading the recipe. This can take up to a minute.
          </p>
        )}
        {error && <p className="notice error">{error}</p>}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save('/imports/url', { url: url.trim() });
        }}
      >
        <label>
          Paste a link
          <input type="url" required value={url} placeholder="https://" onChange={(event) => setUrl(event.target.value)} />
        </label>
        <button className="primary" disabled={busy}>
          Import link
        </button>
      </form>
      {upload('Upload a screenshot or PDF', 'image/png,image/jpeg,image/webp,application/pdf')}
      {upload('Take a photo', 'image/jpeg,image/png', 'environment')}
      <details>
        <summary>Type it in</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const ingredientLines = lines.split('\n').map((line) => line.trim()).filter(Boolean);
            void save('/recipes', { name: name.trim(), servings, instructions, ingredientLines });
          }}
        >
          <label>
            Name
            <input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label>
            Servings
            <input type="number" min={1} max={100} required value={servings} onChange={(event) => setServings(Number(event.target.value))} />
          </label>
          <label>
            Ingredients, one per line
            <textarea required rows={6} value={lines} onChange={(event) => setLines(event.target.value)} />
          </label>
          <label>
            Instructions
            <textarea rows={6} value={instructions} onChange={(event) => setInstructions(event.target.value)} />
          </label>
          <button className="primary" disabled={busy}>
            Save recipe
          </button>
        </form>
      </details>
    </Modal>
  );
}

type Candidate = { title: string; url: string; summary: string };

function Suggestions({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const { data, error, reload } = useLoad(() => api<{ candidates: Candidate[] }>('/suggestions', 'POST', {}), 'suggestions');
  const [imports, setImports] = useState<Record<string, { id?: number; error?: string }>>({});

  const add = async (url: string) => {
    setImports((current) => ({ ...current, [url]: {} }));
    try {
      const { id } = await api<RecipeDetail>('/imports/url', 'POST', { url });
      setImports((current) => ({ ...current, [url]: { id } }));
      onImported();
    } catch (failure) {
      setImports((current) => ({ ...current, [url]: { error: errorMessage(failure) } }));
    }
  };

  return (
    <Modal title="Suggestions" onClose={onClose}>
      {!data && !error && <p className="muted">Looking for recipes. This can take up to a minute.</p>}
      {!data && error && <Pending error={error} retry={reload} />}
      {data?.candidates.length === 0 && <p className="muted">No suggestions this time. Try adding more tastes in Settings.</p>}
      <ul className="list">
        {data?.candidates.map((candidate) => {
          const state = imports[candidate.url];
          return (
            <li key={candidate.url} className="option">
              <p>
                <strong>{candidate.title}</strong>
              </p>
              <p className="muted">{candidate.summary}</p>
              {/^https?:/.test(candidate.url) && (
                <a href={candidate.url} target="_blank" rel="noreferrer">
                  View source
                </a>
              )}
              {state?.error && <p className="notice error">{state.error}</p>}
              {state?.id ? (
                <a href={`#recipes/${state.id}`}>Imported. Open recipe</a>
              ) : (
                <button disabled={state !== undefined && !state.error} onClick={() => void add(candidate.url)}>
                  {state && !state.error ? 'Importing…' : 'Import'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

export function RecipeView({ id }: { id: number }) {
  const { data: recipe, error, reload } = useLoad(() => api<RecipeDetail>(`/recipes/${id}`), String(id));
  const [busy, run] = useBusy();
  const patch = (body: object) =>
    run(async () => {
      await attempt(() => api(`/recipes/${id}`, 'PATCH', body));
      await reload();
    });

  if (!recipe) {
    return (
      <>
        <a className="back" href="#recipes">
          ‹ All recipes
        </a>
        <Pending error={error} retry={reload} />
      </>
    );
  }
  const vouched = recipe.tags.some((tag) => tag.kind === 'diet' && tag.value === 'household_ok' && tag.verified);
  const tags = recipe.tags.filter((tag) => tag.value !== 'household_ok');
  const allergens = tags.filter((tag) => tag.kind === 'allergen');

  const remove = (tag: Tag) => {
    if (window.confirm(`Remove the ${label(tag.value)} tag?`)) void patch({ removeTag: { kind: tag.kind, value: tag.value } });
  };

  return (
    <>
      <a className="back" href="#recipes">
        ‹ All recipes
      </a>
      <h1>{recipe.name}</h1>
      <p className="muted">
        Serves {recipe.servings}
        {tags
          .filter((tag) => tag.kind !== 'allergen' && tag.kind !== 'effort')
          .map((tag) => ` · ${label(tag.value)}`)}
      </p>
      {/^https?:/.test(recipe.sourceUrl ?? '') && (
        <a href={recipe.sourceUrl!} target="_blank" rel="noreferrer">
          Original recipe
        </a>
      )}
      <fieldset className="rating" disabled={busy}>
        <legend>Rating</legend>
        {[1, 2, 3, 4, 5].map((value) => (
          <button
            key={value}
            aria-label={`${value} star${value > 1 ? 's' : ''}`}
            aria-pressed={recipe.rating === value}
            className={value <= (recipe.rating ?? 0) ? 'on' : ''}
            onClick={() => void patch({ rating: recipe.rating === value ? null : value })}
          >
            ★
          </button>
        ))}
      </fieldset>
      <section className="card">
        <label className="toggle">
          <input type="checkbox" checked={!recipe.active} disabled={busy} onChange={(event) => void patch({ active: !event.target.checked })} />
          Never suggest again
        </label>
        <label className="toggle">
          <input type="checkbox" checked={vouched} disabled={busy} onChange={(event) => void patch({ householdOk: event.target.checked })} />
          OK for our household, whatever the allergen check says
        </label>
        <label className="toggle">
          <input type="checkbox" checked={recipe.completeMeal} disabled={busy} onChange={(event) => void patch({ completeMeal: event.target.checked })} />
          Already includes a vegetable
        </label>
      </section>
      {allergens.length > 0 && (
        <section>
          <h2>Allergens</h2>
          <ul className="list">
            {allergens.map((tag) => (
              <li key={tag.value} className="row spread">
                {tag.verified ? (
                  <span className="badge">{label(tag.value)}</span>
                ) : (
                  <button className="badge warn" disabled={busy} onClick={() => void patch({ verifyTag: { kind: tag.kind, value: tag.value } })}>
                    {label(tag.value)}: unverified, tap to confirm
                  </button>
                )}
                <button className="quiet" disabled={busy} aria-label={`Remove ${label(tag.value)} tag`} onClick={() => remove(tag)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h2>Ingredients</h2>
        <ul>
          {recipe.ingredients.map((ingredient, index) => (
            <li key={index}>{ingredient.original}</li>
          ))}
        </ul>
      </section>
      {recipe.prepSteps.length > 0 && (
        <section>
          <h2>Prep ahead</h2>
          <ul>
            {recipe.prepSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ul>
        </section>
      )}
      {recipe.instructions && (
        <section>
          <h2>Instructions</h2>
          <p className="prose">{recipe.instructions}</p>
        </section>
      )}
      {recipe.tips.length > 0 && (
        <section>
          <h2>Tips</h2>
          <ul>
            {recipe.tips.map((tip, index) => (
              <li key={index}>{tip}</li>
            ))}
          </ul>
        </section>
      )}
      <button
        className="danger wide"
        disabled={busy}
        onClick={() => {
          if (!window.confirm(`Delete ${recipe.name}? Planned meals that use it are removed.`)) return;
          void run(async () => {
            if (await attempt(() => api(`/recipes/${id}`, 'DELETE'))) window.location.hash = 'recipes';
          });
        }}
      >
        Delete recipe
      </button>
    </>
  );
}
