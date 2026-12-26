import { useEffect, useSyncExternalStore } from 'react';
import { api, errorMessage } from './api.ts';
import { mondayOf, today } from './format.ts';
import { householdPayload, memberChanges, nightMealTypes, servings, starterProgress, templateChanges } from './interview.ts';
import type { Answers, StarterStep } from './interview.ts';
import { buildJob, recipesChanged } from './jobs.ts';
import type { BuildResult } from './jobs.ts';
import { markBuilt, readPending, writePending } from './pending.ts';
import type { Pending } from './pending.ts';
import { toast } from './toast.ts';
import type { Account, Member, TemplateDay } from './types.ts';
import { Waiting } from './ui.tsx';

const MAX_STEPS = 40;
const MAX_WAITS = 120;
const WAIT_MS = 5000;
const FEW_RECIPES = 5;
const SAVING = 'Saving your answers…';
const FINDING = 'Writing and choosing recipes for your family…';

async function save(answers: Answers, retake: boolean) {
  let { household } = await api<Account>('/me');
  household ??= (
    await api<Account>('/household', 'POST', { name: answers.name.trim(), defaultServings: servings(answers) })
  ).household!;
  const { members } = await api<{ members: Member[] }>('/members');
  const { create, update, remove } = memberChanges(members, answers, retake);
  for (const person of create) await api('/members', 'POST', person);
  for (const { id, ...person } of update) await api(`/members/${id}`, 'PATCH', person);
  for (const id of remove) await api(`/members/${id}`, 'DELETE');
  await api('/household', 'PATCH', householdPayload(answers, household.defaultServings));
  for (const mealType of nightMealTypes(answers.mealTypes)) {
    const { days } = await api<{ days: TemplateDay[] }>(`/template?mealType=${mealType}`);
    for (const { path, body } of templateChanges(days, answers.nights, mealType)) await api(path, 'PUT', body);
  }
}

async function fill(alive: () => boolean): Promise<BuildResult> {
  buildJob.progress(FINDING);
  let recipes = 0;
  for (let count = 0, waits = 0; count < MAX_STEPS && waits < MAX_WAITS && alive(); ) {
    const step = await api<StarterStep>('/starter', 'POST', {});
    recipes = step.mains + step.sides;
    if (!alive() || step.done) break;
    buildJob.progress(starterProgress(step));
    if (step.added > 0) count += 1;
    else {
      waits += 1;
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    }
  }
  if (!alive()) return { offer: false, recipes, planned: false };
  buildJob.progress('Planning your week…');
  const planned = await api(`/weeks/${mondayOf(today())}/generate`, 'POST').then(
    () => true,
    () => false,
  );
  return { offer: false, recipes, planned };
}

function start(pending: Pending) {
  return buildJob.run(
    async (alive) => {
      if (pending.stage === 'save') {
        await save(pending.answers!, pending.retake);
        if (!alive()) return { offer: true };
        writePending({ ...pending, stage: pending.retake ? 'offer' : 'fill' });
        if (pending.retake) return { offer: true };
      }
      return fill(alive);
    },
    { note: pending.stage === 'save' ? SAVING : FINDING, describe: errorMessage, settled: () => recipesChanged() },
  );
}

export function Build({
  pending,
  onStage,
  onDone,
}: {
  pending: Pending;
  onStage: (pending: Pending) => void;
  onDone: () => Promise<unknown>;
}) {
  const { since, note, result, error } = useSyncExternalStore(buildJob.subscribe, buildJob.get);
  const offering = pending.stage === 'offer' || (result?.offer ?? false);
  const filled = result && !result.offer ? result : null;
  const enough = filled !== null && filled.recipes >= FEW_RECIPES && filled.planned;

  const finish = async () => {
    const { household } = await api<Account>('/me').catch(() => ({ household: null }));
    if (household) markBuilt(household.id);
    buildJob.reset();
    window.location.hash = 'plan';
    await onDone();
  };

  useEffect(() => {
    const state = buildJob.get();
    if (pending.stage !== 'offer' && !state.result && !state.error) void start(pending);
  }, [pending]);

  useEffect(() => {
    if (!enough) return;
    toast('Your week is planned. Swap anything you like.');
    void finish();
  }, [enough]);

  const addMore = () => {
    const next: Pending = { ...pending, stage: 'fill' };
    writePending(next);
    buildJob.reset();
    onStage(next);
  };

  return (
    <main className="interview">
      {since !== null ? (
        <>
          <h1>Getting things ready</h1>
          <div aria-live="polite">
            <Waiting since={since}>{note}</Waiting>
          </div>
          <p className="muted">This can take a few minutes. It carries on if you reload.</p>
        </>
      ) : error ? (
        <div className="stack">
          <h1>That didn't finish</h1>
          <p role="alert">{error}</p>
          <button className="primary" onClick={() => void start(readPending() ?? pending)}>
            Try again
          </button>
          <button onClick={() => void finish()}>Open Cumin anyway</button>
        </div>
      ) : offering ? (
        <div className="stack">
          <h1>Saved. Add more recipes?</h1>
          <p className="muted">Cumin can write and choose new ones that fit your answers. This uses this month's imports.</p>
          <button className="primary" onClick={addMore}>
            Add more recipes
          </button>
          <button onClick={() => void finish()}>Not now</button>
        </div>
      ) : (
        filled &&
        !enough && (
          <div className="stack">
            <h1>{filled.recipes ? `Cumin only has ${filled.recipes} recipe${filled.recipes === 1 ? '' : 's'}` : "Cumin couldn't add any recipes"}</h1>
            <p>
              {filled.planned && filled.recipes > 0 ? 'Your week may have gaps.' : "Your week isn't planned yet."} You can add your own on the Recipes tab.
            </p>
            <button className="primary" onClick={() => void finish()}>
              Open Cumin
            </button>
          </div>
        )
      )}
    </main>
  );
}
