import { useEffect, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { api, ApiError } from './api.ts';
import { addDays, isAutoPlanned, label, MEAL_TYPES, mondayOf, needs, OFF_REASONS, plannedWeeks, shortDate, today, weekday } from './format.ts';
import { caloriesLabel, dailyAverage, dayTotal, totalFacts } from './nutrition.ts';
import type { Total } from './nutrition.ts';
import { forget, planAhead, share, sharedSince } from './jobs.ts';
import { RecipePicker, tagSummary } from './RecipePicker.tsx';
import { attempt, toast } from './toast.ts';
import type { Day, Household, Meal, MealType, Provides, Recipe, UseUpOption, Week } from './types.ts';
import { Modal, Pending, PlanningWeek, useBusy, useLoad, Waiting, WeekNav } from './ui.tsx';

type Change = (work: () => Promise<unknown>) => Promise<void>;
type Slot = { date: string; mealType: MealType };

const MAX_SIDES = 4;
const MAX_WEEKS_AHEAD = 8;

const mealPath = ({ date, mealType }: Slot, action = '') => `/meals/${date}${action}?mealType=${mealType}`;

export function Plan({
  monday,
  onWeek,
  household,
}: {
  monday: string;
  onWeek: (monday: string) => void;
  household: Household;
}) {
  const readKey = `week:${monday}`;
  const autoPlanned = isAutoPlanned(monday);
  const fillable = monday > plannedWeeks()[2]! && monday <= addDays(mondayOf(today()), 7 * MAX_WEEKS_AHEAD);
  const { data: week, error, reload } = useLoad(
    () => share(readKey, () => api<Week>(`/weeks/${monday}`)),
    monday,
  );
  const [busy, run] = useBusy();
  const currentShown = week?.weekStart === mondayOf(today());
  useEffect(() => {
    if (currentShown) void planAhead(plannedWeeks().slice(1), (next) => api<Week>(`/weeks/${next}`));
  }, [currentShown]);
  const [moving, setMoving] = useState<Slot | null>(null);
  const [picking, setPicking] = useState<Slot | null>(null);
  const [offFor, setOffFor] = useState<Slot | null>(null);
  const [siding, setSiding] = useState<(Slot & { exclude: number[]; prefer?: Provides }) | null>(null);

  const planned = week?.days.flatMap((day) => day.meals) ?? [];
  const labelled = new Set([...household.mealTypes, ...planned.map((meal) => meal.mealType)]).size > 1;
  const slotName = (slot: Slot) => `${weekday(slot.date)}${labelled ? ` ${slot.mealType}` : ''}`;
  const average = dailyAverage(week?.days.map((day) => day.meals) ?? []);
  const hasOpenSlot = (day: Day) =>
    household.mealTypes.some((mealType) => !day.meals.some((meal) => meal.mealType === mealType));

  const change: Change = (work) =>
    run(async () => {
      await attempt(work);
      forget(readKey);
      await reload();
    });
  const fill = async () => {
    const filled = await api<Week>(`/weeks/${monday}/generate`, 'POST');
    if (filled.days.some(hasOpenSlot)) toast('Some days are still empty. Add more recipes to fill them.');
  };
  const replanKey = `replan:${monday}`;
  const [replanning, setReplanning] = useState(() => sharedSince(replanKey));
  const replan = async () => {
    const work = share(replanKey, () => api<Week>(`/weeks/${monday}/generate`, 'POST'));
    setReplanning(sharedSince(replanKey));
    await change(() => work);
    setReplanning(null);
  };
  useEffect(() => {
    if (sharedSince(replanKey) !== null) void replan();
  }, [replanKey]);
  const clearable = planned.some((meal) => meal.auto && meal.status === 'planned' && meal.date >= today());
  const swap = (from: Slot, to: Slot) => {
    setMoving(null);
    if (from.mealType !== to.mealType || from.date === to.date) return;
    void change(() => api('/meals/swap', 'POST', { dateA: from.date, dateB: to.date, mealType: to.mealType }));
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
        !error && autoPlanned ? (
          <PlanningWeek key={monday} since={sharedSince(readKey) ?? Date.now()} />
        ) : (
          <Pending
            error={error && !navigator.onLine ? "You're offline, and this week hasn't been loaded on this phone, so it can't be planned yet." : error}
            retry={reload}
          />
        )
      ) : (
        <>
          {week.note && <p className="muted">{week.note}</p>}
          {replanning !== null && <Waiting since={replanning}>Cumin is planning your week…</Waiting>}
          {autoPlanned && planned.length === 0 && (
            <p className="muted">
              Nothing planned. Choose a recipe for a night, or <a href="#recipes">add more recipes</a>.
            </p>
          )}
          {!autoPlanned && fillable && week.days.some(hasOpenSlot) && (
            <button className="primary wide" disabled={busy} onClick={() => void change(fill)}>
              Fill empty days
            </button>
          )}
          {moving && (
            <div className="notice row spread">
              <span>Tap a day to swap with {slotName(moving)}.</span>
              <button onClick={() => setMoving(null)}>Cancel</button>
            </div>
          )}
          {average && <small>Average day, per person: {totalFacts(average)}</small>}
          <ul className="days" aria-busy={busy}>
            {week.days
              .filter(({ date, meals }) => meals.length > 0 || !(autoPlanned && date < today()))
              .map(({ date, meals }) => (
              <DayCard key={date} date={date} labelled={labelled} total={dayTotal(meals)}>
                {MEAL_TYPES.filter(
                  (mealType) => household.mealTypes.includes(mealType) || meals.some((meal) => meal.mealType === mealType),
                ).map((mealType) => (
                  <MealCard
                    key={mealType}
                    slot={{ date, mealType }}
                    meal={meals.find((meal) => meal.mealType === mealType) ?? null}
                    labelled={labelled}
                    defaultServings={household.defaultServings}
                    moving={moving}
                    busy={busy}
                    change={change}
                    onMove={() => setMoving({ date, mealType })}
                    onSwap={swap}
                    onPick={() => setPicking({ date, mealType })}
                    onOff={() => setOffFor({ date, mealType })}
                    onAddSide={(exclude, prefer) => setSiding({ date, mealType, exclude, prefer })}
                  />
                ))}
              </DayCard>
            ))}
          </ul>
          {autoPlanned && (
            <div className="stack">
              <button
                className="quiet"
                disabled={busy}
                onClick={() => {
                  if (window.confirm("Plan this week again? Cumin's picks from today are replaced. Meals you chose stay.")) void replan();
                }}
              >
                Plan this week again
              </button>
              {clearable && (
                <button
                  className="quiet"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Clears the meals Cumin picked for this week. Meals you chose stay. You can pick each night yourself or plan the week again.')) {
                      void change(() => api(`/weeks/${monday}/clear`, 'POST'));
                    }
                  }}
                >
                  Clear Cumin's picks
                </button>
              )}
            </div>
          )}
        </>
      )}
      {picking && (
        <RecipePicker
          title={`Recipe for ${slotName(picking)}`}
          mealType={picking.mealType}
          onClose={() => setPicking(null)}
          onPick={(recipe: Recipe) => {
            setPicking(null);
            void change(() => api(mealPath(picking), 'PUT', { recipeId: recipe.id }));
          }}
        />
      )}
      {siding && (
        <RecipePicker
          title={`Side for ${slotName(siding)}`}
          mealType={siding.mealType}
          course="side"
          exclude={siding.exclude}
          prefer={siding.prefer}
          onClose={() => setSiding(null)}
          onPick={(recipe: Recipe) => {
            setSiding(null);
            void change(() => api(mealPath(siding, '/sides'), 'POST', { recipeId: recipe.id }));
          }}
        />
      )}
      {offFor && (
        <OffDialog
          date={offFor.date}
          onClose={() => setOffFor(null)}
          onChoose={(offReason) => {
            setOffFor(null);
            void change(() => api(mealPath(offFor), 'PUT', { offReason }));
          }}
        />
      )}
    </>
  );
}

