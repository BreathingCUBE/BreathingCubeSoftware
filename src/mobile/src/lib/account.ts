/**
 * Optional accounts (Firebase Auth): email + password, Google, or a phone
 * number. The app works without one: everyone starts as an anonymous
 * Firebase user. An account only keeps your routines and history when you
 * change phone or browser.
 *
 *  - A new account is made from the anonymous user (same uid), so everything
 *    already on this phone stays, and a paired cube stays linked.
 *  - Signing in to an account made before (another phone, the old website)
 *    switches user; the app then finds that account's profile.
 *    Google and phone do both with one button: link, or sign in if that
 *    Google account / number already has an account.
 *  - Sign out: back to a new anonymous user.
 *
 * Each method must be enabled in Firebase console > Authentication >
 * Sign-in method. Google and phone use browser pop-ups and reCAPTCHA, so they
 * are offered in browsers only (the Android app would need native setup).
 * Phone sign-in texts need the Blaze plan and are billed per SMS.
 */

import {
  EmailAuthProvider, GoogleAuthProvider, linkWithCredential, linkWithPhoneNumber, linkWithPopup, PhoneAuthProvider,
  RecaptchaVerifier, sendPasswordResetEmail, updateProfile, signInWithCredential, signInWithEmailAndPassword, signInWithPhoneNumber,
  signInWithPopup, signOut, type ConfirmationResult, type User,
} from 'firebase/auth';
import { Platform } from 'react-native';

import { auth, ensureSignedIn } from './firebase';
import { accountGoalName } from './goals';

export interface Account {
  uid: string;
  /** What the account is known by (email or phone number); null: anonymous (no account). */
  signedInAs: string | null;
  /** The name shown in shared goals; null when there is no account (sharing needs one). */
  name: string | null;
}

export const accountOf = (user: User): Account => ({
  uid: user.uid,
  signedInAs: user.isAnonymous ? null : user.email ?? user.phoneNumber ?? 'your account',
  name: user.isAnonymous ? null : accountGoalName(user.displayName, user.email) ?? 'Friend',
});

/** Google and phone sign-in need a browser (pop-up window, reCAPTCHA). */
export const canUseGoogle = Platform.OS === 'web';
/**
 * Off: phone sign-in texts need the paid Blaze plan, and the app stays free.
 * To turn it on: enable Phone in Firebase console > Authentication >
 * Sign-in method, move the project to Blaze, then set this to
 * Platform.OS === 'web'.
 */
export const canUsePhone = false;

const errorCode = (e: unknown) => (e as { code?: string }).code ?? '';

/** Google: this phone's user becomes the Google account, or signs in to it if it already has one. */
export async function continueWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const user = auth.currentUser ?? (await ensureSignedIn());
  if (!user.isAnonymous) return (await signInWithPopup(auth, provider)).user;
  try {
    return (await linkWithPopup(user, provider)).user;
  } catch (e) {
    const credential = errorCode(e) === 'auth/credential-already-in-use' ? GoogleAuthProvider.credentialFromError(e as never) : null;
    if (credential) return (await signInWithCredential(auth, credential)).user;
    throw e;
  }
}

let verifier: RecaptchaVerifier | null = null;

/**
 * Text a sign-in code to `phone` (E.164, see phone.ts). `containerId`: an
 * element on the page for the invisible reCAPTCHA.
 */
export async function sendPhoneCode(phone: string, containerId: string): Promise<ConfirmationResult> {
  verifier?.clear();
  verifier = new RecaptchaVerifier(auth, containerId, { size: 'invisible' });
  const user = auth.currentUser ?? (await ensureSignedIn());
  return user.isAnonymous ? linkWithPhoneNumber(user, phone, verifier) : signInWithPhoneNumber(auth, phone, verifier);
}

/** The code from the text: the number becomes this user's, or signs in to the account that already has it. */
export async function confirmPhoneCode(confirmation: ConfirmationResult, code: string): Promise<User> {
  try {
    return (await confirmation.confirm(code.trim())).user;
  } catch (e) {
    const credential = errorCode(e) === 'auth/credential-already-in-use' ? PhoneAuthProvider.credentialFromError(e as never) : null;
    if (credential) return (await signInWithCredential(auth, credential)).user;
    throw e;
  }
}

/** `name`: first and last name, shown to the others in shared goals. */
export async function createAccount(email: string, password: string, name: string): Promise<User> {
  const user = auth.currentUser ?? (await ensureSignedIn());
  const result = await linkWithCredential(user, EmailAuthProvider.credential(email.trim(), password));
  await updateProfile(result.user, { displayName: name.trim() });
  return result.user;
}

/** Change the signed-in account's name (shown in shared goals). */
export async function setAccountName(name: string): Promise<User> {
  const user = auth.currentUser;
  if (!user || user.isAnonymous) throw new Error('Sign in first.');
  await updateProfile(user, { displayName: name.trim() });
  return user;
}

export async function signInToAccount(email: string, password: string): Promise<User> {
  return (await signInWithEmailAndPassword(auth, email.trim(), password)).user;
}

export async function signOutOfAccount(): Promise<User> {
  await signOut(auth);
  return ensureSignedIn();
}

export function sendPasswordReset(email: string): Promise<void> {
  return sendPasswordResetEmail(auth, email.trim());
}

/** Firebase's error codes, in words. '' when there is nothing to say (the person closed the window). */
export function accountErrorText(e: unknown): string {
  const code = errorCode(e);
  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
    case 'auth/user-cancelled':
      return '';
    case 'auth/popup-blocked':
      return 'The browser blocked the Google window. Allow pop-ups for this site and try again.';
    case 'auth/account-exists-with-different-credential':
      return 'That email already has an account with a password. Sign in with email instead.';
    case 'auth/unauthorized-domain':
      return 'This website is not allowed to sign in yet (Firebase console > Authentication > Settings > Authorized domains).';
    case 'auth/invalid-phone-number':
    case 'auth/missing-phone-number':
      return 'Type the number with its country code, like +1 604 555 0123.';
    case 'auth/invalid-verification-code':
    case 'auth/missing-verification-code':
      return 'That code isn’t right. Check the text and try again.';
    case 'auth/code-expired':
      return 'That code expired. Send a new one.';
    case 'auth/quota-exceeded':
      return 'No more texts can be sent today. Use email or Google instead.';
    case 'auth/billing-not-enabled':
      return 'Phone sign-in needs the Firebase Blaze plan, which this app is not on.';
    case 'auth/captcha-check-failed':
    case 'auth/invalid-app-credential':
      return 'The security check failed. Reload the page and try again.';
    case 'auth/email-already-in-use':
    case 'auth/credential-already-in-use':
      return 'That email already has an account. Sign in instead.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Wrong email or password.';
    case 'auth/invalid-email':
    case 'auth/missing-email':
      return 'That email address doesn’t look right.';
    case 'auth/weak-password':
    case 'auth/missing-password':
      return 'Use a password of at least 6 characters.';
    case 'auth/too-many-requests':
      return 'Too many tries. Wait a few minutes and try again.';
    case 'auth/network-request-failed':
      return 'No connection. Check the internet and try again.';
    case 'auth/operation-not-allowed':
    case 'auth/admin-restricted-operation':
      return 'This way of signing in is turned off for this app (Firebase console > Authentication > Sign-in method).';
    case 'auth/requires-recent-login':
      return 'Sign in again, then try once more.';
    default:
      return (e as Error).message || 'Something went wrong.';
  }
}
