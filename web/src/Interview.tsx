import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CUISINES, label, MEAL_TYPES, METHODS, PROVIDES, RESTRICTIONS, weekdayName } from './format.ts';
import {
  COMMON_DISLIKES,
  COMMON_FAVORITES,
  EFFORTS,
  emptyPerson,
  PROTEINS,
  repeatOptions,
  VARIETIES,
} from './interview.ts';
import type { Answers, Person } from './interview.ts';
import { Chips } from './ui.tsx';

const RATINGS = [
  ['love', 'Love it'],
  ['fine', 'Fine'],
  ['never', 'Never'],
] as const;

type Update = (change: Partial<Answers>) => void;
type Step = { title: string; optional?: (answers: Answers) => boolean; body: (answers: Answers, update: Update) => ReactNode };

function People({ people, onChange }: { people: Person[]; onChange: (people: Person[]) => void }) {
  return (
    <>
      {people.map((person, index) => {
        const set = (change: Partial<Person>) => onChange(people.map((other, at) => (at === index ? { ...other, ...change } : other)));
        return (
          <fieldset key={index} className="card">
            <legend>Person {index + 1}</legend>
            <label>
              Name
              <input maxLength={200} value={person.name} onChange={(event) => set({ name: event.target.value })} />
            </label>
            <details>
              <summary>{person.restrictions.length ? `Can't eat: ${person.restrictions.map(label).join(', ')}` : 'Anything they can’t eat?'}</summary>
              <Chips options={RESTRICTIONS} selected={person.restrictions} format={label} onChange={(restrictions) => set({ restrictions })} />
            </details>
            <label className="toggle">
              <input type="checkbox" checked={person.usuallyEats} onChange={(event) => set({ usuallyEats: event.target.checked })} />
              Usually eats with us
            </label>
            {people.length > 1 && (
              <button type="button" className="quiet" onClick={() => onChange(people.filter((_, at) => at !== index))}>
                Remove person {index + 1}
              </button>
            )}
          </fieldset>
        );
      })}
      <button type="button" className="wide" onClick={() => onChange([...people, emptyPerson])}>
        Add another person
      </button>
    </>
  );
}

function Collect({
  common,
  selected,
  limit,
  length,
  add,
  onChange,
}: {
  common: string[];
  selected: string[];
  limit: number;
  length: number;
  add: string;
  onChange: (selected: string[]) => void;
}) {
  const [text, setText] = useState('');
  const commit = () => {
    const value = text.trim().toLowerCase();
    if (value && !selected.includes(value) && selected.length < limit) onChange([...selected, value]);
    setText('');
  };
  return (
    <>
      <Chips options={[...new Set([...common, ...selected])]} selected={selected} format={label} onChange={(next) => onChange(next.slice(0, limit))} />
      <form
        className="row nowrap"
        onSubmit={(event) => {
          event.preventDefault();
          commit();
        }}
      >
        <input aria-label={add} placeholder={add} maxLength={length} value={text} onChange={(event) => setText(event.target.value)} onBlur={commit} />
        <button>Add</button>
      </form>
    </>
  );
}

