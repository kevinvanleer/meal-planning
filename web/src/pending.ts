import type { Answers } from './interview.ts';

export type Pending = { stage: 'save' | 'offer' | 'fill'; retake: boolean; answers?: Answers };

const PENDING = 'cumin.build';
const BUILT = 'cumin.built';

export const readPending = () => JSON.parse(localStorage.getItem(PENDING) ?? 'null') as Pending | null;
export const writePending = (pending: Pending) => localStorage.setItem(PENDING, JSON.stringify(pending));
export const clearPending = () => localStorage.removeItem(PENDING);
export const wasBuilt = (householdId: number) => localStorage.getItem(BUILT) === String(householdId);
export const markBuilt = (householdId: number) => localStorage.setItem(BUILT, String(householdId));
