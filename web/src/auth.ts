import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';

const env = import.meta.env;

const auth = env.VITE_FIREBASE_API_KEY
  ? getAuth(
      initializeApp({
        apiKey: env.VITE_FIREBASE_API_KEY,
        authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
        projectId: env.VITE_FIREBASE_PROJECT_ID,
        appId: env.VITE_FIREBASE_APP_ID,
      }),
    )
  : null;

export const authEnabled = auth !== null;

export function watchSignIn(listener: (uid: string | null) => void): () => void {
  if (!auth) {
    listener('dev');
    return () => {};
  }
  return onAuthStateChanged(auth, (user) => listener(user?.uid ?? null));
}

export async function idToken(): Promise<string | undefined> {
  return auth?.currentUser?.getIdToken().catch(() => undefined);
}

export async function signIn(): Promise<void> {
  if (auth) await signInWithPopup(auth, new GoogleAuthProvider());
}

export async function signOutUser(): Promise<void> {
  if (auth) await signOut(auth);
}
