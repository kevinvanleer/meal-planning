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

export const Spinner = () => <span className="spinner" aria-hidden="true" />;

function isolate(element: HTMLElement): () => void {
  const hidden: HTMLElement[] = [];
  for (let node = element; node !== document.body && node.parentElement; node = node.parentElement) {
    for (const other of node.parentElement.children) {
      if (other !== node && other instanceof HTMLElement && !other.inert && other.getAttribute('role') !== 'status') {
        other.inert = true;
        hidden.push(other);
      }
    }
  }
  return () => hidden.forEach((other) => (other.inert = false));
}

let openPages = 0;
let dropEntry: ReturnType<typeof setTimeout> | undefined;

window.addEventListener('popstate', (event) => {
  if (event.state?.page && openPages === 0) history.back();
});

function holdEntry(): () => void {
  clearTimeout(dropEntry);
  openPages += 1;
  return () => {
    openPages -= 1;
    dropEntry = setTimeout(() => {
      if (openPages === 0 && history.state?.page) history.back();
    });
  };
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const close = useRef(onClose);
  close.current = onClose;
  const heading = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  useEffect(holdEntry, []);
  useEffect(() => {
    const opener = document.activeElement;
    const reveal = isolate(page.current!);
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') history.back();
    };
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      reveal();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => {
    if (!history.state?.page) history.pushState({ page: title }, '');
    const back = () => close.current();
    window.addEventListener('popstate', back);
    heading.current?.focus();
    return () => window.removeEventListener('popstate', back);
  }, [title]);
  return (
    <section ref={page} className="page" aria-label={title}>
      <div>
        <button type="button" className="link back" onClick={() => history.back()}>
          ‹ Back
        </button>
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {children}
      </div>
    </section>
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
