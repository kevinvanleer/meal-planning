import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, ApiError, errorMessage } from './api.ts';
import { label, MEAL_TYPES, METHODS, PROVIDES, shortDate, weekdayName } from './format.ts';
import { HowOften } from './HowOften.tsx';
import { addJob, importJob, onRecipesChanged, recipesChanged, suggestJob } from './jobs.ts';
import type { Candidate, Job } from './jobs.ts';
import { caloriesLabel, isPartialEstimate, servingFacts, usableNutrition } from './nutrition.ts';
import { ProvidesTags, quickFacts, tagSummary } from './RecipePicker.tsx';
import { loadTemplate } from './template.ts';
import { attempt, toast } from './toast.ts';
import type { Course, MealType, Recipe, RecipeDetail, Tag } from './types.ts';
import { Chips, Modal, Pending, useBusy, useLoad, Waiting } from './ui.tsx';
import { frequencyTag, pegsFor } from './weekly.ts';

const open = (id: number) => {
  window.location.hash = `recipes/${id}`;
};

const GeneratedBadge = () => <span className="badge">Written by Cumin</span>;

const SideBadge = () => <span className="badge">Side</span>;

const COURSE_FILTERS = [
  ['all', 'All'],
  ['main', 'Mains'],
  ['side', 'Sides'],
] as const;

const useJob = <T,>(job: Job<T>) => useSyncExternalStore(job.subscribe, job.get);

function search() {
  const previous = suggestJob.get().result?.candidates ?? [];
  return suggestJob.run(
    async () => {
      const { candidates } = await api<{ candidates: Candidate[] }>('/suggestions', 'POST', {});
      return { candidates: candidates.length ? candidates : previous, empty: !candidates.length };
    },
    {
      describe: errorMessage,
      settled: ({ error }, watched) => {
        if (!watched) toast(error ? "Suggestions didn't load. Open Suggest to retry." : 'Suggestions are ready');
      },
    },
  );
}

export function Recipes({ mealTypes }: { mealTypes: MealType[] }) {
  const { data, error, reload } = useLoad(() => api<{ recipes: Recipe[] }>('/recipes'), 'recipes');
  const { data: template } = useLoad(() => loadTemplate(mealTypes), `pegs:${mealTypes.join()}`);
  const often = (recipe: Recipe) =>
    recipe.course === 'main' ? frequencyTag(recipe.weekly, pegsFor(template ?? [], recipe.id), weekdayName) : null;
  const [query, setQuery] = useState('');
  const [course, setCourse] = useState<Course | 'all'>('all');
  const [adding, setAdding] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const searching = useJob(suggestJob).since !== null;
  useEffect(() => onRecipesChanged(() => void reload()), [reload]);
  const matches = data?.recipes.filter(
    (recipe) =>
      (course === 'all' || recipe.course === course) &&
      `${recipe.name} ${tagSummary(recipe)}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <>
      <h1>Recipes</h1>
      <div className="stack two">
        <button className="primary" onClick={() => setAdding(true)}>
          Add recipe
        </button>
        <button onClick={() => setSuggesting(true)}>{searching ? 'Searching… tap to view' : 'Suggest recipes for us'}</button>
      </div>
      <small>Each search for suggestions uses one of this month's imports.</small>
      <input type="search" aria-label="Search recipes" placeholder="Search recipes" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="chips filters">
        {COURSE_FILTERS.map(([value, title]) => (
          <button key={value} className="chip" aria-pressed={course === value} onClick={() => setCourse(value)}>
            {title}
          </button>
        ))}
      </div>
      {!matches && <Pending error={error} retry={reload} />}
      {data?.recipes.length === 0 && <p className="status muted">No recipes yet. Add a link, a photo, or type one in.</p>}
      {data && data.recipes.length > 0 && matches?.length === 0 && <p className="status muted">{query ? `Nothing matches "${query}".` : `No ${course}s yet.`}</p>}
      <ul className="list">
        {matches?.map((recipe) => (
          <li key={recipe.id} className={`card${recipe.active ? '' : ' inactive'}`}>
            <a className="recipe-row" href={`#recipes/${recipe.id}`}>
              <span className="dish">{recipe.name}</span>
              {recipe.course === 'side' && <SideBadge />}
              {often(recipe) && <span className="badge">{often(recipe)}</span>}
              {recipe.generated && <GeneratedBadge />}
              <span className="muted">{quickFacts(recipe)}</span>
              <ProvidesTags recipe={recipe} />
              <span className="muted">
                {recipe.rating && <span className="stars">{'★'.repeat(recipe.rating)} </span>}
                {recipe.lastCooked ? `Last cooked ${shortDate(recipe.lastCooked)}` : 'Not cooked yet'}
                {!recipe.active && ' · Never suggested'}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {adding && <AddRecipe onClose={() => setAdding(false)} onAdded={() => void reload()} />}
      {suggesting && <Suggestions onClose={() => setSuggesting(false)} />}
    </>
  );
}

