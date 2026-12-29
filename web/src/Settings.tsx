import { useEffect, useState, useSyncExternalStore } from 'react';
import { Admin } from './Admin.tsx';
import { api, errorMessage } from './api.ts';
import { authEnabled } from './auth.ts';
import { CUISINES, label, MEAL_TYPES, METHODS, OFF_REASONS, PROVIDES, weekdayName } from './format.ts';
import { Choices } from './Interview.tsx';
import { repeatOptions, repeatWeeksOf } from './interview.ts';
import { emptyMember, MemberCard, MemberFields } from './Members.tsx';
import { onPlanChanged, planChanged, slotJob } from './jobs.ts';
import { RecipePicker } from './RecipePicker.tsx';
import { attempt, toast } from './toast.ts';
import type { Account, Household, MealType, Recipe, TemplateDay } from './types.ts';
import { Chips, goTo, openPage, Pending, useBusy, useLoad, useReturn } from './ui.tsx';

export function Settings({ account, reload, onSignOut }: { account: Account; reload: () => unknown; onSignOut: () => void }) {
  const change = async (work: () => Promise<unknown>) => {
    const saved = await attempt(work);
    await reload();
    return saved;
  };
  return (
    <>
      <h1>Settings</h1>
      <p>
        <a href="/guide.html">How to use Cumin</a>
      </p>
      <HouseholdForm household={account.household!} change={change} />
      <section>
        <h2>People</h2>
        {account.members.map((member) => (
          <MemberCard
            key={member.id}
            member={member}
            save={(draft) => void change(() => api(`/members/${member.id}`, 'PATCH', draft))}
            remove={() => {
              if (window.confirm(`Remove ${member.name}?`)) void change(() => api(`/members/${member.id}`, 'DELETE'));
            }}
          />
        ))}
        <NewMember add={(draft) => change(() => api('/members', 'POST', draft))} />
      </section>
      <Repeats household={account.household!} change={change} />
      <Tastes household={account.household!} change={change} />
      <Template mealTypes={account.household!.mealTypes} />
      <Pantry />
      <Invites ownEmail={account.user.email} />
      {authEnabled ? (
        <>
          <p className="muted">Signed in as {account.user.email}</p>
          <button className="wide" onClick={onSignOut}>
            Sign out
          </button>
        </>
      ) : (
        <p className="muted">Local development: signed in as {account.user.email}</p>
      )}
      {account.admin && <Admin ownHouseholdId={account.household!.id} />}
    </>
  );
}

type Change = (work: () => Promise<unknown>) => Promise<boolean>;

function HouseholdForm({ household, change }: { household: Household; change: Change }) {
  const [name, setName] = useState(household.name);
  const [servings, setServings] = useState(household.defaultServings);
  const [mealTypes, setMealTypes] = useState(household.mealTypes);
  const [components, setComponents] = useState(household.mealComponents);
  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        void change(() => api('/household', 'PATCH', { name: name.trim(), defaultServings: servings, mealTypes, mealComponents: components }));
      }}
    >
      <h2>Household</h2>
      <label>
        Name
        <input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Servings per meal
        <input type="number" min={1} max={50} required value={servings} onChange={(event) => setServings(Number(event.target.value))} />
      </label>
      <fieldset>
        <legend>Meals to plan</legend>
        {MEAL_TYPES.map((mealType) => (
          <label key={mealType} className="toggle">
            <input
              type="checkbox"
              checked={mealTypes.includes(mealType)}
              disabled={mealTypes.length === 1 && mealTypes[0] === mealType}
              onChange={(event) =>
                setMealTypes(
                  MEAL_TYPES.filter((option) => (option === mealType ? event.target.checked : mealTypes.includes(option))),
                )
              }
            />
            {label(mealType)}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>A meal should include</legend>
        <div className="row">
          {PROVIDES.map((component) => (
            <label key={component} className="toggle">
              <input
                type="checkbox"
                checked={components.includes(component)}
                disabled={components.length === 1 && components[0] === component}
                onChange={(event) =>
                  setComponents(
                    PROVIDES.filter((option) => (option === component ? event.target.checked : components.includes(option))),
                  )
                }
              />
              {component === 'veg' ? 'Vegetable' : label(component)}
            </label>
          ))}
        </div>
        <small>Cumin fills gaps with sides. Turn off Carb for low-carb plans.</small>
      </fieldset>
      <button>Save</button>
    </form>
  );
}

function Repeats({ household, change }: { household: Household; change: Change }) {
  const weeks = repeatWeeksOf(household.preferences);
  return (
    <section className="card">
      <h2>How soon can a dinner come back?</h2>
      <Choices
        options={repeatOptions(weeks)}
        value={weeks}
        onChange={(repeatWeeks) =>
          void change(() => api('/household', 'PATCH', { preferences: { ...household.preferences, repeatWeeks } }))
        }
      />
    </section>
  );
}

function NewMember({ add }: { add: (draft: typeof emptyMember) => Promise<boolean> }) {
  const [draft, setDraft] = useState(emptyMember);
  return (
    <details className="card">
      <summary>Add a person</summary>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (await add(draft)) setDraft(emptyMember);
        }}
      >
        <MemberFields member={draft} onChange={setDraft} />
        <button className="primary">Add</button>
      </form>
    </details>
  );
}

