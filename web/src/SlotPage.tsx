import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, errorMessage } from './api.ts';
import { mondayOf, OFF_REASONS, weekday } from './format.ts';
import { planChanged, share, slotJob } from './jobs.ts';
import { mealPath } from './Plan.tsx';
import type { Slot } from './Plan.tsx';
import { RecipePicker } from './RecipePicker.tsx';
import { toast } from './toast.ts';
import type { Household, Provides, Week } from './types.ts';
import { goTo, Page, Pending, useLoad } from './ui.tsx';

export function SlotPage({
  slot,
  action,
  prefer,
  household,
  onWeek,
}: {
  slot: Slot;
  action: 'side' | 'choose' | 'off';
  prefer?: Provides;
  household: Household;
  onWeek: (monday: string) => void;
}) {
  const monday = mondayOf(slot.date);
  const job = slotJob(`${slot.date}:${slot.mealType}`);
  const busy = useSyncExternalStore(job.subscribe, job.get).since !== null;
  useEffect(() => job.watch(), [job]);
  useEffect(() => onWeek(monday), [monday]);

  const name = `${weekday(slot.date)}${household.mealTypes.length > 1 ? ` ${slot.mealType}` : ''}`;
  const apply = (path: string, method: string, body: object) =>
    void job.run(
      async () => {
        try {
          await api(path, method, body);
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
          else if (watched) goTo('plan');
        },
      },
    );

  if (action === 'off') {
    return <Off title={`Not cooking ${name}`} busy={busy} onChoose={(offReason) => apply(mealPath(slot), 'PUT', { offReason })} />;
  }
  if (action === 'choose') {
    return (
      <RecipePicker
        title={`Recipe for ${name}`}
        back="plan"
        disabled={busy}
        mealType={slot.mealType}
        onPick={(recipe) => apply(mealPath(slot), 'PUT', { recipeId: recipe.id })}
      />
    );
  }
  return <Side slot={slot} title={`Side for ${name}`} prefer={prefer} busy={busy} onPick={(recipeId) => apply(mealPath(slot, '/sides'), 'POST', { recipeId })} />;
}

function Side({
  slot,
  title,
  prefer,
  busy,
  onPick,
}: {
  slot: Slot;
  title: string;
  prefer?: Provides;
  busy: boolean;
  onPick: (recipeId: number) => void;
}) {
  const monday = mondayOf(slot.date);
  const { data, error, reload } = useLoad(() => share(`week:${monday}`, () => api<Week>(`/weeks/${monday}`)), monday);
  if (!data) {
    return (
      <Page title={title} back="plan">
        <Pending error={error} retry={reload} />
      </Page>
    );
  }
  const meal = data.days.find((day) => day.date === slot.date)?.meals.find((other) => other.mealType === slot.mealType);
  return (
    <RecipePicker
      title={title}
      back="plan"
      mealType={slot.mealType}
      course="side"
      exclude={meal?.sides.map((side) => side.id)}
      prefer={prefer}
      disabled={busy}
      onPick={(recipe) => onPick(recipe.id)}
    />
  );
}

function Off({ title, busy, onChoose }: { title: string; busy: boolean; onChoose: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Page title={title} back="plan">
      <div className="chips">
        {OFF_REASONS.map((option) => (
          <button key={option} className="chip" disabled={busy} onClick={() => onChoose(option)}>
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
        <button className="primary" disabled={busy}>
          Save
        </button>
      </form>
    </Page>
  );
}