type Draft = {
  id: number;
  note: string | null;
  amendmentsLeft: number;
  recipe: { name: string; servings: number | null; ingredientLines: string[]; instructions: string; prepSteps: string[]; tips: string[] };
};

function DraftRecipe({
  draft,
  asked,
  replaceId,
  onChange,
  onSaved,
  onDiscard,
}: {
  draft: Draft;
  asked: string;
  replaceId?: number;
  onChange: (draft: Draft) => void;
  onSaved: (id: number) => void;
  onDiscard: () => void;
}) {
  const [change, setChange] = useState('');
  const [lastAsked, setLastAsked] = useState(asked);
  const [working, setWorking] = useState<'amend' | 'save' | null>(null);
  const { recipe } = draft;
  const amend = (request: string, override = false) =>
    act('amend', async () => {
      onChange(await api<Draft>(`/recipes/drafts/${draft.id}/amend`, 'POST', { request, override }));
      setLastAsked(request);
      setChange('');
    });
  const save = (replaceRecipeId?: number) =>
    act('save', async () =>
      onSaved((await api<RecipeDetail>(`/recipes/drafts/${draft.id}/save`, 'POST', { replaceRecipeId })).id),
    );
  const act = (kind: 'amend' | 'save', work: () => Promise<void>) => {
    if (working) return;
    setWorking(kind);
    void attempt(work).finally(() => setWorking(null));
  };
  return (
    <>
      <div aria-live="polite">
        <h3>{recipe.name}</h3>
        <p className="muted">Draft · Serves {recipe.servings}</p>
        <ul>
          {recipe.ingredientLines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
        {recipe.prepSteps.length > 0 && <p className="prose">{recipe.prepSteps.join('\n')}</p>}
        <p className="prose">{recipe.instructions}</p>
        {recipe.tips.length > 0 && <p className="prose muted">{recipe.tips.join('\n')}</p>}
        {draft.note && (
          <div className="notice">
            <p>{draft.note}</p>
            <button type="button" disabled={working !== null || draft.amendmentsLeft === 0} onClick={() => amend(lastAsked, true)}>
              Do it anyway
            </button>
          </div>
        )}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (change.trim()) amend(change.trim());
        }}
      >
        <label>
          What should change?
          <input
            id="draft-change"
            maxLength={500}
            value={change}
            placeholder="less sugar, bake it instead"
            disabled={working !== null || draft.amendmentsLeft === 0}
            onChange={(event) => setChange(event.target.value)}
          />
        </label>
        <button disabled={working !== null || !change.trim() || draft.amendmentsLeft === 0}>
          {working === 'amend' ? 'Changing. About 10 seconds…' : 'Change it'}
        </button>
        {draft.amendmentsLeft <= 3 && <small>{draft.amendmentsLeft} changes left on this draft.</small>}
      </form>
      {replaceId !== undefined && (
        <button className="primary wide" disabled={working !== null} onClick={() => save(replaceId)}>
          {working === 'save' ? 'Saving…' : 'Replace this recipe'}
        </button>
      )}
      <button className={replaceId === undefined ? 'primary wide' : 'wide'} disabled={working !== null} onClick={() => save()}>
        {replaceId === undefined ? (working === 'save' ? 'Saving…' : 'Save recipe') : 'Save as a new recipe'}
      </button>
      <small>Saving uses one of this month's imports. Recipes Cumin writes are shared with other families; you can turn that off on the recipe.</small>
      <button className="quiet wide" disabled={working !== null} onClick={onDiscard}>
        Start over
      </button>
    </>
  );
}

