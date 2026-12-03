/**
 * Firestore access. Layout (shared with the legacy Flask server where noted):
 *
 *   cubes/{cubeId}                        { "user uid": profileUid }            (server too)
 *   devices/{anonUid}                     { profile, cube }   which profile this phone may use
 *   user_profiles/{profileUid}            { routines: { [id]: RoutineDoc }, cube_modes: [5 routine ids or null],
 *                                           presets (server, legacy) }
 *   session_history/{profileUid}/sessions { task, elapsed_time, timestamp, task_color, routine_id }
 *     Sessions from the cube's own log have the id "<cubeId>-<seq>" and also
 *     source: "cube", cube_seq, and time_unknown when the cube had no clock.
 *
 * Pairing: if the cube is already linked to a profile, the phone uses that
 * profile. Otherwise the phone's own anonymous uid becomes the cube's profile.
 */

import {
  addDoc, collection, deleteField, doc, getDoc, getDocs, orderBy, query, setDoc, updateDoc, where,
} from 'firebase/firestore';

import { db } from './firebase';
import { normalizeColor } from './protocol';
import {
  fromDoc, makeRoutineId, newRoutine, presetsToRoutines, sortRoutines, toDoc, type Routine, type RoutineDoc,
} from './routines';
import { isoNow, type SessionDoc } from './stats';

/** Link this phone (anonUid) to the profile that owns `cubeId`. */
export async function linkCube(anonUid: string, cubeId: string): Promise<string> {
  const cubeRef = doc(db, 'cubes', cubeId);
  const cube = await getDoc(cubeRef);
  let profileUid = cube.exists() ? (cube.data()['user uid'] as string | undefined) : undefined;
  if (!profileUid) {
    profileUid = anonUid;
    await setDoc(cubeRef, { 'user uid': profileUid, created_by: 'phone-app' });
  }
  await setDoc(doc(db, 'devices', anonUid), { profile: profileUid, cube: cubeId, linked_at: isoNow() });
  return profileUid;
}

/**
 * The profile's routines, oldest first. A profile without routines gets them
 * from its legacy presets (once), or one default 2-minute routine.
 */
export async function loadRoutines(profileUid: string): Promise<Routine[]> {
  const ref = doc(db, 'user_profiles', profileUid);
  const snap = await getDoc(ref);
  const data = snap.exists() ? snap.data() : {};
  const stored = (data.routines ?? {}) as Record<string, Partial<RoutineDoc>>;
  const ids = Object.keys(stored);
  if (ids.length) return sortRoutines(ids.map((id) => fromDoc(id, stored[id])));

  const presets = (data.presets ?? {}) as Record<string, { task_name?: string; task_time?: number; task_color?: string }>;
  const created = Object.keys(presets).length
    ? presetsToRoutines(presets)
    : [newRoutine(makeRoutineId(), new Date().toISOString(), 'Breathe')];
  const docs: Record<string, RoutineDoc> = {};
  for (const r of created) docs[r.id] = toDoc(r);
  await setDoc(ref, { routines: docs }, { merge: true });
  return sortRoutines(created);
}

/** Create or replace one routine. */
export async function saveRoutine(profileUid: string, routine: Routine): Promise<void> {
  await setDoc(doc(db, 'user_profiles', profileUid), { routines: { [routine.id]: toDoc(routine) } }, { merge: true });
}

export async function deleteRoutine(profileUid: string, id: string): Promise<void> {
  await updateDoc(doc(db, 'user_profiles', profileUid), { [`routines.${id}`]: deleteField() });
}

export async function saveSession(
  profileUid: string, task: string, elapsedSeconds: number, taskColor?: string, routineId?: string,
): Promise<void> {
  const data: SessionDoc = { task, elapsed_time: Math.round(elapsedSeconds), timestamp: isoNow() };
  if (taskColor) data.task_color = normalizeColor(taskColor);
  if (routineId) data.routine_id = routineId;
  await addDoc(collection(db, 'session_history', profileUid, 'sessions'), data);
}

/** Which routine sits in each of the cube's 5 mode slots (null if never set up). */
export async function loadCubeModes(profileUid: string): Promise<unknown> {
  const snap = await getDoc(doc(db, 'user_profiles', profileUid));
  return snap.exists() ? (snap.data().cube_modes ?? null) : null;
}

export async function saveCubeModes(profileUid: string, modes: (string | null)[]): Promise<void> {
  await setDoc(doc(db, 'user_profiles', profileUid), { cube_modes: modes }, { merge: true });
}

/** A session from the cube's log, under a fixed id so saving it twice keeps one copy. */
export async function saveSessionWithId(profileUid: string, id: string, data: SessionDoc): Promise<void> {
  const ref = doc(db, 'session_history', profileUid, 'sessions', id);
  try {
    await setDoc(ref, data);
  } catch (e) {
    // Sessions are append-only (firestore.rules): writing one that is
    // already there (a retry after the cube missed our "ack") is refused.
    // That is fine as long as it really is there.
    if ((e as { code?: string }).code === 'permission-denied' && (await getDoc(ref)).exists()) return;
    throw e;
  }
}

/** Sessions since `since` (newest first), like the server's get_sessions_by_date_range. */
export async function getSessionsSince(profileUid: string, since: Date): Promise<SessionDoc[]> {
  const q = query(
    collection(db, 'session_history', profileUid, 'sessions'),
    where('timestamp', '>=', since.toISOString().slice(0, 10) + 'T00:00:00'),
    orderBy('timestamp', 'desc'),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => d.data() as SessionDoc);
}
