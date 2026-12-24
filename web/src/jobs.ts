export type JobState<T> = { since: number | null; note: string; result: T | null; error: string | null };

type RunOptions<T> = {
  note?: string;
  describe: (failure: unknown) => string;
  settled: (state: JobState<T>, watched: boolean) => void;
};

export type Candidate = { title: string; url: string; summary: string; course: 'main' | 'side' };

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
    async run(work: () => Promise<T>, { note = '', describe, settled }: RunOptions<T>) {
      if (state.since !== null) return;
      const mine = generation;
      set({ ...state, since: Date.now(), note, error: null });
      let next: JobState<T>;
      try {
        next = { ...idle, result: await work() };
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

const importJobs = new Map<string, Job<number>>();

export function importJob(url: string): Job<number> {
  const job = importJobs.get(url) ?? createJob<number>();
  importJobs.set(url, job);
  return job;
}

const recipeListeners = new Set<() => void>();

export function onRecipesChanged(listener: () => void) {
  recipeListeners.add(listener);
  return () => void recipeListeners.delete(listener);
}

export function recipesChanged(): void {
  for (const listener of recipeListeners) listener();
}

export function resetJobs(): void {
  addJob.reset();
  suggestJob.reset();
  for (const job of importJobs.values()) job.reset();
  importJobs.clear();
}