function AddRecipe({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const adding = useJob(addJob);
  const busy = adding.since !== null;
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [servings, setServings] = useState(3);
  const [lines, setLines] = useState('');
  const [instructions, setInstructions] = useState('');
  const [wish, setWish] = useState('');
  const [wishCourse, setWishCourse] = useState<Course>('main');
  const [typedCourse, setTypedCourse] = useState<Course>('main');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drawing, draw] = useBusy();

  useEffect(() => addJob.watch(), []);
  useEffect(() => {
    if (adding.result === null) return;
    addJob.reset();
    open(adding.result);
  }, [adding.result]);

  const save = (
    path: string,
    body: unknown,
    note = 'Reading the recipe. This can take up to a minute.',
    describe = errorMessage,
    announce = false,
  ) =>
    addJob.run(async () => (await api<RecipeDetail>(path, 'POST', body)).id, {
      note,
      describe,
      settled: ({ error }, watched) => {
        if (error) {
          if (announce || !watched) toast(error);
        } else if (!watched) {
          addJob.reset();
          recipesChanged();
          toast('Your recipe is ready');
        }
      },
    });
  const write = () =>
    draw(async () => {
      try {
        setDraft(await api<Draft>('/recipes/drafts', 'POST', { request: wish.trim(), course: wishCourse }));
      } catch (failure) {
        toast(
          failure instanceof ApiError && failure.code === 'no_recipe'
            ? 'Cumin can only write food recipes. Describe a dish or some ingredients.'
            : errorMessage(failure),
        );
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

  if (draft) {
    return (
      <Modal title="New recipe" onClose={onClose}>
        <DraftRecipe
          draft={draft}
          asked={wish.trim()}
          onChange={setDraft}
          onSaved={(id) => {
            recipesChanged();
            onAdded();
            open(id);
          }}
          onDiscard={() => setDraft(null)}
        />
      </Modal>
    );
  }

  return (
    <Modal title="Add recipe" onClose={onClose}>
      <div aria-live="polite">
        {adding.since !== null && <Waiting since={adding.since}>{adding.note}</Waiting>}
        {adding.error && <p className="notice error">{adding.error}</p>}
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
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (wish.trim()) void write();
        }}
      >
        <label>
          Write me one
          <input
            required
            maxLength={500}
            value={wish}
            placeholder="gluten-free weeknight chicken and rice for 3"
            onChange={(event) => setWish(event.target.value)}
          />
          <small>Name one of your recipes to start from it. You can ask for changes before you save.</small>
        </label>
        <div className="chips" role="group" aria-label="Main or side">
          {(['main', 'side'] as const).map((value) => (
            <button type="button" key={value} className="chip" aria-pressed={wishCourse === value} onClick={() => setWishCourse(value)}>
              {label(value)}
            </button>
          ))}
        </div>
        <button disabled={busy || drawing}>{drawing ? 'Writing. About 15 seconds…' : 'Write recipe'}</button>
      </form>
      <details>
        <summary>Type it in</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const ingredientLines = lines.split('\n').map((line) => line.trim()).filter(Boolean);
            void save('/recipes', { name: name.trim(), servings, instructions, ingredientLines, course: typedCourse });
          }}
        >
          <label>
            Name
            <input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label>
            Served as
            <select value={typedCourse} onChange={(event) => setTypedCourse(event.target.value as Course)}>
              <option value="main">Main dish</option>
              <option value="side">Side dish</option>
            </select>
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
      <SharedRecipes onAdded={onAdded} />
    </Modal>
  );
}

