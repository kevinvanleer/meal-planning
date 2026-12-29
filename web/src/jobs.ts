export type JobState<T> = { since: number | null; note: string; result: T | null; error: string | null };

type RunOptions<T> = {
  note?: string;
  describe: (failure: unknown) => string;
  settled: (state: JobState<T>, watched: boolean) => void;
};

export type Candidate = { title: string; url: string; summary: string; course: 'main' | 'side' };

export type BuildResult = { offer: true } | { offer: false; recipes: number; planned: boolean };

export function createJob<T>() {
  const idle: JobState<T> = { since: null, note: '', result: null, error: null };
  const listeners = new Set<() => void>();
  let state = idle;
  let generation = 0;
  let watched = false;
  const set = (next: JobState<T>) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    watch() {
      watched = true;
      return () => {
        watched = false;
      };
    },
    reset() {
      generation += 1;
      set(idle);
    },
    progress(note: string) {
      set({ ...state, note });
    },
    async run(work: (alive: () => boolean) => Promise<T>, { note = '', describe, settled }: RunOptions<T>) {
      if (state.since !== null) return;
      const mine = generation;
      set({ ...state, since: Date.now(), note, error: null });
      let next: JobState<T>;
      try {
        next = { ...idle, result: await work(() => mine === generation) };
      } catch (failure) {
        next = { ...idle, result: state.result, error: describe(failure) };
      }
      if (mine !== generation) return;
      set(next);
      settled(next, watched);
    },
  };
}

export type Job<T> = ReturnType<typeof createJob<T>>;

export const addJob = createJob<number>();
export const suggestJob = createJob<{ candidates: Candidate[]; empty: boolean }>();
export const buildJob = createJob<BuildResult>();

const importJobs = new Map<string, Job<number>>();

export function importJob(url: string): Job<number> {
  const job = importJobs.get(url) ?? createJob<number>();
  importJobs.set(url, job);
  return job;
}

const draftJobs = new Map<string, Job<number>>();

export function draftJob(origin: string): Job<number> {
  const job = draftJobs.get(origin) ?? createJob<number>();
  draftJobs.set(origin, job);
  return job;
}

export type DraftContent = {
  id: number;
  version: string;
  note: string | null;
  amendmentsLeft: number;
  recipe: { name: string; servings: number | null; ingredientLines: string[]; instructions: string; prepSteps: string[]; tips: string[] };
};

export type DraftResult = { draft: DraftContent } | { saved: number } | { changed: string };

const draftWork = new Map<number, Job<DraftResult>>();

export function draftWorkJob(draftId: number): Job<DraftResult> {
  const job = draftWork.get(draftId) ?? createJob<DraftResult>();
  draftWork.set(draftId, job);
  return job;
}

const editWrites = new Map<number, Job<true>>();

export function editJob(recipeId: number): Job<true> {
  const job = editWrites.get(recipeId) ?? createJob<true>();
  editWrites.set(recipeId, job);
  return job;
}

const slotWrites = new Map<string, Job<true>>();

export function slotJob(key: string): Job<true> {
  const job = slotWrites.get(key) ?? createJob<true>();
  slotWrites.set(key, job);
  return job;
}

const planListeners = new Set<() => void>();

export function onPlanChanged(listener: () => void) {
  planListeners.add(listener);
  return () => void planListeners.delete(listener);
}

export function planChanged(): void {
  for (const key of shared.keys()) {
    if (key.startsWith('week:')) shared.delete(key);
  }
  for (const listener of planListeners) listener();
}

export const draftNotes = new Map<number, { version: string; note: string | null; asked: string }>();
export const wishes = new Map<string, string>();

const recipeListeners = new Set<() => void>();

export function onRecipesChanged(listener: () => void) {
  recipeListeners.add(listener);
  return () => void recipeListeners.delete(listener);
}

export function recipesChanged(): void {
  for (const listener of recipeListeners) listener();
}

type Shared = { since: number; work: Promise<unknown> };

const shared = new Map<string, Shared>();

export function share<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = shared.get(key);
  if (running) return running.work as Promise<T>;
  const entry: Shared = { since: Date.now(), work: Promise.resolve() };
  entry.work = work().finally(() => {
    if (shared.get(key) === entry) shared.delete(key);
  });
  shared.set(key, entry);
  return entry.work as Promise<T>;
}

export const sharedSince = (key: string) => shared.get(key)?.since ?? null;

export const forget = (key: string) => void shared.delete(key);

let readAhead: string | null = null;

export async function planAhead(weeks: string[], read: (monday: string) => Promise<unknown>): Promise<void> {
  const key = weeks.join();
  if (readAhead === key) return;
  readAhead = key;
  for (const monday of weeks) {
    if (readAhead !== key) return;
    await share(`week:${monday}`, () => read(monday)).catch(() => {
      if (readAhead === key) readAhead = null;
    });
  }
}

export function resetJobs(): void {
  readAhead = null;
  shared.clear();
  addJob.reset();
  suggestJob.reset();
  buildJob.reset();
  for (const job of importJobs.values()) job.reset();
  importJobs.clear();
  for (const job of draftJobs.values()) job.reset();
  draftJobs.clear();
  draftNotes.clear();
  for (const job of draftWork.values()) job.reset();
  draftWork.clear();
  for (const job of slotWrites.values()) job.reset();
  slotWrites.clear();
  for (const job of editWrites.values()) job.reset();
  editWrites.clear();
  wishes.clear();
}
