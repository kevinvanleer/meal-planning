import { idToken } from './auth.ts';

type ErrorBody = { error?: string; checkedBy?: string | null };

export class ApiError extends Error {
  status: number;
  code: string;
  body: ErrorBody;

  constructor(status: number, body: ErrorBody) {
    super(body.error ?? `http_${status}`);
    this.status = status;
    this.code = this.message;
    this.body = body;
  }
}

export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = await idToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, { error: 'offline' });
  }
  if (!response.ok && response.status !== 304) {
    throw new ApiError(response.status, (await response.json().catch(() => ({}))) as ErrorBody);
  }
  return response;
}

let pressed: HTMLButtonElement | null = null;
const waiting = new WeakMap<HTMLButtonElement, number>();

if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (event) => {
      pressed = event.target instanceof Element ? event.target.closest('button') : null;
    },
    true,
  );
}

function markBusy(): () => void {
  const button = pressed;
  if (!button) return () => {};
  waiting.set(button, (waiting.get(button) ?? 0) + 1);
  button.setAttribute('aria-busy', 'true');
  return () => {
    const left = (waiting.get(button) ?? 1) - 1;
    waiting.set(button, left);
    if (left === 0) button.removeAttribute('aria-busy');
  };
}

export async function api<T = void>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const done = method === 'GET' ? () => {} : markBusy();
  try {
    return await send<T>(path, method, body);
  } finally {
    done();
  }
}

async function send<T>(path: string, method: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body instanceof Blob) {
    init.body = body;
    init.headers = { 'Content-Type': body.type };
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const response = await request(path, init);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

const MESSAGES: Record<string, string> = {
  offline: "You're offline. Try again when you have a connection.",
  unauthenticated: 'Your sign-in expired. Sign out and back in.',
  no_recipe: "Couldn't find a recipe there. Try a screenshot, or type it in.",
  invalid_url: "That doesn't look like a web address.",
  blocked_url: "That address isn't allowed. Use a public recipe page.",
  fetch_failed: "Couldn't load that page. The site may block imports; try a screenshot instead.",
  too_large: 'That page or file is too large.',
  file_too_large: 'That file is over 10 MB.',
  unsupported_type: 'Use a PDF, PNG, JPEG or WebP file.',
  unsupported_file_type: 'Use a PDF, PNG, JPEG or WebP file.',
  empty_file: 'That file is empty.',
  import_cap_reached: "You've reached this month's import limit.",
  draft_cap_reached: "That's a lot of drafts for one day. Try again tomorrow.",
  draft_limit_reached: 'This draft has had ten changes. Save it, or start a new one.',
  model_failed: 'The recipe helper is unavailable right now. Try again in a minute.',
  invalid_model_response: "That didn't produce a usable recipe. Try again.",
  importer_failed: 'The recipe helper is unavailable right now. Try again in a minute.',
  name_taken: 'You already have a recipe with that name.',
  no_candidate: 'No other recipe fits that day. Add more recipes.',
  side_not_found: 'That side is no longer available.',
  side_already_added: 'That side is already on this meal.',
  side_limit_reached: 'A meal can have up to four sides.',
  meal_has_no_main: 'Add a main dish before adding sides.',
  not_found: 'That item no longer exists. Refresh and try again.',
  recipe_not_found: 'That recipe no longer exists.',
  option_unavailable: 'The plan changed. Pick an option again.',
  belongs_to_another_household: 'That person already belongs to another household.',
  invalid_request: 'Something in that form is not valid.',
  not_configured: "Instacart isn't set up yet.",
  cannot_remove_self: "You can't remove your own invite.",
  body_too_large: 'That is too much text to save.',
  own_household: "You can't reset your own household.",
  week_out_of_range: 'Cumin can only plan from this week up to eight weeks ahead.',
  draft_changed: 'This draft changed. Check it, then save again.',
  nothing_to_buy: 'Everything on the list is already checked off.',
  already_invited: 'That address already has an invite.',
  already_member: 'That person already uses Cumin.',
  forbidden: 'Only an admin can do that.',
  member_limit_reached: "You've reached the limit on people in one household.",
  item_limit_reached: "This week's list is full. Remove an added item first.",
  instacart_failed: "Instacart didn't respond. Try again later.",
};

export function errorMessage(error: unknown): string {
  const code = error instanceof ApiError ? error.code : '';
  return MESSAGES[code] ?? 'Something went wrong. Please try again.';
}
