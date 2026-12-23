import { errorMessage } from './api.ts';

const events = new EventTarget();

export function toast(message: string): void {
  events.dispatchEvent(new CustomEvent('toast', { detail: message }));
}

export function onToast(listener: (message: string) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<string>).detail);
  events.addEventListener('toast', handle);
  return () => events.removeEventListener('toast', handle);
}

export async function attempt(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    toast(errorMessage(error));
    return false;
  }
}
