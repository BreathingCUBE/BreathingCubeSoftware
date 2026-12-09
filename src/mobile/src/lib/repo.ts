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
 *   goals/{goalId}, goals/{goalId}/members/{profileUid}   shared goals (see goals.ts)
 *
 * Pairing: if the cube is already linked to a profile, the phone uses that
 * profile. Otherwise the phone's own anonymous uid becomes the cube's profile.
 */

import {
  addDoc, collection, deleteDoc, deleteField, doc, getDoc, getDocs, onSnapshot, orderBy, query, runTransaction, setDoc,
  updateDoc, where,
} from 'firebase/firestore';

import { db } from './firebase';
import { GOAL_MAX_PEOPLE, GOAL_NAME_MAX, type GoalMember } from './goals';
import { normalizeColor } from './protocol';
import {
  displayName, fromDoc, makeRoutineId, newRoutine, presetsToRoutines, sortRoutines, toDoc, type Routine, type RoutineDoc,
} from './routines';
import { isoNow, type SessionDoc } from './stats';

/** Link this phone (anonUid) to the profile that owns `cubeId`. */
export async function linkCube(anonUid: string, cubeId: string, currentProfile?: string | null): Promise<string> {
  const cubeRef = doc(db, 'cubes', cubeId);
  const cube = await getDoc(cubeRef);
  let profileUid = cube.exists() ? (cube.data()['user uid'] as string | undefined) : undefined;
  if (!profileUid) {
    // A new cube joins the profile already in use (e.g. someone who used the
    // app on their phone first), so their history stays in one place.
    profileUid = currentProfile || anonUid;
    await setDoc(cubeRef, { 'user uid': profileUid, created_by: 'phone-app' });
  }
  await setDoc(doc(db, 'devices', anonUid), { profile: profileUid, cube: cubeId, linked_at: isoNow() });
  return profileUid;
}

/**
 * The profile an account uses on a phone with no cube paired: the cube
 * profile it was linked to when it last used a cube (devices/{uid}), or else
 * its own (user_profiles/{uid}).
 */
export async function accountProfile(uid: string): Promise<string> {
  const snap = await getDoc(doc(db, 'devices', uid));
  const profile = snap.exists() ? snap.data().profile : undefined;
  return typeof profile === 'string' && profile ? profile : uid;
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
  profileUid: string, task: string, elapsedSeconds: number, taskColor?: string, routineId?: string, source?: 'phone',
): Promise<void> {
  await addDoc(collection(db, 'session_history', profileUid, 'sessions'), sessionDoc(task, elapsedSeconds, taskColor, routineId, source));
}

export async function saveSessionDoc(profileUid: string, data: SessionDoc): Promise<void> {
  await addDoc(collection(db, 'session_history', profileUid, 'sessions'), data);
}