function Tastes({ household, change }: { household: Household; change: Change }) {
  const [taste, setTaste] = useState(household.tasteText ?? '');
  const options = [...new Set([...CUISINES, ...household.cuisines])];
  return (
    <section className="card">
      <h2>Tastes</h2>
      <Chips
        options={options}
        selected={household.cuisines}
        format={label}
        onChange={(cuisines) => void change(() => api('/household', 'PATCH', { cuisines }))}
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void change(() => api('/household', 'PATCH', { tasteText: taste.trim() || null }));
        }}
      >
        <label>
          What do you like to eat?
          <textarea rows={3} maxLength={2000} value={taste} onChange={(event) => setTaste(event.target.value)} />
        </label>
        <button>Save tastes</button>
      </form>
    </section>
  );
}

function Template({ mealTypes }: { mealTypes: MealType[] }) {
  const { data, error, reload } = useLoad(async () => {
    const [templates, { recipes }] = await Promise.all([
      Promise.all(mealTypes.map((mealType) => api<{ days: TemplateDay[] }>(`/template?mealType=${mealType}`))),
      api<{ recipes: Recipe[] }>('/recipes'),
    ]);
    return { days: templates.flatMap(({ days }) => days), recipes };
  }, `template:${mealTypes.join()}`);
  const pick = ({ weekday, mealType }: TemplateDay) =>
    openPage(`settings/template/${weekday}/${mealType}`, 'settings/template', `#template-${weekday}-${mealType}`);
  useEffect(() => onPlanChanged(() => void reload()), [reload]);
  useReturn('settings/template', data !== undefined);
  const [busy, run] = useBusy();
  const labelled = mealTypes.length > 1;
  const save = ({ weekday, mealType }: TemplateDay, body: object) =>
    run(async () => {
      await attempt(() => api(`/template/${weekday}?mealType=${mealType}`, 'PUT', body));
      await reload();
    });

  const tagOptions = () => {
    const found = data!.recipes.flatMap((recipe) => recipe.tags);
    return (
      [
        ['cuisine', CUISINES],
        ['method', METHODS],
        ['protein', []],
      ] as const
    ).flatMap(([kind, base]) =>
      [...new Set([...base, ...found.filter((tag) => tag.kind === kind).map((tag) => tag.value)])].map(
        (value) => `${kind}:${value}`,
      ),
    );
  };

  const choose = (day: TemplateDay, value: string) => {
    if (value === 'free') void save(day, { kind: 'free' });
    else if (value === 'off') void save(day, { kind: 'off', offReason: OFF_REASONS[0] });
    else if (value === 'recipe') pick(day);
    else {
      const [tagKind, tagValue] = value.split(':');
      void save(day, { kind: 'tag', tagKind, tagValue });
    }
  };

  return (
    <section className="card">
      <h2>Week template</h2>
      <p className="muted">Applied when you fill empty days.</p>
      {!data ? (
        <Pending error={error} retry={reload} />
      ) : (
        data.days.map((day) => {
          const pinned = data.recipes.find((recipe) => recipe.id === day.recipeId);
          const value = day.kind === 'tag' ? `${day.tagKind}:${day.tagValue}` : day.kind;
          const options = tagOptions();
          return (
            <div key={`${day.mealType}:${day.weekday}`} className="template-day">
              {labelled && day.weekday === 0 && <h3>{label(day.mealType)}</h3>}
              <label>
                {weekdayName(day.weekday)}
                <select id={`template-${day.weekday}-${day.mealType}`} value={value} disabled={busy} onChange={(event) => choose(day, event.target.value)}>
                  <option value="free">Anything</option>
                  <option value="recipe">{pinned ? pinned.name : 'A specific recipe…'}</option>
                  <option value="off">Not cooking</option>
                  <optgroup label="A kind of meal">
                    {(day.kind === 'tag' && !options.includes(value) ? [value, ...options] : options).map((option) => (
                      <option key={option} value={option}>
                        {option.split(':').map(label).join(': ')}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
              {day.kind === 'recipe' && (
                <button className="link" onClick={() => pick(day)}>
                  Change recipe
                </button>
              )}
              {day.kind === 'off' && (
                <label>
                  Reason
                  <input
                    key={day.offReason}
                    defaultValue={day.offReason ?? ''}
                    maxLength={200}
                    list="off-reasons"
                    onBlur={(event) => {
                      const offReason = event.target.value.trim() || null;
                      if (offReason !== day.offReason) void save(day, { kind: 'off', offReason });
                    }}
                  />
                </label>
              )}
            </div>
          );
        })
      )}
      <datalist id="off-reasons">
        {OFF_REASONS.map((reason) => (
          <option key={reason} value={reason} />
        ))}
      </datalist>
    </section>
  );
}

export function TemplatePick({ weekday, mealType, mealTypes }: { weekday: number; mealType: MealType; mealTypes: MealType[] }) {
  const job = slotJob(`template:${weekday}:${mealType}`);
  const busy = useSyncExternalStore(job.subscribe, job.get).since !== null;
  useEffect(() => job.watch(), [job]);
  const pin = (recipeId: number) =>
    void job.run(
      async () => {
        try {
          await api(`/template/${weekday}?mealType=${mealType}`, 'PUT', { kind: 'recipe', recipeId });
          return true;
        } finally {
          planChanged();
        }
      },
      {
        describe: errorMessage,
        settled: ({ error }, watched) => {
          job.reset();
          if (error) toast(error);
          else if (watched) goTo('settings');
        },
      },
    );
  return (
    <RecipePicker
      title={`Every ${weekdayName(weekday)}${mealTypes.length > 1 ? ` ${mealType}` : ''}`}
      back="settings"
      disabled={busy}
      mealType={mealType}
      onPick={(recipe) => pin(recipe.id)}
    />
  );
}

function Pantry() {
  const { data, error, reload } = useLoad(
    () => api<{ staples: { ingredientId: number; name: string }[] }>('/pantry'),
    'pantry',
  );
  return (
    <section className="card">
      <h2>Pantry staples</h2>
      <p className="muted">Never added to the grocery list. To add one, open Grocery, tap Edit items, then "Always have it".</p>
      {!data && <Pending error={error} retry={reload} />}
      <ul className="list">
        {data?.staples.map((staple) => (
          <li key={staple.ingredientId} className="row spread">
            <span>{staple.name}</span>
            <button
              className="quiet"
              aria-label={`Remove ${staple.name} from staples`}
              onClick={async () => {
                await attempt(() => api(`/pantry/${staple.ingredientId}`, 'DELETE'));
                await reload();
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Invites({ ownEmail }: { ownEmail: string }) {
  const { data, error, reload } = useLoad(
    () => api<{ invites: { email: string; accepted: boolean }[] }>('/invites'),
    'invites',
  );
  const [email, setEmail] = useState('');
  const change = async (work: () => Promise<unknown>) => {
    const saved = await attempt(work);
    await reload();
    return saved;
  };
  return (
    <section className="card">
      <h2>Invite to this household</h2>
      {!data && <Pending error={error} retry={reload} />}
      {data?.invites.length === 0 && <p className="muted">Invite someone to share the plan and grocery list.</p>}
      <ul className="list">
        {data?.invites.map((invite) => (
          <li key={invite.email} className="row spread">
            <span className="email">
              {invite.email}
              <small className="muted">{invite.accepted ? 'Joined' : 'Invited'}</small>
            </span>
            {invite.email !== ownEmail && (
              <button
                className="quiet"
                aria-label={`Remove invite for ${invite.email}`}
                onClick={() => {
                  if (!window.confirm(`Remove ${invite.email}? They lose access to this household.`)) return;
                  void change(() => api(`/invites/${encodeURIComponent(invite.email)}`, 'DELETE'));
                }}
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (await change(() => api('/invites', 'POST', { email }))) setEmail('');
        }}
      >
        <label>
          Email
          <input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <button>Invite</button>
      </form>
    </section>
  );
}
