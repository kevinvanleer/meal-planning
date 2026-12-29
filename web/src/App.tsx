import { Fragment, useEffect, useState, useSyncExternalStore } from 'react';
import { api, ApiError, errorMessage } from './api.ts';
import { authEnabled, signIn, signOutUser, watchSignIn } from './auth.ts';
import { mondayOf, today } from './format.ts';
import { Grocery } from './Grocery.tsx';
import { Install } from './Install.tsx';
import { Onboarding } from './Onboarding.tsx';
import { Plan } from './Plan.tsx';
import { SlotPage } from './SlotPage.tsx';
import { AddRecipe, ChangePage, DraftPage, EditPage, RecipeView, Recipes, Suggestions } from './Recipes.tsx';
import { ResetPage } from './Admin.tsx';
import { parseRoute } from './routes.ts';
import type { Route } from './routes.ts';
import { Settings, TemplatePick } from './Settings.tsx';
import { clearOfflineData, flushQueue } from './sync.ts';
import { attempt } from './toast.ts';
import type { Account, Household } from './types.ts';
import { forgetReturn, Pending, Toasts } from './ui.tsx';

const LAST_UID = 'cumin.uid';

const TABS = {
  plan: { title: 'Plan', icon: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4' },
  grocery: { title: 'Grocery', icon: 'M3 4h2l2 11h11l2-8H6M9 20h.01M17 20h.01' },
  recipes: { title: 'Recipes', icon: 'M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM9 8h6M9 12h6' },
  settings: { title: 'Settings', icon: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4' },
};

function subscribeHash(listener: () => void) {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

async function signOut() {
  await clearOfflineData();
  await signOutUser();
  window.location.hash = '';
}

export function App() {
  const [uid, setUid] = useState<string | null>();
  useEffect(() => {
    let queue = Promise.resolve();
    return watchSignIn((next) => {
      queue = queue.then(async () => {
        if (next === null || next !== localStorage.getItem(LAST_UID)) await clearOfflineData();
        if (next) localStorage.setItem(LAST_UID, next);
        setUid(next);
      });
    });
  }, []);
  return (
    <>
      {uid === undefined && <Pending retry={() => {}} />}
      {uid === null && <SignIn />}
      {uid && <Home key={uid} />}
      <Toasts />
    </>
  );
}

function SignIn() {
  return (
    <main className="center">
      <img src="/icon.svg" alt="" width="96" height="96" />
      <h1>Cumin</h1>
      <p className="muted">Dinner, planned for the week.</p>
      <button className="primary" onClick={() => void attempt(signIn)}>
        Sign in with Google
      </button>
    </main>
  );
}

function Home() {
  const [account, setAccount] = useState<Account>();
  const [failure, setFailure] = useState<unknown>();
  const [monday, setMonday] = useState(() => mondayOf(today()));
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash);

  const load = async () => {
    try {
      setAccount(await api<Account>('/me'));
      setFailure(undefined);
    } catch (error) {
      setFailure(error);
    }
  };

  useEffect(() => {
    void load();
    const flush = () => void flushQueue();
    flush();
    window.addEventListener('online', flush);
    return () => window.removeEventListener('online', flush);
  }, []);

  const route = parseRoute(hash, account?.household?.mealTypes ?? []);
  const tab = route.tab;

  useEffect(() => {
    forgetReturn(tab);
    window.scrollTo(0, 0);
  }, [hash]);

  if (failure instanceof ApiError && failure.code === 'not_invited') {
    return (
      <main className="center">
        <h1>This account isn't invited yet</h1>
        <p className="muted">Ask someone in your household to invite your email, then sign in again.</p>
        {authEnabled && <button onClick={() => void signOut()}>Sign out</button>}
      </main>
    );
  }
  if (!account) {
    return (
      <main>
        <Pending error={failure ? errorMessage(failure) : undefined} retry={load} />
        {failure !== undefined && authEnabled && (
          <button className="wide" onClick={() => void signOut()}>
            Sign out
          </button>
        )}
      </main>
    );
  }
  if (!account.household) return <Onboarding onDone={load} />;

  function planPage(household: Household, { slot }: Extract<Route, { tab: 'plan' }>) {
    if (!slot) return <Plan monday={monday} onWeek={setMonday} household={household} />;
    const { action, prefer, ...meal } = slot;
    return <SlotPage slot={meal} action={action} prefer={prefer} household={household} onWeek={setMonday} />;
  }

  function recipesPage(household: Household, page: Extract<Route, { tab: 'recipes' }>) {
    switch (page.page) {
      case 'list':
        return <Recipes mealTypes={household.mealTypes} />;
      case 'add':
        return <AddRecipe />;
      case 'suggestions':
        return <Suggestions />;
      case 'draft':
        return <DraftPage id={page.draftId} replaceId={page.replaceId} />;
      case 'edit':
        return <EditPage id={page.id} />;
      case 'change':
        return <ChangePage id={page.id} />;
      case 'view':
        return <RecipeView id={page.id} mealTypes={household.mealTypes} />;
    }
  }

  function settingsPage(current: Account, household: Household, page: Extract<Route, { tab: 'settings' }>) {
    if (page.page === 'reset' && current.admin) return <ResetPage id={page.householdId} ownHouseholdId={household.id} />;
    if (page.page === 'template') {
      return <TemplatePick weekday={page.weekday} mealType={page.mealType} mealTypes={household.mealTypes} />;
    }
    return <Settings account={current} reload={load} onSignOut={() => void signOut()} />;
  }

  return (
    <>
      <main>
        <Install />
        <Fragment key={hash}>
          {route.tab === 'plan' && planPage(account.household, route)}
          {route.tab === 'grocery' && <Grocery monday={monday} onWeek={setMonday} userId={account.user.id} />}
          {route.tab === 'recipes' && recipesPage(account.household, route)}
          {route.tab === 'settings' && settingsPage(account, account.household, route)}
        </Fragment>
      </main>
      <nav className="tabs" aria-label="Sections">
        {Object.entries(TABS).map(([id, { title, icon }]) => (
          <a key={id} href={`#${id}`} aria-current={tab === id ? 'page' : undefined}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={icon} />
            </svg>
            {title}
          </a>
        ))}
      </nav>
    </>
  );
}