/** A session saved by the phone; its timestamp is when it ended. */
export function sessionDoc(
  task: string, elapsedSeconds: number, taskColor?: string, routineId?: string, source?: 'phone',
): SessionDoc {
  const data: SessionDoc = { task, elapsed_time: Math.round(elapsedSeconds), timestamp: isoNow() };
  if (taskColor) data.task_color = normalizeColor(taskColor);
  if (routineId) data.routine_id = routineId;
  if (source) data.source = source;
  return data;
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

// ---------- Shared goals (goals.ts) ----------

export interface GoalInfo {
  id: string;
  name: string;
  routine: Partial<RoutineDoc>;
  members: string[]; // profile uids, oldest first
}

function goalInfo(id: string, data: Record<string, unknown>): GoalInfo {
  return {
    id,
    name: typeof data.name === 'string' ? data.name : '',
    routine: (data.routine ?? {}) as Partial<RoutineDoc>,
    members: Array.isArray(data.members) ? (data.members as string[]) : [],
  };
}

const cleanName = (name: string) => name.trim().slice(0, GOAL_NAME_MAX);

/** Share `routine`: a new goal with this profile as its only member. Returns the goal id. */
export async function createGoal(profileUid: string, myName: string, routine: Routine): Promise<string> {
  const { goal_id: _ignored, created_at: _created, ...shared } = toDoc(routine);
  const now = new Date().toISOString();
  const ref = doc(collection(db, 'goals'));
  await setDoc(ref, { name: displayName(routine), routine: shared, members: [profileUid], created_by: profileUid, created_at: now });
  await setDoc(doc(db, 'goals', ref.id, 'members', profileUid), { name: cleanName(myName), joined_at: now, days: {}, updated_at: now });
  return ref.id;
}

/** The goal an invite link points to, or null if it is gone. Anyone signed in may read it (the link is the key). */
export async function getGoal(goalId: string): Promise<GoalInfo | null> {
  const snap = await getDoc(doc(db, 'goals', goalId));
  return snap.exists() ? goalInfo(snap.id, snap.data()) : null;
}

export class GoalFullError extends Error {
  constructor() {
    super(`This shared goal already has ${GOAL_MAX_PEOPLE} people.`);
  }
}

/** Add this profile to a goal (at most GOAL_MAX_PEOPLE people). Joining twice is fine. */
export async function joinGoal(goalId: string, profileUid: string, myName: string): Promise<GoalInfo> {
  const ref = doc(db, 'goals', goalId);
  const info = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('This invite link does not work any more.');
    const goal = goalInfo(snap.id, snap.data());
    if (goal.members.includes(profileUid)) return goal;
    if (goal.members.length >= GOAL_MAX_PEOPLE) throw new GoalFullError();
    const members = [...goal.members, profileUid];
    tx.update(ref, { members });
    return { ...goal, members };
  });
  // Already in it (joined before): keep the days and join date.
  const memberRef = doc(db, 'goals', goalId, 'members', profileUid);
  if (!(await getDoc(memberRef)).exists()) {
    const now = new Date().toISOString();
    await setDoc(memberRef, { name: cleanName(myName), joined_at: now, days: {}, updated_at: now });
  }
  return info;
}

/** Leave a goal. The last person to leave removes it. */
export async function leaveGoal(goalId: string, profileUid: string): Promise<void> {
  await deleteDoc(doc(db, 'goals', goalId, 'members', profileUid));
  const ref = doc(db, 'goals', goalId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return;
    const members = goalInfo(snap.id, snap.data()).members;
    if (!members.includes(profileUid)) return;
    const rest = members.filter((m) => m !== profileUid);
    if (rest.length === 0) tx.delete(ref);
    else tx.update(ref, { members: rest });
  });
}

/** This profile's seconds per day for the goal (replaces the whole map). */
/** Your name in a goal, after the account's name changes. */
export async function saveGoalMemberName(goalId: string, profileUid: string, name: string): Promise<void> {
  await updateDoc(doc(db, 'goals', goalId, 'members', profileUid), { name: cleanName(name), updated_at: new Date().toISOString() });
}

export async function saveGoalDays(goalId: string, profileUid: string, days: Record<string, number>): Promise<void> {
  await updateDoc(doc(db, 'goals', goalId, 'members', profileUid), { days, updated_at: new Date().toISOString() });
}

/**
 * Live updates of a goal: its member list, and each member's name and days.
 * `onGone` when the goal is deleted or this profile can no longer read it.
 */
export function watchGoal(
  goalId: string,
  onChange: (goal: GoalInfo, members: GoalMember[]) => void,
  onGone: () => void,
): () => void {
  let goal: GoalInfo | null = null;
  let members: GoalMember[] = [];
  const emit = () => {
    if (goal) onChange(goal, members.filter((m) => goal!.members.includes(m.uid)));
  };
  const stopGoal = onSnapshot(
    doc(db, 'goals', goalId),
    (snap) => {
      if (!snap.exists()) {
        onGone();
        return;
      }
      goal = goalInfo(snap.id, snap.data());
      emit();
    },
    () => onGone(),
  );
  const stopMembers = onSnapshot(
    collection(db, 'goals', goalId, 'members'),
    (snap) => {
      members = snap.docs.map((d) => {
        const data = d.data();
        return {
          uid: d.id,
          name: typeof data.name === 'string' ? data.name : '',
          joinedAt: typeof data.joined_at === 'string' ? data.joined_at : '',
          days: (data.days ?? {}) as Record<string, number>,
        };
      });
      emit();
    },
    () => onGone(),
  );
  return () => {
    stopGoal();
    stopMembers();
  };
}
