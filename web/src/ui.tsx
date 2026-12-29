import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorMessage } from './api.ts';
import { addDays, mondayOf, shortDate, today } from './format.ts';
import { onToast } from './toast.ts';

export function useLoad<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key });
  const latest = useRef(0);
  const loader = useRef(load);
  loader.current = load;

  const reload = useCallback(async () => {
    const run = ++latest.current;
    try {
      const data = await loader.current();
      if (run === latest.current) setState({ key, data });
    } catch (error) {
      if (run === latest.current) {
        setState((previous) => ({ ...(previous.key === key && previous), key, error: errorMessage(error) }));
      }
    }
  }, [key]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const current = state.key === key ? state : { key };
  return { data: current.data, error: current.error, reload };
}

export function Pending({ error, retry }: { error?: string; retry: () => unknown }) {
  if (!error)
    return (
      <p className="muted status">
        <Spinner /> Loading…
      </p>
    );
  return (
    <div className="status" role="alert">
      <p>{error}</p>
      <button onClick={() => void retry()}>Try again</button>
    </div>
  );
}

const SLOW_MS = 1500;

export function Waiting({ since, children }: { since: number; children: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className="notice">
      <Spinner />{' '}
      {children} <span aria-hidden="true">{Math.max(0, Math.round((now - since) / 1000))} s</span>
    </p>
  );
}

export function PlanningWeek({ since }: { since: number }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), Math.max(0, since + SLOW_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [since]);
  if (slow) return <Waiting since={since}>Cumin is planning your week…</Waiting>;
  return (
    <p className="muted status">
      <Spinner /> Loading…
    </p>
  );
}

export function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }, []);
  return [busy, run] as const;
}

const Spinner = () => <span className="spinner" aria-hidden="true" />;

export function goTo(route: string): void {
  window.location.hash = route;
}

export function useMounted() {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

let returnPoint: { from: string; y: number; focus: string[] } | null = null;

export function openPage(route: string, from: string, ...focus: string[]): void {
  returnPoint = { from, y: window.scrollY, focus };
  goTo(route);
}

export function forgetReturn(tab: string): void {
  if (returnPoint && returnPoint.from.split('/')[0] !== tab) returnPoint = null;
}

export function useReturn(from: string, ready: boolean): void {
  useEffect(() => {
    if (!ready || returnPoint?.from !== from) return;
    const { y, focus } = returnPoint;
    returnPoint = null;
    window.scrollTo(0, y);
    const target =
      focus.map((selector) => document.querySelector<HTMLElement>(selector)).find(Boolean) ??
      document.querySelector<HTMLElement>('h1');
    if (!target) return;
    if (!target.matches('a, button, input, select')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }, [from, ready]);
}

export function Page({ title, back, children }: { title: string; back: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <div className="sub-page">
      <a className="back" href={`#${back}`}>
        ‹ Back
      </a>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {children}
    </div>
  );
}

export function WeekNav({ monday, onChange }: { monday: string; onChange: (monday: string) => void }) {
  const current = mondayOf(today());
  return (
    <nav className="week-nav" aria-label="Week">
      <button aria-label="Previous week" onClick={() => onChange(addDays(monday, -7))}>
        ‹
      </button>
      <div>
        <strong>
          {shortDate(monday)} – {shortDate(addDays(monday, 6))}
        </strong>
        {monday === current ? (
          <span className="muted">This week</span>
        ) : (
          <button className="link" onClick={() => onChange(current)}>
            Back to this week
          </button>
        )}
      </div>
      <button aria-label="Next week" onClick={() => onChange(addDays(monday, 7))}>
        ›
      </button>
    </nav>
  );
}

export function Chips({
  options,
  selected,
  onChange,
  format,
}: {
  options: string[];
  selected: string[];
  onChange: (selected: string[]) => void;
  format: (option: string) => string;
}) {
  return (
    <div className="chips">
      {options.map((option) => {
        const on = selected.includes(option);
        return (
          <button
            type="button"
            key={option}
            className="chip"
            aria-pressed={on}
            onClick={() => onChange(on ? selected.filter((value) => value !== option) : [...selected, option])}
          >
            {format(option)}
          </button>
        );
      })}
    </div>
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

export function Toasts() {
  const [message, setMessage] = useState('');
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => onToast(setMessage), []);
  useEffect(() => {
    region.current?.togglePopover?.(false);
    if (message) region.current?.togglePopover?.(true);
  }, [message]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 4000);
    return () => clearTimeout(timer);
  }, [message]);
  return (
    <div ref={region} popover="manual" className="toast-region" role="status">
      {message && <p className="toast">{message}</p>}
    </div>
  );
}
