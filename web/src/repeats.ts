import type { Preferences } from './types.ts';

const REPEATS = [
  { value: 2, title: 'Every couple of weeks', detail: 'We are happy to see favorites often' },
  { value: 4, title: 'About once a month', detail: 'A good rotation' },
  { value: 8, title: 'Rarely', detail: 'Keep repeats far apart' },
];
const DEFAULT_REPEAT_WEEKS = 4;

export const repeatOptions = (current: number) =>
  REPEATS.some((option) => option.value === current)
    ? REPEATS
    : [...REPEATS, { value: current, title: current === 1 ? 'Every week' : `Every ${current} weeks`, detail: 'Your current setting' }];

export const repeatWeeksOf = (preferences: Preferences | undefined) => preferences?.repeatWeeks ?? DEFAULT_REPEAT_WEEKS;