export function Choices<T>({ options, value, onChange }: { options: { value: T; title: string; detail: string }[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="stack">
      {options.map((option) => (
        <button key={option.title} className="choice" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>
          <strong>{option.title}</strong>
          <span>{option.detail}</span>
        </button>
      ))}
    </div>
  );
}

function Picks<T>({ options, selected, title, onChange }: { options: readonly T[]; selected: T[]; title: (option: T) => string; onChange: (selected: T[]) => void }) {
  return (
    <div className="stack">
      {options.map((option) => {
        const on = selected.includes(option);
        return (
          <button
            key={String(option)}
            className="choice"
            aria-pressed={on}
            disabled={on && selected.length === 1}
            onClick={() => onChange(options.filter((other) => (other === option ? !on : selected.includes(other))))}
          >
            <strong>{title(option)}</strong>
          </button>
        );
      })}
    </div>
  );
}

const STEPS: Step[] = [
  {
    title: "Who's eating?",
    body: (answers, update) => (
      <>
        <label>
          Household name
          <input maxLength={200} value={answers.name} onChange={(event) => update({ name: event.target.value })} />
        </label>
        <People people={answers.people} onChange={(people) => update({ people })} />
      </>
    ),
  },
  {
    title: 'Which cuisines do you enjoy?',
    optional: ({ cuisines }) => !cuisines.length,
    body: ({ cuisines }, update) => (
      <Chips options={[...new Set([...CUISINES, ...cuisines])]} selected={cuisines} format={label} onChange={(next) => update({ cuisines: next })} />
    ),
  },
  {
    title: 'How do you feel about these?',
    optional: ({ loved, never }) => !loved.length && !never.length,
    body: ({ loved, never }, update) =>
      PROTEINS.map((protein) => {
        const rating = loved.includes(protein) ? 'love' : never.includes(protein) ? 'never' : 'fine';
        const without = (list: string[]) => list.filter((other) => other !== protein);
        return (
          <div key={protein} className="rate" role="group" aria-label={label(protein)}>
            <strong>{label(protein)}</strong>
            {RATINGS.map(([value, title]) => (
              <button
                key={value}
                className="chip"
                aria-pressed={rating === value}
                onClick={() =>
                  update({
                    loved: value === 'love' ? [...without(loved), protein] : without(loved),
                    never: value === 'never' ? [...without(never), protein] : without(never),
                  })
                }
              >
                {title}
              </button>
            ))}
          </div>
        );
      }),
  },
  {
    title: 'Any foods you never want?',
    optional: ({ dislikes }) => !dislikes.length,
    body: ({ dislikes }, update) => (
      <Collect key="dislikes" common={COMMON_DISLIKES} selected={dislikes} limit={30} length={50} add="Something else" onChange={(next) => update({ dislikes: next })} />
    ),
  },
  {
    title: 'Which dishes do you already love?',
    optional: ({ favorites }) => !favorites.length,
    body: ({ favorites }, update) => (
      <Collect key="favorites" common={COMMON_FAVORITES} selected={favorites} limit={20} length={80} add="Another dish" onChange={(next) => update({ favorites: next })} />
    ),
  },
  {
    title: 'Which meals should Cumin plan?',
    body: ({ mealTypes }, update) => <Picks options={MEAL_TYPES} selected={mealTypes} title={label} onChange={(next) => update({ mealTypes: next })} />,
  },
  {
    title: 'Which nights do you cook?',
    body: ({ nights }, update) => (
      <Picks options={[0, 1, 2, 3, 4, 5, 6]} selected={nights} title={weekdayName} onChange={(next) => update({ nights: next })} />
    ),
  },
  {
    title: 'How much effort on a weeknight?',
    body: ({ effort }, update) => <Choices options={EFFORTS} value={effort} onChange={(next) => update({ effort: next })} />,
  },
  {
    title: 'How soon can a dinner come back?',
    body: ({ repeatWeeks }, update) => (
      <Choices options={repeatOptions(repeatWeeks)} value={repeatWeeks} onChange={(next) => update({ repeatWeeks: next })} />
    ),
  },
  {
    title: 'What do you like to cook with?',
    optional: ({ methods }) => !methods.length,
    body: ({ methods }, update) => <Chips options={METHODS} selected={methods} format={label} onChange={(next) => update({ methods: next })} />,
  },
  {
    title: 'What goes in a meal?',
    body: ({ components }, update) => (
      <Picks
        options={PROVIDES}
        selected={components}
        title={(component) => (component === 'veg' ? 'Vegetable' : label(component))}
        onChange={(next) => update({ components: next })}
      />
    ),
  },
  {
    title: 'How adventurous are you?',
    body: ({ variety }, update) => <Choices options={VARIETIES} value={variety} onChange={(next) => update({ variety: next })} />,
  },
];

export function Interview({
  initial,
  nameRequired,
  onCancel,
  onFinish,
}: {
  initial: Answers;
  nameRequired: boolean;
  onCancel?: () => void;
  onFinish: (answers: Answers) => void;
}) {
  const [answers, setAnswers] = useState(initial);
  const [index, setIndex] = useState(0);
  const step = STEPS[index]!;
  const last = index === STEPS.length - 1;
  const update: Update = (change) => setAnswers((current) => ({ ...current, ...change }));

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [index]);

  return (
    <main className="interview">
      <progress aria-label="Interview progress" value={index + 1} max={STEPS.length} />
      <small>
        {index + 1} of {STEPS.length}
      </small>
      <h1>{step.title}</h1>
      {step.body(answers, update)}
      <footer>
        {index > 0 ? (
          <button onClick={() => setIndex(index - 1)}>Back</button>
        ) : (
          onCancel && <button onClick={onCancel}>Cancel</button>
        )}
        <button
          className="primary"
          disabled={index === 0 && nameRequired && !answers.name.trim()}
          onClick={() => (last ? onFinish(answers) : setIndex(index + 1))}
        >
          {last ? 'Finish' : step.optional?.(answers) ? 'Skip' : 'Next'}
        </button>
      </footer>
    </main>
  );
}
