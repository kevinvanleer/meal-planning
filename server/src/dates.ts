const DAY_MS = 86_400_000;
const HOURS_BEHIND_UTC = 12;
const HOUR_MS = 3_600_000;

export const clock = { now: () => Date.now() };

function toMillis(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

export function addDays(date: string, days: number): string {
  return new Date(toMillis(date) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toMillis(to) - toMillis(from)) / DAY_MS);
}

export function weekdayIndex(date: string): number {
  return (new Date(toMillis(date)).getUTCDay() + 6) % 7;
}

export function mondayOf(date: string): string {
  return addDays(date, -weekdayIndex(date));
}

export function weekDates(monday: string): string[] {
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

export function today(): string {
  return new Date(clock.now() - HOURS_BEHIND_UTC * HOUR_MS).toISOString().slice(0, 10);
}

export function currentMonday(): string {
  return mondayOf(today());
}
