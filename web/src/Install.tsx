import { useEffect, useState } from 'react';

type InstallEvent = Event & { prompt: () => Promise<unknown> };

const DISMISSED = 'cumin-install-dismissed';
let pending: InstallEvent | null = null;
const listeners = new Set<() => void>();

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  pending = event as InstallEvent;
  listeners.forEach((notify) => notify());
});
window.addEventListener('appinstalled', () => {
  pending = null;
  listeners.forEach((notify) => notify());
});

function installed() {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

function onIosSafari() {
  const agent = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(agent) || (agent.includes('Macintosh') && navigator.maxTouchPoints > 1);
  return ios && !/CriOS|FxiOS|EdgiOS/.test(agent);
}

function wasDismissed() {
  try {
    return localStorage.getItem(DISMISSED) === '1';
  } catch {
    return false;
  }
}

export function Install() {
  const [, refresh] = useState(0);
  const [hidden, setHidden] = useState(() => installed() || wasDismissed());

  useEffect(() => {
    const notify = () => refresh((count) => count + 1);
    listeners.add(notify);
    return () => void listeners.delete(notify);
  }, []);

  const ios = onIosSafari();
  if (hidden || (!pending && !ios)) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISSED, '1');
    } catch {
      return setHidden(true);
    }
    setHidden(true);
  };

  return (
    <aside className="notice install" aria-label="Install Cumin">
      <p>
        <strong>Add Cumin to your home screen.</strong>{' '}
        {pending ? 'It opens like an app and keeps the grocery list handy in the store.' : 'Tap Share, then "Add to Home Screen".'}
      </p>
      <div className="row">
        {pending && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              const event = pending;
              pending = null;
              setHidden(true);
              void event?.prompt();
            }}
          >
            Install
          </button>
        )}
        <button type="button" onClick={dismiss}>
          Not now
        </button>
      </div>
    </aside>
  );
}
