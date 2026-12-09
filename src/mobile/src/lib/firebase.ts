/**
 * Firebase for the phone: same project as the web app (the-cube-7885).
 *
 * No login needed: the app signs in with Firebase Anonymous Auth (enable it
 * in Firebase console > Authentication > Sign-in method). The anonymous
 * account is persisted on the phone, so it survives app restarts; which
 * profile it may use is decided by pairing a cube (see repo.ts). Accounts
 * (email, Google, phone) are optional: see account.ts.
 *
 * The web config below is the public client config already used by
 * src/server/templates/login.html; it is not a secret.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, initializeAuth, signInAnonymously, type Auth, type User } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { Platform } from 'react-native';

const firebaseConfig = {
  apiKey: 'AIzaSyAyuzcT80Cgh91lC2-eQLOtZyRHl0ipN68',
  authDomain: 'the-cube-7885.firebaseapp.com',
  projectId: 'the-cube-7885',
  storageBucket: 'the-cube-7885.firebasestorage.app',
  messagingSenderId: '492034233693',
  appId: '1:492034233693:web:5fd8a0fcf288372230c4b4',
};

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

function createAuth(): Auth {
  if (Platform.OS === 'web') return getAuth(app);
  // getReactNativePersistence only exists in Firebase's React Native build,
  // which Metro picks on iOS/Android; it is missing from the web typings.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getReactNativePersistence } = require('firebase/auth') as {
    getReactNativePersistence: (storage: typeof AsyncStorage) => never;
  };
  try {
    return initializeAuth(app, { persistence: getReactNativePersistence(AsyncStorage) });
  } catch {
    return getAuth(app); // Already initialised (fast refresh).
  }
}

export const auth = createAuth();
export const db = getFirestore(app);

let signingIn: Promise<User> | null = null;

/**
 * The signed-in user (an account, or anonymous), signing in anonymously only
 * if there is nobody. Waits for Firebase to restore the user saved on this
 * phone first: right after a page load currentUser is still null, and signing
 * in then would replace a saved account with a new anonymous user.
 */
export async function ensureSignedIn(): Promise<User> {
  await auth.authStateReady();
  if (auth.currentUser) return auth.currentUser;
  signingIn ??= signInAnonymously(auth)
    .then((c) => c.user)
    .finally(() => {
      signingIn = null;
    });
  return signingIn;
}