type SharedRecipe = Recipe & { households: number };

function SharedRecipes({ onAdded }: { onAdded: () => void }) {
  const { data, error, reload } = useLoad(() => api<{ recipes: SharedRecipe[] }>('/recipes/shared'), 'shared');
  const [gone, setGone] = useState<number[]>([]);
  const [busy, run] = useBusy();
  const recipes = data?.recipes.filter((recipe) => !gone.includes(recipe.id));

  const add = (recipe: SharedRecipe) =>
    run(async () => {
      try {
        await api(`/recipes/shared/${recipe.id}/add`, 'POST');
        toast(`Added ${recipe.name}`);
        onAdded();
      } catch (failure) {
        const status = failure instanceof ApiError ? failure.status : 0;
        if (status !== 409 && status !== 404) return toast(errorMessage(failure));
        toast(status === 409 ? 'You already have that recipe.' : 'That recipe is no longer shared.');
      }
      setGone((current) => [...current, recipe.id]);
    });

  if (error && !data) return <Pending error={error} retry={reload} />;
  if (!recipes?.length) return null;
  return (
    <section>
      <h3>Popular with other families</h3>
      <ul className="list">
        {recipes.map((recipe) => (
          <li key={recipe.id} className="option">
            <p>
              <strong>{recipe.name}</strong>
            </p>
            {recipe.course === 'side' && <SideBadge />}
            {recipe.generated && <GeneratedBadge />}
            <p className="muted">
              {[
                tagSummary(recipe),
                caloriesLabel(recipe),
                `${recipe.households} ${recipe.households === 1 ? 'family' : 'families'}`,
                recipe.rating && `★ ${Math.round(recipe.rating * 10) / 10} average`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {/^https?:/.test(recipe.sourceUrl ?? '') && (
              <a href={recipe.sourceUrl!} target="_blank" rel="noreferrer">
                View source
              </a>
            )}
            <button disabled={busy} aria-label={`Add ${recipe.name}`} onClick={() => void add(recipe)}>
              Add
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Suggestions({ onClose }: { onClose: () => void }) {
  const { since, result, error } = useJob(suggestJob);

  useEffect(() => {
    const stop = suggestJob.watch();
    const state = suggestJob.get();
    if (!state.result && !state.error) void search();
    return stop;
  }, []);

  return (
    <Modal title="Suggestions" onClose={onClose}>
      <div aria-live="polite">
        {since !== null && <Waiting since={since}>Looking for recipes. This can take up to a minute or two.</Waiting>}
        {error && <p className="notice error">{error}</p>}
      </div>
      {result?.empty && (
        <p className="muted">No new suggestions this time. Add more cuisines in Settings, or use "Write me one" under Add recipe.</p>
      )}
      {(['main', 'side'] as const).map((course) => {
        const group = result?.candidates.filter((candidate) => (candidate.course === 'side') === (course === 'side'));
        if (!group?.length) return null;
        return (
          <section key={course}>
            <h3>{label(course)}s</h3>
            <ul className="list">
              {group.map((candidate) => (
                <Suggestion key={candidate.url} candidate={candidate} />
              ))}
            </ul>
          </section>
        );
      })}
      {since === null && (result || error) && (
        <>
          <button className="wide" onClick={() => void search()}>
            {result ? 'Search again' : 'Retry'}
          </button>
          <small>Uses one of this month's imports.</small>
        </>
      )}
    </Modal>
  );
}

function Suggestion({ candidate }: { candidate: Candidate }) {
  const job = importJob(candidate.url);
  const { since, result, error } = useJob(job);
  const add = () =>
    job.run(async () => (await api<RecipeDetail>('/imports/url', 'POST', { url: candidate.url })).id, {
      describe: errorMessage,
      settled: (state) => {
        if (state.error === null) recipesChanged();
      },
    });

  return (
    <li className="option">
      <p>
        <strong>{candidate.title}</strong>
      </p>
      <p className="muted">{candidate.summary}</p>
      {/^https?:/.test(candidate.url) && (
        <a href={candidate.url} target="_blank" rel="noreferrer">
          View source
        </a>
      )}
      {error && <p className="notice error">{error}</p>}
      {result !== null ? (
        <a href={`#recipes/${result}`}>Imported. Open recipe</a>
      ) : (
        <button disabled={since !== null} onClick={() => void add()}>
          {since !== null ? 'Importing…' : 'Import'}
        </button>
      )}
    </li>
  );
}

function EditRecipe({ recipe, onClose, onSaved }: { recipe: RecipeDetail; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(recipe.name);
  const [servings, setServings] = useState(recipe.servings);
  const [lines, setLines] = useState(recipe.ingredients.map((ingredient) => ingredient.original).join('\n'));
  const [instructions, setInstructions] = useState(recipe.instructions);
  const [method, setMethod] = useState(recipe.tags.find((tag) => tag.kind === 'method')?.value ?? '');
  const [busy, run] = useBusy();
  return (
    <Modal title="Edit recipe" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const ingredientLines = lines.split('\n').map((line) => line.trim()).filter(Boolean);
          void run(async () => {
            const saved = await attempt(() =>
              api(`/recipes/${recipe.id}`, 'PUT', {
                name: name.trim(),
                servings,
                instructions,
                ingredientLines,
                prepSteps: recipe.prepSteps,
                tips: recipe.tips,
                ...(method && { method }),
              }),
            );
            if (!saved) return;
            recipesChanged();
            onSaved();
            onClose();
          });
        }}
      >
        <label>
          Name
          <input id="edit-name" required maxLength={200} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Serves
          <input
            id="edit-servings"
            type="number"
            min={1}
            max={100}
            required
            value={servings}
            disabled={busy}
            onChange={(event) => setServings(Number(event.target.value))}
          />
        </label>
        <label>
          Cooked on
          <select id="edit-method" value={method} disabled={busy} onChange={(event) => setMethod(event.target.value)}>
            {!method && <option value="">Let Cumin decide</option>}
            {METHODS.map((value) => (
              <option key={value} value={value}>
                {label(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Ingredients, one per line
          <textarea id="edit-ingredients" required rows={8} value={lines} disabled={busy} onChange={(event) => setLines(event.target.value)} />
        </label>
        <label>
          Instructions
          <textarea
            id="edit-instructions"
            rows={8}
            value={instructions}
            disabled={busy}
            onChange={(event) => setInstructions(event.target.value)}
          />
        </label>
        <button className="primary wide" disabled={busy}>
          {busy ? 'Saving. This can take a minute…' : 'Save changes'}
        </button>
      </form>
    </Modal>
  );
}

function Variation({ recipe, onClose, onReplaced }: { recipe: RecipeDetail; onClose: () => void; onReplaced: () => void }) {
  const [wish, setWish] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, run] = useBusy();
  return (
    <Modal title={`Change ${recipe.name}`} onClose={onClose}>
      {draft ? (
        <DraftRecipe
          draft={draft}
          asked={wish.trim()}
          replaceId={recipe.id}
          onChange={setDraft}
          onSaved={(id) => {
            recipesChanged();
            onClose();
            if (id === recipe.id) onReplaced();
            else open(id);
          }}
          onDiscard={() => setDraft(null)}
        />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!wish.trim()) return;
            void run(async () => {
              await attempt(async () =>
                setDraft(await api<Draft>('/recipes/drafts', 'POST', { request: wish.trim(), fromRecipeId: recipe.id })),
              );
            });
          }}
        >
          <label>
            What should be different?
            <input
              id="variation-wish"
              required
              maxLength={500}
              value={wish}
              placeholder="use chicken breast instead"
              disabled={busy}
              onChange={(event) => setWish(event.target.value)}
            />
            <small>You get a draft to adjust. Then replace this recipe or save it as a new one.</small>
          </label>
          <button className="primary" disabled={busy || !wish.trim()}>
            {busy ? 'Writing. About 15 seconds…' : 'Show me'}
          </button>
        </form>
      )}
    </Modal>
  );
}

export function RecipeView({ id, mealTypes }: { id: number; mealTypes: MealType[] }) {
  const [varying, setVarying] = useState(false);
  const [editing, setEditing] = useState(false);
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
  const perServing = usableNutrition(recipe);

  const remove = (tag: Tag) => {
    if (window.confirm(`Remove the ${label(tag.value)} tag?`)) void patch({ removeTag: { kind: tag.kind, value: tag.value } });
  };

  return (
    <>
      <a className="back" href="#recipes">
        ‹ All recipes
      </a>
      <h1>{recipe.name}</h1>
      {recipe.generated && (
        <>
          <GeneratedBadge />
          <p>Not kitchen-tested. Check times and temperatures.</p>
        </>
      )}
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
      {recipe.course === 'main' && <HowOften recipe={recipe} mealTypes={mealTypes} onChange={reload} />}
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
      <fieldset disabled={busy}>
        <legend>Good for</legend>
        <Chips
          options={[...MEAL_TYPES]}
          selected={recipe.mealTypes}
          format={label}
          onChange={(mealTypes) => {
            if (mealTypes.length > 0) void patch({ mealTypes: mealTypes as MealType[] });
          }}
        />
      </fieldset>
      <section className="card">
        <label>
          Served as
          <select value={recipe.course} disabled={busy} onChange={(event) => void patch({ course: event.target.value })}>
            <option value="main">Main dish</option>
            <option value="side">Side dish</option>
          </select>
        </label>
        <div className="row" role="group" aria-label="This dish provides">
          <span>This dish provides</span>
          {PROVIDES.map((component) => (
            <label key={component} className="toggle">
              <input
                type="checkbox"
                checked={recipe.provides.includes(component)}
                disabled={busy}
                onChange={(event) =>
                  void patch({
                    provides: PROVIDES.filter((option) =>
                      option === component ? event.target.checked : recipe.provides.includes(option),
                    ),
                  })
                }
              />
              {label(component)}
            </label>
          ))}
        </div>
        <label className="toggle">
          <input type="checkbox" checked={recipe.shared} disabled={busy} onChange={(event) => void patch({ shared: event.target.checked })} />
          Share with other families
        </label>
        <small>Other families can find and add this recipe. Your ratings and notes stay private.</small>
        <label className="toggle">
          <input type="checkbox" checked={!recipe.active} disabled={busy} onChange={(event) => void patch({ active: !event.target.checked })} />
          Never suggest again
        </label>
        <label className="toggle">
          <input type="checkbox" checked={vouched} disabled={busy} onChange={(event) => void patch({ householdOk: event.target.checked })} />
          OK for our household, whatever the allergen check says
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
        <h2>Per serving</h2>
        {perServing ? (
          <>
            <p>{servingFacts(perServing)}</p>
            {isPartialEstimate(recipe) && <p className="muted">Partial estimate: some ingredients couldn't be matched.</p>}
            <small>Nutrition estimated from USDA FoodData Central.</small>
          </>
        ) : (
          <p className="muted">Nutrition not available yet.</p>
        )}
      </section>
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
      <button className="wide" onClick={() => setEditing(true)}>
        Edit recipe
      </button>
      <button className="wide" onClick={() => setVarying(true)}>
        Change with Cumin
      </button>
      {editing && <EditRecipe recipe={recipe} onClose={() => setEditing(false)} onSaved={() => void reload()} />}
      {varying && <Variation recipe={recipe} onClose={() => setVarying(false)} onReplaced={() => void reload()} />}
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
