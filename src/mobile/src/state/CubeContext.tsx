/**
 * App-wide state: the Firebase user, the paired cube, the BLE link,
 * routines, recent sessions, and session saving.
 *
 * The paired cube is stored on the phone (AsyncStorage), so after the first
 * pairing the app reconnects and finds its profile with no login.
 *
 * Without a cube ("Use without a cube", or signed in to an account on a phone
 * with no cube paired) the profile is the account's own, or the cube profile
 * the account was linked to (repo.accountProfile), and sessions are done on
 * the phone's screen (app/practice.tsx). Accounts are optional (lib/account.ts).
 *
 * Routine edits apply on screen at once and are written to Firestore after a
 * short pause (the edit page has no Save button).
 *
 * With firmware that has mode slots and a session log (Status has "mv" and
 * "pending"), every connection also runs "housekeeping", one step at a time:
 *   1. set the cube's clock (it has no battery-backed clock),
 *   2. save the sessions the cube logged, then tell it to delete them,
 *   3. copy the 5 cube modes (cubeModes.ts) to the cube's slots.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import type { ConfirmationResult, User } from 'firebase/auth';

import {
  accountOf, confirmPhoneCode, continueWithGoogle, createAccount as createFirebaseAccount, setAccountName, signInToAccount,
  signOutOfAccount, type Account,
} from '@/lib/account';
import { cubeBle, type FoundCube, type LinkState } from '@/lib/ble';
import { onAuthStateChanged } from 'firebase/auth';

import { auth, ensureSignedIn } from '@/lib/firebase';
import {
  applySyncStep, cubeSessionDoc, cubeSessionDocId, defaultModes, desiredSlots, emptyModes, mergeSessions,
  modeCommandBody, nextSyncStep, normalizeModes, placeOnCube, removeFromCube, slotOf,
  type CubeModes, type SyncRecord,
} from '@/lib/cubeModes';
import { colorName, settingsAnswer, settingsCommand, type CubeStatus } from '@/lib/protocol';
import * as repo from '@/lib/repo';
import {
  displayName, makeRoutineId, newRoutine, normalizeRoutine, routineForTask, type Routine,
} from '@/lib/routines';
import { SessionTracker } from '@/lib/sessionTracker';
import { isoNow, type SessionDoc } from '@/lib/stats';

const PAIRED_KEY = 'pairedCube.v1';
/** Using the app without a cube: { uid (Firebase user), profile }. */
const PHONE_KEY = 'phoneProfile.v1';
/** How far back the stats page reads sessions (the streak is counted within this window). */
export const SESSIONS_DAYS = 180;
/** "Use on cube" waits this long for the cube to connect and answer. */
const SEND_TIMEOUT_MS = 60_000;
const SAVE_DELAY_MS = 700;
/** Routine edits reach the cube's slots this long after the last change. */
const CUBE_SYNC_DELAY_MS = 1500;
/** After the cube refused or did not answer, try housekeeping again after this long. */
const RETRY_MS = 15_000;
/** A Firestore write that has not finished by then counts as failed (offline). */
const FIRESTORE_TIMEOUT_MS = 20_000;
const syncKey = (cubeId: string) => `cubeModesSync.v1.${cubeId}`;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out (offline?)')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export interface PairedCube {
  deviceId: string; // phone-side BLE identifier
  cubeId: string; // cube's own ID (cubes/{cubeId} in Firestore)
  name: string;
  profileUid: string;
}

/**
 * ok: the cube now uses this routine. full: the cube already holds 5 modes
 * (ask which one to replace). busy: a session is running on the cube.
 */
export type SendResult = 'ok' | 'rejected' | 'unreachable' | 'full' | 'busy';
export interface SendOutcome {
  result: SendResult;
  /** Something the person should know, e.g. the routine's colour was changed. */
  note?: string;
}

