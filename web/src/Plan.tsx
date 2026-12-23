import { useState } from 'react';
import type { DragEvent } from 'react';
import { api, ApiError } from './api.ts';
import { label, OFF_REASONS, shortDate, today, weekday } from './format.ts';
import { RecipePicker, tagSummary } from './RecipePicker.tsx';
import { attempt, toast } from './toast.ts';
import type { Day, Household, Meal, Recipe, UseUpOption, Week } from './types.ts';
import { Modal, Pending, useBusy, useLoad, WeekNav } from './ui.tsx';

type Change = (work: () => Promise<unknown>) => Promise<void>;

export function Plan({
  monday,
  onWeek,
  household,
}: {
  monday: string;
  onWeek: (monday: string) => void;
  household: Household;
}) {
  const { data: week, error, reload } = useLoad(() => api<Week>(`/weeks/${monday}`), monday);
  const [busy, run] = useBusy();
  const [moving, setMoving] = useState<string | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const [offFor, setOffFor] = useState<string | null>(null);

  const change: Change = (work) =>
    run(async () => {
      await attempt(work);
      await reload();
    });
  const fill = async () => {
    const filled = await api<Week>(`/weeks/${monday}/generate`, 'POST');
    if (filled.days.some((day) => !day.meal)) toast('Some days are still empty. Add more recipes to fill them.');
  };
  const swap = (dateA: string, dateB: string) => {
    setMoving(null);
    if (dateA !== dateB) void change(() => api('/meals/swap', 'POST', { dateA, dateB }));
  };

  return (
    <>
      <h1>Plan</h1>
      <WeekNav
        monday={monday}
        onChange={(next) => {
          setMoving(null);
          onWeek(next);
        }}
      />
      {error && week && <p className="notice" role="alert">{error}</p>}
      {!week ? (
        <Pending error={error} retry={reload} />
      ) : (
        <>
          {week.days.some((day) => !day.meal) && (
            <button className="primary wide" disabled={busy} onClick={() => void change(fill)}>
              Fill empty days
            </button>
          )}
          {week.days.every((day) => !day.meal) && (
            <p className="muted">Nothing planned yet. Fill the week, or choose a recipe for a day.</p>
          )}
          {moving && (
            <div className="notice row spread">
              <span>Tap a day to swap with {weekday(moving)}.</span>
              <button onClick={() => setMoving(null)}>Cancel</button>
            </div>
          )}
          <ul className="days" aria-busy={busy}>
            {week.days.map((day) => (
              <DayCard
                key={day.date}
                day={day}
                defaultServings={household.defaultServings}
                moving={moving}
                busy={busy}
                change={change}
                onMove={() => setMoving(day.date)}
                onSwap={swap}
                onPick={() => setPicking(day.date)}
                onOff={() => setOffFor(day.date)}
              />
            ))}
          </ul>
        </>
      )}
      {picking && (
        <RecipePicker
          title={`Recipe for ${weekday(picking)}`}
          onClose={() => setPicking(null)}
          onPick={(recipe: Recipe) => {
            setPicking(null);
            void change(() => api(`/meals/${picking}`, 'PUT', { recipeId: recipe.id }));
          }}
        />
      )}
      {offFor && (
        <OffDialog
          date={offFor}
          onClose={() => setOffFor(null)}
          onChoose={(offReason) => {
            setOffFor(null);
            void change(() => api(`/meals/${offFor}`, 'PUT', { offReason }));
          }}
        />
      )}
    </>
  );
}

function DayCard({
  day: { date, meal },
  defaultServings,
  moving,
  busy,
  change,
  onMove,
  onSwap,
  onPick,
  onOff,
}: {
  day: Day;
  defaultServings: number;
  moving: string | null;
  busy: boolean;
  change: Change;
  onMove: () => void;
  onSwap: (dateA: string, dateB: string) => void;
  onPick: () => void;
  onOff: () => void;
}) {
  const [over, setOver] = useState(false);
  const recipe = meal?.recipe;
  const put = (body: object) => void change(() => api(`/meals/${date}`, 'PUT', body));
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const from = event.dataTransfer.getData('text/cumin-date');
    if (from) onSwap(from, date);
  };

  return (
    <li
      className={`card day${date === today() ? ' today' : ''}${over ? ' over' : ''}${meal?.status === 'made' ? ' done' : ''}`}
      draggable={Boolean(meal)}
      onDragStart={(event) => event.dataTransfer.setData('text/cumin-date', date)}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <div className="row spread">
        <h2>
          {weekday(date)} <span className="muted">{shortDate(date)}</span>
        </h2>
        {meal && recipe && <span className={`badge ${meal.status}`}>{meal.status === 'deferred' ? 'Skipped' : label(meal.status)}</span>}
      </div>
      {recipe ? (
        <>
          <a className="dish" href={`#recipes/${recipe.id}`} draggable={false}>
            {recipe.name}
          </a>
          <p className="muted">
            {tagSummary(recipe)}
            {recipe.rating && (
              <span className="stars" aria-label={`Rated ${recipe.rating} of 5`}>
                {' '}
                {'★'.repeat(recipe.rating)}
              </span>
            )}
          </p>
          {!recipe.completeMeal && <span className="badge warn">Needs a veggie side</span>}
        </>
      ) : (
        <p className={meal ? 'dish' : 'muted'}>{meal?.offReason ?? 'Nothing planned'}</p>
      )}
      {moving ? (
        <button className="primary wide" disabled={moving === date} onClick={() => onSwap(moving, date)}>
          {moving === date ? 'Moving this one' : 'Swap here'}
        </button>
      ) : (
        <div className="actions">
          {!meal && (
            <>
              <button disabled={busy} onClick={onPick}>
                Choose recipe
              </button>
              <button className="quiet" disabled={busy} onClick={onOff}>
                Not cooking
              </button>
            </>
          )}
          {recipe && meal.status === 'planned' && (
            <>
              <button disabled={busy} onClick={() => put({ status: 'made' })}>
                Made it
              </button>
              <button disabled={busy} onClick={() => void change(() => api(`/meals/${date}/repick`, 'POST'))}>
                Suggest another
              </button>
            </>
          )}
          {recipe && meal.status !== 'planned' && (
            <button disabled={busy} onClick={() => put({ status: 'planned' })}>
              {meal.status === 'made' ? 'Not made yet' : 'Undo skip'}
            </button>
          )}
          {meal && (
            <More meal={meal} defaultServings={defaultServings} put={put}>
              {recipe && meal.status === 'planned' && <button onClick={() => put({ status: 'deferred' })}>Skip for now</button>}
              <button onClick={onMove}>Move to another day</button>
              <button onClick={onPick}>Choose recipe</button>
              <button onClick={onOff}>Not cooking</button>
              <button className="danger" onClick={() => void change(() => api(`/meals/${date}`, 'DELETE'))}>
                Clear day
              </button>
            </More>
          )}
        </div>
      )}
      {recipe && meal.status === 'deferred' && <UseUp date={date} recipeName={recipe.name} change={change} />}
    </li>
  );
}

