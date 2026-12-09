/**
 * Shared goals (lib/goals.ts): live member lists and daily totals for every
 * shared routine, and keeping this profile's own daily totals up to date in
 * its member document. Sits inside CubeProvider and uses its routines and
 * sessions.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { GOAL_MAX_PEOPLE, memberDays, sameDays, type GoalMember } from '@/lib/goals';
import { loadGoalName, saveGoalName } from '@/lib/prefs';
import * as repo from '@/lib/repo';
import { fromDoc } from '@/lib/routines';
import { SESSIONS_DAYS, useCube } from '@/state/CubeContext';

/** Daily totals are written this long after the last change. */
const SAVE_DELAY_MS = 2000;
/**
 * Days of sessions trusted to be complete: a day inside this window with no
 * sessions really had none (a little short of what CubeContext loads).
 */
const DAYS_WINDOW = SESSIONS_DAYS - 2;

export interface GoalView {
  id: string;
  name: string;
  /** In the goal now. Your own days come from this phone's sessions (newer than what is saved). */
  members: GoalMember[];
  full: boolean;
  /** Deleted, or you were removed from it: the routine is just yours again once you leave. */
  gone?: boolean;
}

interface GoalsValue {
  /** Shared goals of this profile's routines, by goal id (missing until loaded, or if gone). */
  goals: Map<string, GoalView>;
  myUid: string | null;
  /** The name last given to a shared goal, to fill in the next time. */
  savedName: string;
  /** Share a routine: returns the new goal's id once it exists. */
  createGoal: (routineId: string, myName: string) => Promise<string>;
  /** Join from an invite: adds a copy of the routine. Returns its id. */
  joinGoal: (goalId: string, myName: string) => Promise<string>;
  /** Stop sharing a routine (the routine and its history stay). */
  leaveGoal: (routineId: string) => Promise<void>;
}

const GoalsContext = createContext<GoalsValue | null>(null);