interface CubeContextValue {
  ready: boolean;
  error: string | null;
  paired: PairedCube | null;
  /** The profile in use: the paired cube's, or the phone-only one. null: not set up yet. */
  profileUid: string | null;
  /** The signed-in user; signedInAs null when there is no account (anonymous). */
  account: Account | null;
  /** Start using the app with no cube (sessions on the phone's screen). */
  startWithoutCube: () => Promise<void>;
  /** Make an account from this phone's anonymous user (keeps everything). `name`: first and last. */
  createAccount: (email: string, password: string, name: string) => Promise<void>;
  /** Change the account's name (shown in shared goals). */
  setName: (name: string) => Promise<void>;
  /** Switch to an existing account. */
  signIn: (email: string, password: string) => Promise<void>;
  /** Google (browser pop-up): makes or signs in to the account. */
  signInWithGoogle: () => Promise<void>;
  /** The code texted by lib/account.sendPhoneCode: makes or signs in to the account. */
  confirmPhone: (confirmation: ConfirmationResult, code: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** A session done on the phone's screen. */
  savePhoneSession: (routineId: string, seconds: number) => void;
  link: LinkState;
  status: CubeStatus | null;
  lastSeenAt: number | null;
  routines: Routine[];
  routinesLoaded: boolean;
  sessions: SessionDoc[];
  sessionsLoaded: boolean;
  pair: (found: FoundCube) => Promise<void>;
  forget: () => Promise<void>;
  /** Pick the paired cube again in the browser's chooser and connect to it. */
  reconnect: () => Promise<void>;
  createRoutine: () => Routine;
  updateRoutine: (id: string, patch: Partial<Routine>) => void;
  deleteRoutine: (id: string) => Promise<void>;
  /** The routine in each of the cube's 5 mode slots (null until loaded). */
  cubeModes: CubeModes | null;
  /** The connected cube has mode slots (newer firmware). */
  cubeHasModes: boolean;
  /** "Use on cube": make it the cube's active mode, adding it to a free slot first. */
  sendRoutine: (id: string) => Promise<SendOutcome>;
  /** Keep a routine on the cube (in `slot` to replace what is there). Returns a note, or null if the cube is full. */
  putOnCube: (id: string, slot?: number) => { note?: string } | null;
  /** Take a routine off the cube. false: it is the cube's only mode. */
  takeOffCube: (id: string) => boolean;
  reloadSessions: () => Promise<void>;
  clearError: () => void;
}

const CubeContext = createContext<CubeContextValue | null>(null);

export function CubeProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anonUid, setAnonUid] = useState<string | null>(null);
  const [paired, setPaired] = useState<PairedCube | null>(null);
  const [phoneProfile, setPhoneProfile] = useState<string | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const profileUid = paired?.profileUid ?? phoneProfile;
  const [link, setLink] = useState<LinkState>(cubeBle.state);
  const [status, setStatus] = useState<CubeStatus | null>(null);
  const [lastSeenAt, setLastSeenAt] = useState<number | null>(null);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesLoaded, setRoutinesLoaded] = useState(false);
  const [sessions, setSessions] = useState<SessionDoc[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);

  const [cubeModes, setCubeModes] = useState<CubeModes | null>(null);
  /** Firestore had no cube_modes yet: set them up once the cube's status is known. */
  const [modesMissing, setModesMissing] = useState(false);

  const tracker = useRef(new SessionTracker());
  const cubeModesRef = useRef<CubeModes | null>(null);
  cubeModesRef.current = cubeModes;
  const syncRecord = useRef<SyncRecord | null>(null);
  const recordReady = useRef<Promise<void>>(Promise.resolve());
  const clockSet = useRef(false); // Sent the clock on this connection.
  const retryAt = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef<Promise<void> | null>(null);
  const runAgain = useRef(false);
  const pairedRef = useRef<PairedCube | null>(null);
  pairedRef.current = paired;
  const profileRef = useRef<string | null>(null);
  profileRef.current = profileUid;
  const routinesRef = useRef<Routine[]>([]);
  routinesRef.current = routines;
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const fail = useCallback((prefix: string) => (e: unknown) => {
    setError(`${prefix}: ${e instanceof Error ? e.message : String(e)}`);
  }, []);

  // ---------- Startup: sign in silently, restore the paired cube ----------

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const user = await ensureSignedIn();
        if (cancelled) return;
        setAnonUid(user.uid);
        setAccount(accountOf(user));
        const saved = await AsyncStorage.getItem(PAIRED_KEY);
        if (saved) {
          const cube = JSON.parse(saved) as PairedCube;
          if (!cancelled) setPaired(cube);
          // Make sure the user signed in now is linked to the cube (it may have
          // changed since pairing), or every write is refused.
          repo.linkCube(user.uid, cube.cubeId).then(
            async (profileUid) => {
              if (cancelled || profileUid === cube.profileUid) return;
              const next = { ...cube, profileUid };
              await AsyncStorage.setItem(PAIRED_KEY, JSON.stringify(next));
              if (!cancelled) setPaired(next);
            },
            () => undefined, // Offline: the link from pairing usually still holds.
          );
          return;
        }
        // No cube: the phone-only profile this user used last time, or the
        // account's (looked up once, then remembered for offline starts).
        const phone = JSON.parse((await AsyncStorage.getItem(PHONE_KEY)) ?? 'null') as { uid: string; profile: string } | null;
        if (phone?.uid === user.uid) {
          if (!cancelled) setPhoneProfile(phone.profile);
        } else if (!user.isAnonymous) {
          const profile = await repo.accountProfile(user.uid);
          await AsyncStorage.setItem(PHONE_KEY, JSON.stringify({ uid: user.uid, profile }));
          if (!cancelled) setPhoneProfile(profile);
        }
      } catch (e) {
        if (!cancelled) setError(`Could not reach Firebase: ${(e as Error).message}`);
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---------- Sessions ----------

  const reloadSessions = useCallback(async () => {
    const uid = profileRef.current;
    if (!uid) return;
    const since = new Date();
    since.setDate(since.getDate() - SESSIONS_DAYS);
    try {
      setSessions(await repo.getSessionsSince(uid, since));
      setSessionsLoaded(true);
    } catch (e) {
      fail('Could not load your history')(e);
    }
  }, [fail]);

  // ---------- Paired cube: BLE link and what was last written to its slots ----------

  useEffect(() => {
    cubeBle.use(paired?.deviceId ?? null).catch(() => undefined);
    syncRecord.current = null;
    if (!paired) return;
    let cancelled = false;
    // What the app last wrote to this cube's slots (so a reconnect only sends changes).
    recordReady.current = AsyncStorage.getItem(syncKey(paired.cubeId))
      .then((raw) => {
        if (!cancelled && raw) syncRecord.current = JSON.parse(raw) as SyncRecord;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paired]);

  // ---------- Profile: routines, cube modes, sessions ----------
  // A phone-only person who pairs a new cube keeps the same profile, so
  // nothing reloads then.

  useEffect(() => {
    setRoutinesLoaded(false);
    setSessionsLoaded(false);
    setRoutines([]);
    setSessions([]);
    setCubeModes(null);
    setModesMissing(false);
    if (!profileUid) return;
    let cancelled = false;
    Promise.all([repo.loadRoutines(profileUid), repo.loadCubeModes(profileUid)])
      .then(([list, rawModes]) => {
        if (cancelled) return;
        setRoutines(list);
        setRoutinesLoaded(true);
        if (rawModes) setCubeModes(normalizeModes(rawModes, list.map((r) => r.id)));
        else setModesMissing(true);
      })
      .catch(fail('Could not load your routines'));
    reloadSessions();
    return () => {
      cancelled = true;
    };
  }, [profileUid, reloadSessions, fail]);

  // ---------- Housekeeping: clock, logged sessions, mode slots ----------
  // Runs one at a time (BLE commands must not overlap). Everything it reads
  // comes from refs, so the functions below never go stale.

  const saveSyncRecord = (cubeId: string, record: SyncRecord) => {
    syncRecord.current = record;
    AsyncStorage.setItem(syncKey(cubeId), JSON.stringify(record)).catch(() => undefined);
  };

  /** Save the sessions the cube logged, a page at a time; the cube deletes each page once told it is saved. */
  const uploadSessions = async (p: PairedCube): Promise<boolean> => {
    for (let pages = 0; pages < 400 && (cubeBle.status?.pending ?? 0) > 0; pages++) {
      const page = await cubeBle.readSessions();
      if (!page || page.s.length === 0) return false;
      const docs = page.s.map((x) => ({ id: cubeSessionDocId(p.cubeId, x.q), doc: cubeSessionDoc(x, routinesRef.current) }));
      try {
        await withTimeout(Promise.all(docs.map((d) => repo.saveSessionWithId(p.profileUid, d.id, d.doc))), FIRESTORE_TIMEOUT_MS);
      } catch (e) {
        fail('Sessions from your cube are not saved yet')(e);
        return false; // Not acknowledged: the cube keeps them for the next try.
      }
      setSessions((list) => mergeSessions(list, docs.map((d) => d.doc)));
      const answer = await cubeBle.command({ cmd: 'ack', upto: Math.max(...page.s.map((x) => x.q)) });
      if (!answer.result.startsWith('ok')) return false;
    }
    return true;
  };

  /** Copy the cube modes to the cube's slots, one slot per command. false: the cube refused (try later). */
  const syncModes = async (p: PairedCube): Promise<boolean> => {
    await recordReady.current;
    for (let steps = 0; steps < 12; steps++) {
      const modes = cubeModesRef.current;
      const mv = cubeBle.status?.mv;
      if (!modes || typeof mv !== 'number') return true;
      const step = nextSyncStep(desiredSlots(modes, routinesRef.current), syncRecord.current, mv);
      if (!step) return true;
      const answer = await cubeBle.command(modeCommandBody(step));
      // "busy" (clearing the active mode during a session) or "last mode": later.
      if (answer.result !== 'ok' || typeof answer.status.mv !== 'number') return false;
      saveSyncRecord(p.cubeId, applySyncStep(syncRecord.current, mv, step, answer.status.mv));
    }
    return true;
  };

  const housekeepOnce = async (force: boolean) => {
    const p = pairedRef.current;
    if (!p || !cubeBle.status || cubeBle.state !== 'connected') return;
    if (!force && Date.now() < retryAt.current) return;
    let ok = true;
    try {
      if (typeof cubeBle.status.clock === 'boolean' && !clockSet.current) {
        const answer = await cubeBle.command({ cmd: 'clock', epoch: Math.floor(Date.now() / 1000) });
        clockSet.current = answer.result === 'ok';
        ok = clockSet.current;
      }
      if ((cubeBle.status?.pending ?? 0) > 0) ok = (await uploadSessions(p)) && ok;
      ok = (await syncModes(p)) && ok;
    } catch {
      ok = false; // Disconnected, or the cube did not answer.
    }
    if (ok) {
      retryAt.current = 0;
      return;
    }
    retryAt.current = Date.now() + RETRY_MS;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      housekeepRef.current();
    }, RETRY_MS + 100);
  };

  const forceNext = useRef(false);
  const housekeep = useCallback((force = false): Promise<void> => {
    if (force) forceNext.current = true;
    if (running.current) {
      runAgain.current = true;
      return running.current;
    }
    const run = (async () => {
      try {
        do {
          runAgain.current = false;
          const f = forceNext.current;
          forceNext.current = false;
          await housekeepOnce(f);
        } while (runAgain.current);
      } finally {
        running.current = null;
      }
    })();
    running.current = run;
    return run;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const housekeepRef = useRef(housekeep);

  /** Does this status call for housekeeping? */
  const needsHousekeeping = (s: CubeStatus): boolean => {
    if (typeof s.clock === 'boolean' && !clockSet.current) return true;
    if ((s.pending ?? 0) > 0) return true;
    const modes = cubeModesRef.current;
    return !!modes && typeof s.mv === 'number' &&
      nextSyncStep(desiredSlots(modes, routinesRef.current), syncRecord.current, s.mv) !== null;
  };

  // Edits to routines on the cube (or to which routines are on it) reach the
  // cube shortly after the last change, not on every keystroke.
  useEffect(() => {
    if (!cubeModes) return;
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => {
      syncTimer.current = null;
      housekeep();
    }, CUBE_SYNC_DELAY_MS);
  }, [routines, cubeModes, housekeep]);

  useEffect(() => () => {
    if (syncTimer.current) clearTimeout(syncTimer.current);
    if (retryTimer.current) clearTimeout(retryTimer.current);
  }, []);

  // A profile without cube modes yet: start with the routine the cube is
  // using now in the cube's active slot (or the first routine if the cube
  // does not show up within a few seconds).
  useEffect(() => {
    const p = paired;
    if (!modesMissing || !routinesLoaded || !p || routines.length === 0) return;
    const create = () => {
      const modes = defaultModes(routinesRef.current, cubeBle.status);
      cubeModesRef.current = modes;
      setCubeModes(modes);
      setModesMissing(false);
      repo.saveCubeModes(p.profileUid, modes).catch(fail('Cube modes not saved'));
    };
    if (typeof status?.mv === 'number') {
      create();
      return;
    }
    const t = setTimeout(create, 8000);
    return () => clearTimeout(t);
  }, [modesMissing, routinesLoaded, paired, routines.length, status, fail]);

  // Link state and status updates; save sessions as they finish.
  useEffect(() => {
    const offState = cubeBle.onState((s) => {
      setLink(s);
      if (s !== 'connected') {
        tracker.current.forget();
        clockSet.current = false; // Set it again on the next connection.
      } else {
        reloadSessions(); // A (re)connection is a good moment to refresh history.
        retryAt.current = 0;
        housekeep();
      }
    });
    const offStatus = cubeBle.onStatus((s) => {
      setStatus(s);
      setLastSeenAt(cubeBle.lastSeenAt);
      if (cubeBle.state === 'connected' && needsHousekeeping(s)) housekeep();
      const finished = tracker.current.update(s);
      const p = pairedRef.current;
      // Newer cubes log their own sessions (housekeeping saves them), so the
      // phone does not save what it saw as well.
      if (!finished || !p || typeof s.pending === 'number') return;
      const routine = routineForTask(routinesRef.current, finished.task);
      const color = routine?.color ?? finished.task_color;
      const local: SessionDoc = {
        task: finished.task, elapsed_time: finished.elapsed_time, timestamp: isoNow(),
        ...(color ? { task_color: color } : {}), ...(routine ? { routine_id: routine.id } : {}),
      };
      setSessions((list) => [local, ...list]); // Show it now; Firestore follows.
      repo
        .saveSession(p.profileUid, finished.task, finished.elapsed_time, color, routine?.id)
        .catch(fail('Session not saved'));
    });
    return () => {
      offState();
      offStatus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadSessions, fail, housekeep]);

  // ---------- Pairing ----------

  const pair = useCallback(
    async (found: FoundCube) => {
      // Sign-in may have failed at startup (e.g. before Anonymous sign-in was
      // turned on in Firebase): try again now instead of needing a reload.
      let uid = anonUid;
      if (!uid) {
        try {
          uid = (await ensureSignedIn()).uid;
          setAnonUid(uid);
          setError(null);
        } catch (e) {
          const code = (e as { code?: string }).code ?? (e as Error).message;
          throw new Error(
            code === 'auth/admin-restricted-operation'
              ? 'Firebase refused the sign-in: turn on Anonymous in the Firebase console for project "the-cube-7885" (Authentication → Sign-in method → Anonymous → Enable).'
              : `Could not sign in to Firebase (${code}). Check the internet connection.`,
          );
        }
      }
      const cubeStatus = await cubeBle.pair(found.id);
      // A new cube joins this user's profile (so phone-only history carries
      // over); a cube that already has an owner brings its own profile.
      const profileUid = await repo.linkCube(uid, cubeStatus.id!, profileRef.current);
      const next: PairedCube = { deviceId: found.id, cubeId: cubeStatus.id!, name: found.name, profileUid };
      await AsyncStorage.setItem(PAIRED_KEY, JSON.stringify(next));
      await AsyncStorage.removeItem(PHONE_KEY);
      setPaired(next);
      setPhoneProfile(null);
    },
    [anonUid],
  );

  const reconnect = useCallback(async () => {
    const p = pairedRef.current;
    if (!p) return;
    try {
      const found = await cubeBle.requestDevice();
      // Chooser closed, or the same browser ID (requestDevice reconnects that itself).
      if (!found || found.id === p.deviceId) return;
      // Chrome gave the cube a new ID (it can, e.g. after its site permissions
      // reset). Connect to the pick and check it is the same cube by its own ID.
      const cubeStatus = await cubeBle.pair(found.id);
      if (cubeStatus.id !== p.cubeId) {
        await cubeBle.use(p.deviceId);
        throw new Error(`That is a different cube (${found.name}). Pick ${p.name}.`);
      }
      const next: PairedCube = { ...p, deviceId: found.id, name: found.name };
      await AsyncStorage.setItem(PAIRED_KEY, JSON.stringify(next));
      setPaired(next);
      setError(null);
    } catch (e) {
      fail('Could not reconnect')(e);
    }
  }, [fail]);

  /** No cube on this phone: the account's profile (or this user's own). */
  const switchToPhoneProfile = useCallback(async (uid: string) => {
    const profile = await repo.accountProfile(uid);
    await AsyncStorage.setItem(PHONE_KEY, JSON.stringify({ uid, profile }));
    setPhoneProfile(profile);
  }, []);

  const forget = useCallback(async () => {
    await AsyncStorage.removeItem(PAIRED_KEY);
    setPaired(null);
    // With an account, keep going without the cube; otherwise start over.
    const user = account;
    if (user?.signedInAs) await switchToPhoneProfile(user.uid).catch(fail('Could not load your account'));
  }, [account, switchToPhoneProfile, fail]);

  const startWithoutCube = useCallback(async () => {
    const user = await ensureSignedIn();
    setAnonUid(user.uid);
    setAccount(accountOf(user));
    await switchToPhoneProfile(user.uid);
    setError(null);
  }, [switchToPhoneProfile]);

  // ---------- Account (optional) ----------

  const accountRef = useRef<Account | null>(null);
  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  // Sign-ins and sign-outs started here; the listener below leaves those to them.
  const authFlows = useRef(0);
  const authFlow = useCallback(async <T,>(run: () => Promise<T>): Promise<T> => {
    authFlows.current += 1;
    try {
      return await run();
    } finally {
      authFlows.current -= 1;
    }
  }, []);

  // Someone else changed who is signed in (another tab of the website signed
  // in or out): show it, and keep the paired cube linked to the new user.
  useEffect(() => {
    if (!ready) return;
    return onAuthStateChanged(auth, (user) => {
      if (!user || authFlows.current > 0 || user.uid === accountRef.current?.uid) return;
      setAnonUid(user.uid);
      setAccount(accountOf(user));
      const p = pairedRef.current;
      if (p) repo.linkCube(user.uid, p.cubeId).catch(() => undefined);
    });
  }, [ready]);

  /** After any sign-in: the same user now with an account, or another user (an account made before). */
  const adoptUser = useCallback(async (before: string | undefined, user: User) => {
    setAnonUid(user.uid);
    setAccount(accountOf(user));
    // Same user: the profile and a paired cube stay as they are.
    if (user.uid === before) return;
    const p = pairedRef.current;
    if (p) {
      // This phone's cube: link the account to it, so the account finds the
      // cube's history from any phone.
      await repo.linkCube(user.uid, p.cubeId);
      return;
    }
    await switchToPhoneProfile(user.uid);
  }, [switchToPhoneProfile]);

  /** Run a sign-in and adopt the user it gives. */
  const signInWith = useCallback(
    (run: () => Promise<User>) =>
      authFlow(async () => {
        const before = accountRef.current?.uid;
        await adoptUser(before, await run());
      }),
    [authFlow, adoptUser],
  );

  const createAccount = useCallback(
    (email: string, password: string, name: string) => signInWith(() => createFirebaseAccount(email, password, name)),
    [signInWith],
  );
  const setName = useCallback(async (name: string) => setAccount(accountOf(await setAccountName(name))), []);
  const signIn = useCallback(
    (email: string, password: string) => signInWith(() => signInToAccount(email, password)),
    [signInWith],
  );
  const signInWithGoogle = useCallback(() => signInWith(continueWithGoogle), [signInWith]);
  const confirmPhone = useCallback(
    (confirmation: ConfirmationResult, code: string) => signInWith(() => confirmPhoneCode(confirmation, code)),
    [signInWith],
  );

  const signOut = useCallback(() => authFlow(async () => {
    const user = await signOutOfAccount();
    setAnonUid(user.uid);
    setAccount(accountOf(user));
    const p = pairedRef.current;
    if (p) {
      // The cube is still paired with this phone: the new anonymous user needs its link too.
      await repo.linkCube(user.uid, p.cubeId);
      return;
    }
    await AsyncStorage.removeItem(PHONE_KEY);
    setPhoneProfile(null);
  }), [authFlow]);

  const savePhoneSession = useCallback(
    (routineId: string, seconds: number) => {
      const uid = profileRef.current;
      const routine = routinesRef.current.find((r) => r.id === routineId);
      if (!uid || !routine) return;
      const docData = repo.sessionDoc(displayName(routine), seconds, routine.color, routine.id, 'phone');
      setSessions((list) => [docData, ...list]); // Show it now; Firestore follows.
      repo.saveSessionDoc(uid, docData).catch(fail('Session not saved'));
    },
    [fail],
  );

  // ---------- Routines ----------

  const scheduleSave = useCallback(
    (id: string) => {
      const timers = saveTimers.current;
      const pending = timers.get(id);
      if (pending) clearTimeout(pending);
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id);
          const uid = profileRef.current;
          const routine = routinesRef.current.find((r) => r.id === id);
          if (uid && routine) repo.saveRoutine(uid, routine).catch(fail('Routine not saved'));
        }, SAVE_DELAY_MS),
      );
    },
    [fail],
  );

  const createRoutine = useCallback(() => {
    const routine = newRoutine(makeRoutineId(), new Date().toISOString());
    const next = [...routinesRef.current, routine];
    routinesRef.current = next; // So a save scheduled right away can find it.
    setRoutines(next);
    scheduleSave(routine.id);
    return routine;
  }, [scheduleSave]);

  const updateRoutine = useCallback(
    (id: string, patch: Partial<Routine>) => {
      const next = routinesRef.current.map((r) => (r.id === id ? normalizeRoutine({ ...r, ...patch, id }) : r));
      routinesRef.current = next;
      setRoutines(next);
      scheduleSave(id);
    },
    [scheduleSave],
  );

  // ---------- Cube modes ----------

  const saveModes = useCallback(
    (modes: CubeModes) => {
      cubeModesRef.current = modes;
      setCubeModes(modes);
      setModesMissing(false);
      const p = pairedRef.current;
      if (p) repo.saveCubeModes(p.profileUid, modes).catch(fail('Cube modes not saved'));
    },
    [fail],
  );

  const putOnCube = useCallback(
    (id: string, slot?: number): { note?: string } | null => {
      const placed = placeOnCube(cubeModesRef.current ?? emptyModes(), routinesRef.current, id, slot);
      if (!placed) return null;
      let note: string | undefined;
      if (placed.recolor) {
        const routine = routinesRef.current.find((r) => r.id === id);
        updateRoutine(id, { color: placed.recolor });
        note = `${routine ? displayName(routine) : 'It'} is now ${colorName(placed.recolor)}: each mode on your cube has its own colour.`;
      }
      saveModes(placed.modes);
      return { note };
    },
    [updateRoutine, saveModes],
  );

  const takeOffCube = useCallback(
    (id: string): boolean => {
      const next = removeFromCube(cubeModesRef.current ?? emptyModes(), id);
      if (!next) return false;
      saveModes(next);
      return true;
    },
    [saveModes],
  );

  const deleteRoutine = useCallback(
    async (id: string) => {
      const pending = saveTimers.current.get(id);
      if (pending) clearTimeout(pending);
      saveTimers.current.delete(id);
      const next = routinesRef.current.filter((r) => r.id !== id);
      routinesRef.current = next;
      setRoutines(next);
      // Off the cube too. If it was the cube's only mode, another routine takes its slot.
      const modes = cubeModesRef.current;
      if (modes && slotOf(modes, id) >= 0) {
        const fallback = next.find((r) => slotOf(modes, r.id) < 0)?.id;
        saveModes(removeFromCube(modes, id, fallback) ?? modes.map((m) => (m === id ? null : m)));
      }
      const uid = profileRef.current;
      if (uid) await repo.deleteRoutine(uid, id).catch(fail('Routine not deleted'));
    },
    [fail, saveModes],
  );

  // Write pending edits when the app unmounts.
  useEffect(() => {
    const timers = saveTimers.current;
    return () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  /** Older firmware: the routine becomes the cube's one setting. */
  const sendSettings = async (routine: Routine, deadline: number): Promise<SendResult> => {
    const command = settingsCommand({
      name: displayName(routine),
      goalSeconds: routine.goalMinutes * 60,
      color: routine.color,
      breatheSeconds: routine.breatheMinutes * 60,
      pattern: routine.pattern,
      continueAfter: routine.continueAfter,
      stopwatch: routine.mode === 'stopwatch',
      colorEverySeconds: routine.colorEveryMinutes * 60,
      stillLight: routine.stillLight,
      breathSound: routine.breathSound,
    });
    const sent = JSON.parse(command) as { task_name: string; task_time: number };
    tracker.current.setColor(routine.color);
    try {
      const answer = await cubeBle.sendAndConfirm(
        command,
        (s) => settingsAnswer(s, sent) !== null,
        Math.max(5_000, deadline - Date.now()),
      );
      return settingsAnswer(answer, sent) === 'ok' ? 'ok' : 'rejected';
    } catch {
      return 'unreachable';
    }
  };

  /**
   * "Use on cube": wait up to 60 s for the cube, then make the routine its
   * active mode (putting it in a free slot first). Older firmware without
   * mode slots gets the routine as its one setting instead.
   */
  const sendRoutine = useCallback(async (id: string): Promise<SendOutcome> => {
    const routine = routinesRef.current.find((r) => r.id === id);
    if (!routine) return { result: 'rejected' };
    const deadline = Date.now() + SEND_TIMEOUT_MS;
    if (!(await cubeBle.waitForConnected(SEND_TIMEOUT_MS))) return { result: 'unreachable' };
    const status = cubeBle.status ?? (await cubeBle.readStatus().catch(() => null));
    if (typeof status?.mv !== 'number') return { result: await sendSettings(routine, deadline) };

    let note: string | undefined;
    if (slotOf(cubeModesRef.current ?? emptyModes(), id) < 0) {
      const placed = putOnCube(id);
      if (!placed) return { result: 'full' };
      note = placed.note;
    }
    await housekeep(true); // Copies the slot to the cube now.
    const modes = cubeModesRef.current ?? emptyModes();
    const slot = slotOf(modes, id);
    const record = syncRecord.current;
    const now = cubeBle.status;
    const want = slot >= 0 ? desiredSlots(modes, routinesRef.current)[slot] : null;
    if (slot < 0 || !record || !now || record.mv !== now.mv || record.slots[slot] !== want) {
      if (cubeBle.state !== 'connected') return { result: 'unreachable', note };
      return { result: now?.mode === 'START' ? 'busy' : 'rejected', note };
    }
    if (now.slot === slot && now.mode === 'START') return { result: 'ok', note }; // Already running it.
    try {
      const answer = await cubeBle.command({ cmd: 'select', slot });
      if (answer.result === 'ok') return { result: 'ok', note };
      return { result: answer.result === 'busy' ? 'busy' : 'rejected', note };
    } catch {
      return { result: 'unreachable', note };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [putOnCube, housekeep]);

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<CubeContextValue>(
    () => ({
      ready, error, paired, profileUid, account, link, status, lastSeenAt, routines, routinesLoaded, sessions, sessionsLoaded,
      cubeModes, cubeHasModes: typeof status?.mv === 'number',
      pair, forget, reconnect, startWithoutCube, createAccount, setName, signIn, signInWithGoogle, confirmPhone, signOut,
      savePhoneSession, createRoutine, updateRoutine, deleteRoutine, sendRoutine, putOnCube, takeOffCube,
      reloadSessions, clearError,
    }),
    [ready, error, paired, profileUid, account, link, status, lastSeenAt, routines, routinesLoaded, sessions, sessionsLoaded,
      cubeModes, pair, forget, reconnect, startWithoutCube, createAccount, setName, signIn, signInWithGoogle, confirmPhone,
      signOut, savePhoneSession,
      createRoutine, updateRoutine, deleteRoutine, sendRoutine, putOnCube, takeOffCube, reloadSessions, clearError],
  );

  return <CubeContext.Provider value={value}>{children}</CubeContext.Provider>;
}

export function useCube(): CubeContextValue {
  const value = useContext(CubeContext);
  if (!value) throw new Error('useCube must be used inside <CubeProvider>');
  return value;
}