function More({
  meal,
  defaultServings,
  put,
  children,
}: {
  meal: Meal;
  defaultServings: number;
  put: (body: object) => void;
  children: React.ReactNode;
}) {
  return (
    <details>
      <summary>More</summary>
      <div
        className="menu"
        onClick={(event) => {
          if (event.target instanceof HTMLButtonElement) event.currentTarget.closest('details')!.open = false;
        }}
      >
        {children}
        {meal.recipe && (
          <label>
            Cooking for
            <select value={meal.headcount ?? ''} onChange={(event) => put({ headcount: event.target.value ? Number(event.target.value) : null })}>
              <option value="">Usual ({defaultServings})</option>
              {Array.from({ length: Math.max(12, meal.headcount ?? 0) }, (_, index) => index + 1).map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </details>
  );
}

function OffDialog({ date, onChoose, onClose }: { date: string; onChoose: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal title={`Not cooking ${weekday(date)}`} onClose={onClose}>
      <div className="chips">
        {OFF_REASONS.map((option) => (
          <button key={option} className="chip" onClick={() => onChoose(option)}>
            {option}
          </button>
        ))}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (reason.trim()) onChoose(reason.trim());
        }}
      >
        <label>
          Another reason
          <input value={reason} maxLength={200} required onChange={(event) => setReason(event.target.value)} />
        </label>
        <button className="primary">Save</button>
      </form>
    </Modal>
  );
}

function describe(option: UseUpOption, date: string, recipeName: string, names: Map<number, string>): string {
  if (option.type === 'move') return `Cook ${recipeName} on ${weekday(option.date)} instead`;
  if (option.type === 'replace') {
    return `Cook ${recipeName} on ${weekday(option.date)}, and push ${names.get(option.displacedRecipeId) ?? 'that meal'} to next week`;
  }
  if (option.type === 'recipe') {
    return `Make ${names.get(option.recipeId) ?? 'another recipe'} ${option.date === date ? 'that day' : `on ${weekday(option.date)}`}`;
  }
  return 'Leave the plan and use what you can next week';
}

function UseUp({ date, recipeName, change }: { date: string; recipeName: string; change: Change }) {
  const { data, error, reload } = useLoad(async () => {
    try {
      const [{ options }, { recipes }] = await Promise.all([
        api<{ options: UseUpOption[] }>(`/meals/${date}/use-up`),
        api<{ recipes: Recipe[] }>('/recipes'),
      ]);
      return { options, names: new Map(recipes.map((recipe) => [recipe.id, recipe.name])) };
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'week_not_shopped') return { options: null, names: new Map<number, string>() };
      throw failure;
    }
  }, `${date}:${recipeName}`);

  return (
    <section className="use-up">
      <h3>Use what you bought</h3>
      {!data && <Pending error={error} retry={reload} />}
      {data?.options === null && <p className="muted">Suggestions appear once this week's shopping is marked done on the Grocery tab.</p>}
      {data?.options?.length === 0 && <p className="muted">Nothing to rescue.</p>}
      <ul className="list">
        {data?.options?.map((option, index) => (
          <li key={index} className="option">
            <p>
              <strong>{describe(option, date, recipeName, data.names)}</strong>
            </p>
            <p className="muted">
              {option.orphans.length ? `Left unused: ${option.orphans.map((item) => item.name).join(', ')}` : 'Nothing goes to waste'}
              {option.extraIngredients.length > 0 && `. Also need: ${option.extraIngredients.join(', ')}`}
            </p>
            <button
              onClick={() =>
                void change(async () => {
                  await api(`/meals/${date}/use-up/apply`, 'POST', {
                    type: option.type,
                    ...('date' in option && { date: option.date }),
                    ...(option.type === 'recipe' && { recipeId: option.recipeId }),
                  });
                  await reload();
                })
              }
            >
              Do this
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
