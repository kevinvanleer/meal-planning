import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, ApiError, errorMessage } from './api.ts';
import { label, MEAL_TYPES, METHODS, PROVIDES, shortDate, weekdayName } from './format.ts';
import { HowOften } from './HowOften.tsx';
import { addJob, draftJob, draftNotes, draftWorkJob, editJob, importJob, onRecipesChanged, recipesChanged, suggestJob, wishes } from './jobs.ts';
import type { Candidate, DraftContent, DraftResult, Job } from './jobs.ts';
import { caloriesLabel, isPartialEstimate, servingFacts, usableNutrition } from './nutrition.ts';
import { ProvidesTags, quickFacts, tagSummary } from './RecipePicker.tsx';
import { loadTemplate } from './template.ts';
import { attempt, toast } from './toast.ts';
import type { Course, MealType, Recipe, RecipeDetail, Tag } from './types.ts';
import { Chips, goTo, openPage, Page, Pending, useBusy, useLoad, useReturn, Waiting } from './ui.tsx';
import { frequencyTag, pegsFor } from './weekly.ts';

const open = (id: number) => goTo(`recipes/${id}`);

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
  const searching = useJob(suggestJob).since !== null;
  useEffect(() => onRecipesChanged(() => void reload()), [reload]);
  useReturn('recipes', data !== undefined);
  const matches = data?.recipes.filter(
    (recipe) =>
      (course === 'all' || recipe.course === course) &&
      `${recipe.name} ${tagSummary(recipe)}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <>
      <h1>Recipes</h1>
      <div className="stack two">
        <button className="primary" id="add-recipe" onClick={() => openPage('recipes/add', 'recipes', '#add-recipe')}>
          Add recipe
        </button>
        <button 
          id="suggest"
          onClick={() => {
            const { result, error: failed } = suggestJob.get();
            if (!result && !failed) void search();
            openPage('recipes/suggestions', 'recipes', '#suggest');
          }}
        >{searching ? 'Searching… tap to view' : 'Suggest recipes for us'}</button>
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
    </>
  );
}

type Draft = DraftContent;

function useDraftRequest(origin: string, draftRoute: (id: number) => string) {
  const job = draftJob(origin);
  const state = useJob(job);
  useEffect(() => job.watch(), [job]);
  useEffect(() => {
    if (state.result === null) return;
    job.reset();
    goTo(draftRoute(state.result));
  }, [state.result]);
  const write = (body: { request: string; course?: Course; fromRecipeId?: number }) =>
    job.run(
      async (alive) => {
        const draft = await api<Draft>('/recipes/drafts', 'POST', body);
        if (alive()) {
          draftNotes.set(draft.id, { version: draft.version, note: draft.note, asked: body.request });
          wishes.set(origin, body.request);
        }
        return draft.id;
      },
      {
        describe: (failure) =>
          failure instanceof ApiError && failure.code === 'no_recipe'
            ? 'Cumin can only write food recipes. Describe a dish or some ingredients.'
            : errorMessage(failure),
        settled: ({ error }, watched) => {
          if (error) toast(error);
          else if (!watched) toast('Your draft is ready. Go back to see it.');
        },
      },
    );
  return { writing: state.since !== null, write };
}

export function DraftPage({ id, replaceId }: { id: number; replaceId?: number }) {
  const origin = replaceId === undefined ? 'recipes/add' : `recipes/${replaceId}/change`;
  const job = draftWorkJob(id);
  const { since, note: working, result } = useJob(job);
  const { data, error, reload } = useLoad(async () => {
    try {
      return await api<Draft>(`/recipes/drafts/${id}`);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) return null;
      throw failure;
    }
  }, `draft:${id}`);
  const { data: target } = useLoad(
    async () => (replaceId === undefined ? null : await api<RecipeDetail>(`/recipes/${replaceId}`)),
    `target:${replaceId}`,
  );
  const [amended, setAmended] = useState<Draft>();
  const memo = draftNotes.get(id);
  const draft = amended ?? (data && { ...data, note: memo?.version === data.version ? memo.note : null });
  const title = replaceId === undefined ? 'New recipe' : 'Change recipe';

  useEffect(() => job.watch(), [job]);
  useEffect(() => {
    if (!result) return;
    job.reset();
    if ('saved' in result) return open(result.saved);
    if ('draft' in result) return setAmended(result.draft);
    setAmended(undefined);
    void reload();
  }, [result]);

  const run = (kind: 'amend' | 'save', work: (alive: () => boolean) => Promise<DraftResult>) =>
    void job.run(work, {
      note: kind,
      describe: errorMessage,
      settled: ({ error: failure, result: done }, watched) => {
        if (failure) return toast(failure);
        if (done && 'changed' in done) toast(done.changed);
        if (watched) return;
        job.reset();
        if (done && 'saved' in done) toast('Your recipe is saved');
      },
    });
  const amend = (request: string, override = false) =>
    run('amend', async (alive) => {
      const next = await api<Draft>(`/recipes/drafts/${id}/amend`, 'POST', { request, override });
      if (alive()) draftNotes.set(id, { version: next.version, note: next.note, asked: request });
      return { draft: next };
    });
  const save = (version: string, replaceRecipeId?: number) =>
    run('save', async () => {
      try {
        const saved = (await api<RecipeDetail>(`/recipes/drafts/${id}/save`, 'POST', { version, replaceRecipeId })).id;
        draftNotes.delete(id);
        wishes.delete(origin);
        recipesChanged();
        return { saved };
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'draft_changed') return { changed: errorMessage(failure) };
        throw failure;
      }
    });

  return (
    <Page title={title} back={origin}>
      {data === null ? (
        <p className="muted">
          This draft is gone. It may already be saved. <a href="#recipes">See your recipes</a>.
        </p>
      ) : !draft ? (
        <Pending error={error} retry={reload} />
      ) : (
        <DraftRecipe
          draft={draft}
          asked={memo?.asked ?? ''}
          working={since === null ? null : (working as 'amend' | 'save')}
          replace={target ? { id: target.id, name: target.name } : undefined}
          changing={replaceId !== undefined}
          onAmend={amend}
          onSave={(replaceRecipeId) => save(draft.version, replaceRecipeId)}
          onDiscard={() => goTo(origin)}
        />
      )}
    </Page>
  );
}

function DraftRecipe({
  draft,
  asked,
  working,
  replace,
  changing,
  onAmend,
  onSave,
  onDiscard,
}: {
  draft: Draft;
  asked: string;
  working: 'amend' | 'save' | null;
  replace?: { id: number; name: string };
  changing: boolean;
  onAmend: (request: string, override?: boolean) => void;
  onSave: (replaceRecipeId?: number) => void;
  onDiscard: () => void;
}) {
  const [change, setChange] = useState('');
  useEffect(() => setChange(''), [draft.version]);
  const { recipe } = draft;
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
            <button type="button" disabled={working !== null || draft.amendmentsLeft === 0} onClick={() => onAmend(asked, true)}>
              Do it anyway
            </button>
          </div>
        )}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (change.trim()) onAmend(change.trim());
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
      {replace && (
        <button className="primary wide" disabled={working !== null} onClick={() => onSave(replace.id)}>
          {working === 'save' ? 'Saving…' : `Replace ${replace.name}`}
        </button>
      )}
      <button className={changing ? 'wide' : 'primary wide'} disabled={working !== null} onClick={() => onSave()}>
        {changing ? 'Save as a new recipe' : working === 'save' ? 'Saving…' : 'Save recipe'}
      </button>
      <small>Saving uses one of this month's imports. Recipes Cumin writes are shared with other families; you can turn that off on the recipe.</small>
      <button className="quiet wide" disabled={working !== null} onClick={onDiscard}>
        Start over
      </button>
    </>
  );
}

export function AddRecipe() {
  const adding = useJob(addJob);
  const busy = adding.since !== null;
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [servings, setServings] = useState(3);
  const [lines, setLines] = useState('');
  const [instructions, setInstructions] = useState('');
  const [wish, setWish] = useState(() => wishes.get('recipes/add') ?? '');
  const [wishCourse, setWishCourse] = useState<Course>('main');
  const [typedCourse, setTypedCourse] = useState<Course>('main');
  const { writing, write } = useDraftRequest('recipes/add', (id) => `recipes/draft/${id}`);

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
    <Page title="Add recipe" back="recipes">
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
          if (wish.trim()) void write({ request: wish.trim(), course: wishCourse });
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
        <button disabled={busy || writing}>{writing ? 'Writing. About 15 seconds…' : 'Write recipe'}</button>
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
      <SharedRecipes />
    </Page>
  );
}

type SharedRecipe = Recipe & { households: number };

function SharedRecipes() {
  const { data, error, reload } = useLoad(() => api<{ recipes: SharedRecipe[] }>('/recipes/shared'), 'shared');
  const [gone, setGone] = useState<number[]>([]);
  const [busy, run] = useBusy();
  const recipes = data?.recipes.filter((recipe) => !gone.includes(recipe.id));

  const add = (recipe: SharedRecipe) =>
    run(async () => {
      try {
        await api(`/recipes/shared/${recipe.id}/add`, 'POST');
        toast(`Added ${recipe.name}`);
        recipesChanged();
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

export function Suggestions() {
  const { since, result, error } = useJob(suggestJob);

  useEffect(() => suggestJob.watch(), []);

  return (
    <Page title="Suggestions" back="recipes">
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
      {since === null && (
        <>
          <button className="wide" onClick={() => void search()}>
            {result ? 'Search again' : error ? 'Retry' : 'Search'}
          </button>
          <small>Uses one of this month's imports.</small>
        </>
      )}
    </Page>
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

export function EditPage({ id }: { id: number }) {
  const { data, error, reload } = useLoad(() => api<RecipeDetail>(`/recipes/${id}`), String(id));
  useEffect(() => onRecipesChanged(() => void reload()), [reload]);
  return (
    <Page title="Edit recipe" back={`recipes/${id}`}>
      {data ? <EditRecipe key={JSON.stringify(data)} recipe={data} /> : <Pending error={error} retry={reload} />}
    </Page>
  );
}

function EditRecipe({ recipe }: { recipe: RecipeDetail }) {
  const job = editJob(recipe.id);
  const busy = useJob(job).since !== null;
  useEffect(() => job.watch(), [job]);
  const [name, setName] = useState(recipe.name);
  const [servings, setServings] = useState(recipe.servings);
  const [lines, setLines] = useState(recipe.ingredients.map((ingredient) => ingredient.original).join('\n'));
  const [instructions, setInstructions] = useState(recipe.instructions);
  const [method, setMethod] = useState(recipe.tags.find((tag) => tag.kind === 'method')?.value ?? '');
  return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const ingredientLines = lines.split('\n').map((line) => line.trim()).filter(Boolean);
          void job.run(
            async () => {
              await api(`/recipes/${recipe.id}`, 'PUT', {
                name: name.trim(),
                servings,
                instructions,
                ingredientLines,
                prepSteps: recipe.prepSteps,
                tips: recipe.tips,
                ...(method && { method }),
              });
              recipesChanged();
              return true;
            },
            {
              describe: errorMessage,
              settled: ({ error }, watched) => {
                job.reset();
                if (error) toast(error);
                else if (watched) open(recipe.id);
                else toast('Your changes are saved');
              },
            },
          );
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
  );
}

export function ChangePage({ id }: { id: number }) {
  const origin = `recipes/${id}/change`;
  const [wish, setWish] = useState(() => wishes.get(origin) ?? '');
  const { writing, write } = useDraftRequest(origin, (draftId) => `${origin}/${draftId}`);
  const { data: recipe } = useLoad(() => api<RecipeDetail>(`/recipes/${id}`), String(id));
  return (
    <Page title={recipe ? `Change ${recipe.name}` : 'Change recipe'} back={`recipes/${id}`}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (wish.trim()) void write({ request: wish.trim(), fromRecipeId: id });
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
            disabled={writing}
            onChange={(event) => setWish(event.target.value)}
          />
          <small>You get a draft to adjust. Then replace this recipe or save it as a new one.</small>
        </label>
        <button className="primary" disabled={writing || !wish.trim()}>
          {writing ? 'Writing. About 15 seconds…' : 'Show me'}
        </button>
      </form>
    </Page>
  );
}

export function RecipeView({ id, mealTypes }: { id: number; mealTypes: MealType[] }) {
  const { data: recipe, error, reload } = useLoad(() => api<RecipeDetail>(`/recipes/${id}`), String(id));
  const [busy, run] = useBusy();
  useReturn(`recipes/${id}`, recipe !== undefined);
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
      <button className="wide" id="edit-recipe" onClick={() => openPage(`recipes/${id}/edit`, `recipes/${id}`, '#edit-recipe')}>
        Edit recipe
      </button>
      <button className="wide" id="change-recipe" onClick={() => openPage(`recipes/${id}/change`, `recipes/${id}`, '#change-recipe')}>
        Change with Cumin
      </button>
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