const dayClass = (date: string) => `card day${date === today() ? ' today' : ''}`;

function DayHeading({ date }: { date: string }) {
  return (
    <h2>
      {weekday(date)} <span className="muted">{shortDate(date)}</span>
    </h2>
  );
}

function PerPerson({ total }: { total: Total | null }) {
  return total && <small>{totalFacts(total)}</small>;
}

function DayCard({
  date,
  labelled,
  total,
  children,
}: {
  date: string;
  labelled: boolean;
  total: Total | null;
  children: ReactNode;
}) {
  if (!labelled) return children;
  return (
    <li className={dayClass(date)}>
      <DayHeading date={date} />
      <PerPerson total={total} />
      {children}
    </li>
  );
}

function MealCard({
  slot,
  meal,
  labelled,
  defaultServings,
  moving,
  busy,
  change,
  onMove,
  onSwap,
  onPick,
  onOff,
  onAddSide,
}: {
  slot: Slot;
  meal: Meal | null;
  labelled: boolean;
  defaultServings: number;
  moving: Slot | null;
  busy: boolean;
  change: Change;
  onMove: () => void;
  onSwap: (from: Slot, to: Slot) => void;
  onPick: () => void;
  onOff: () => void;
  onAddSide: (exclude: number[], prefer?: Provides) => void;
}) {
  const [over, setOver] = useState(false);
  const { date, mealType } = slot;
  const recipe = meal?.recipe;
  const put = (body: object) => void change(() => api(mealPath(slot), 'PUT', body));
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const from = event.dataTransfer.getData('text/cumin-date');
    if (from) onSwap({ date: from, mealType: event.dataTransfer.getData('text/cumin-meal') as MealType }, slot);
  };
  const Card = labelled ? 'section' : 'li';
  const sideIds = meal?.sides.map((side) => side.id) ?? [];
  const roomForSide = sideIds.length < MAX_SIDES;

  return (
    <Card
      className={`${labelled ? 'meal' : dayClass(date)}${over ? ' over' : ''}${meal?.status === 'made' ? ' done' : ''}`}
      draggable={Boolean(meal)}
      onDragStart={(event) => {
        event.dataTransfer.setData('text/cumin-date', date);
        event.dataTransfer.setData('text/cumin-meal', mealType);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <div className="row spread">
        {labelled ? <h3>{label(mealType)}</h3> : <DayHeading date={date} />}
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
          {meal.sides.length > 0 && (
            <ul className="sides">
              {meal.sides.map((side) => (
                <li key={side.id} className="row spread">
                  <a href={`#recipes/${side.id}`} draggable={false}>
                    {side.name}
                    <small>{caloriesLabel(side)}</small>
                  </a>
                  {!moving && (
                    <button
                      className="quiet"
                      disabled={busy}
                      aria-label={`Remove ${side.name}`}
                      onClick={() => void change(() => api(mealPath(slot, `/sides/${side.id}`), 'DELETE'))}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!moving && (
            <div className="row">
              {roomForSide && (
                <button className="quiet add-side" disabled={busy} onClick={() => onAddSide(sideIds)}>
                  Add side
                </button>
              )}
              {meal.missing.length > 0 &&
                (roomForSide ? (
                  <button className="link needs" disabled={busy} onClick={() => onAddSide(sideIds, meal.missing[0])}>
                    {needs(meal.missing)}
                  </button>
                ) : (
                  <small>{needs(meal.missing)}</small>
                ))}
            </div>
          )}
          {!labelled && <PerPerson total={dayTotal([meal])} />}
        </>
      ) : (
        <p className={meal ? 'dish' : 'muted'}>{meal?.offReason ?? 'Nothing planned'}</p>
      )}
      {moving ? (
        moving.mealType === mealType && (
          <button className="primary wide" disabled={moving.date === date} onClick={() => onSwap(moving, slot)}>
            {moving.date === date ? 'Moving this one' : 'Swap here'}
          </button>
        )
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
              <button disabled={busy} onClick={() => void change(() => api(mealPath(slot, '/repick'), 'POST'))}>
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
              <button className="danger" onClick={() => void change(() => api(mealPath(slot), 'DELETE'))}>
                {labelled ? 'Clear meal' : 'Clear day'}
              </button>
            </More>
          )}
        </div>
      )}
      {recipe && meal.status === 'deferred' && <UseUp slot={slot} recipeName={recipe.name} change={change} />}
    </Card>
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
  if (option.type === 'side') {
    return `Add ${names.get(option.recipeId) ?? 'a side'} to ${option.date === date ? 'that meal' : `${weekday(option.date)}'s meal`}`;
  }
  if (option.type === 'move') return `Cook ${recipeName} on ${weekday(option.date)} instead`;
  if (option.type === 'replace') {
    return `Cook ${recipeName} on ${weekday(option.date)}, and push ${names.get(option.displacedRecipeId) ?? 'that meal'} to next week`;
  }
  if (option.type === 'recipe') {
    return `Make ${names.get(option.recipeId) ?? 'another recipe'} ${option.date === date ? 'that day' : `on ${weekday(option.date)}`}`;
  }
  return 'Leave the plan and use what you can next week';
}

function UseUp({ slot, recipeName, change }: { slot: Slot; recipeName: string; change: Change }) {
  const { date } = slot;
  const { data, error, reload } = useLoad(async () => {
    try {
      const [{ options }, { recipes }] = await Promise.all([
        api<{ options: UseUpOption[] }>(mealPath(slot, '/use-up')),
        api<{ recipes: Recipe[] }>('/recipes'),
      ]);
      return { options, names: new Map(recipes.map((recipe) => [recipe.id, recipe.name])) };
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'week_not_shopped') return { options: null, names: new Map<number, string>() };
      throw failure;
    }
  }, `${date}:${slot.mealType}:${recipeName}`);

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
                  await api(mealPath(slot, '/use-up/apply'), 'POST', {
                    type: option.type,
                    ...('date' in option && { date: option.date }),
                    ...('recipeId' in option && { recipeId: option.recipeId }),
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