export function GoalsProvider({ children }: { children: React.ReactNode }) {
  const cube = useCube();
  const myUid = cube.profileUid;
  const [goals, setGoals] = useState<Map<string, GoalView>>(new Map());
  const [savedName, setSavedName] = useState('');
  const routinesRef = useRef(cube.routines);
  useEffect(() => {
    routinesRef.current = cube.routines;
  }, [cube.routines]);

  useEffect(() => {
    loadGoalName().then(setSavedName);
  }, []);

  // Watch every goal one of the routines belongs to.
  const goalIds = useMemo(
    () => [...new Set(cube.routines.map((r) => r.goalId).filter((id): id is string => !!id))].sort(),
    [cube.routines],
  );
  const goalKey = goalIds.join(',');
  useEffect(() => {
    if (!myUid || goalIds.length === 0) return;
    const stops = goalIds.map((id) =>
      repo.watchGoal(
        id,
        (goal, members) =>
          setGoals((old) => {
            const next = new Map(old);
            next.set(id, { id, name: goal.name, members, full: goal.members.length >= GOAL_MAX_PEOPLE });
            return next;
          }),
        () =>
          setGoals((old) => {
            const next = new Map(old);
            next.set(id, { id, name: '', members: [], full: false, gone: true });
            return next;
          }),
      ),
    );
    return () => stops.forEach((stop) => stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalKey, myUid]);

  // Your own days, from the loaded sessions (never before they have loaded,
  // or every day would look empty).
  const live = useMemo(() => {
    const out = new Map<string, GoalView>();
    for (const [id, goal] of goals) {
      // Only goals one of the routines is still in (left or deleted ones linger in `goals`).
      const routine = cube.routines.find((r) => r.goalId === id);
      if (!routine || !myUid) continue;
      const me = goal.members.find((m) => m.uid === myUid);
      if (!me || !cube.sessionsLoaded) {
        out.set(id, goal);
        continue;
      }
      const days = memberDays(me.days, cube.sessions, routine, DAYS_WINDOW);
      out.set(id, { ...goal, members: goal.members.map((m) => (m.uid === myUid ? { ...m, days } : m)) });
    }
    return out;
  }, [goals, myUid, cube.sessionsLoaded, cube.sessions, cube.routines]);

  // Save them to your member document a moment after they change.
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    if (!myUid) return;
    for (const [id, goal] of live) {
      const stored = goals.get(id)?.members.find((m) => m.uid === myUid)?.days;
      const next = goal.members.find((m) => m.uid === myUid)?.days;
      if (!stored || !next || sameDays(stored, next)) continue;
      const pending = timers.current.get(id);
      if (pending) clearTimeout(pending);
      timers.current.set(
        id,
        setTimeout(() => {
          timers.current.delete(id);
          repo.saveGoalDays(id, myUid, next).catch(() => undefined); // Tried again on the next change.
        }, SAVE_DELAY_MS),
      );
    }
  }, [live, goals, myUid]);

  // The account's name changed: show the new one in every goal you are in.
  const accountName = cube.account?.name ?? null;
  const renamed = useRef(new Set<string>());
  useEffect(() => {
    if (!myUid || !accountName) return;
    for (const [id, goal] of goals) {
      const me = goal.members.find((m) => m.uid === myUid);
      const key = `${id}:${accountName}`;
      if (!me || me.name === accountName || renamed.current.has(key)) continue;
      renamed.current.add(key);
      repo.saveGoalMemberName(id, myUid, accountName).catch(() => renamed.current.delete(key));
    }
  }, [goals, myUid, accountName]);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((t) => clearTimeout(t));
  }, []);

  const rememberName = useCallback((name: string) => {
    setSavedName(name.trim());
    saveGoalName(name);
  }, []);

  const { updateRoutine, createRoutine } = cube;

  const createGoal = useCallback(
    async (routineId: string, myName: string) => {
      const routine = routinesRef.current.find((r) => r.id === routineId);
      if (!myUid || !routine) throw new Error('Set up the app first.');
      const goalId = await repo.createGoal(myUid, myName, routine);
      updateRoutine(routineId, { goalId });
      rememberName(myName);
      return goalId;
    },
    [myUid, updateRoutine, rememberName],
  );

  const joinGoal = useCallback(
    async (goalId: string, myName: string) => {
      if (!myUid) throw new Error('Set up the app first.');
      const goal = await repo.joinGoal(goalId, myUid, myName);
      rememberName(myName);
      const existing = routinesRef.current.find((r) => r.goalId === goalId);
      if (existing) return existing.id;
      // A copy of the shared routine, as this person's own.
      const routine = createRoutine();
      const copy = fromDoc(routine.id, { ...goal.routine, name: goal.name || goal.routine.name, created_at: routine.createdAt });
      updateRoutine(routine.id, { ...copy, id: routine.id, createdAt: routine.createdAt, goalId });
      return routine.id;
    },
    [myUid, createRoutine, updateRoutine, rememberName],
  );

  const leaveGoal = useCallback(
    async (routineId: string) => {
      const routine = routinesRef.current.find((r) => r.id === routineId);
      if (!routine?.goalId || !myUid) return;
      await repo.leaveGoal(routine.goalId, myUid);
      updateRoutine(routineId, { goalId: undefined });
    },
    [myUid, updateRoutine],
  );

  const value = useMemo<GoalsValue>(
    () => ({ goals: live, myUid, savedName, createGoal, joinGoal, leaveGoal }),
    [live, myUid, savedName, createGoal, joinGoal, leaveGoal],
  );
  return <GoalsContext.Provider value={value}>{children}</GoalsContext.Provider>;
}

export function useGoals(): GoalsValue {
  const value = useContext(GoalsContext);
  if (!value) throw new Error('useGoals must be used inside <GoalsProvider>');
  return value;
}
