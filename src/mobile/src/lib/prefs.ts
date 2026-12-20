/**
 * Small things the phone remembers between launches:
 *  - whether the STATS / EDIT hint labels were already used (they fade after first use),
 *  - which routines already played today's "done" moment (once per routine per day).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { dayKey } from './stats';

const HINTS_KEY = 'hints.v1';
const CELEBRATED_KEY = 'celebrated.v1';

export interface Hints {
  stats: boolean;
  edit: boolean;
}

export async function loadHints(): Promise<Hints> {
  try {
    const raw = await AsyncStorage.getItem(HINTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Hints>) : {};
    return { stats: parsed.stats === true, edit: parsed.edit === true };
  } catch {
    return { stats: false, edit: false };
  }
}

export function saveHints(hints: Hints): Promise<void> {
  return AsyncStorage.setItem(HINTS_KEY, JSON.stringify(hints)).catch(() => undefined);
}

/** Routine ids that already celebrated today (a new day starts empty). */
export async function loadCelebratedToday(today: Date = new Date()): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(CELEBRATED_KEY);
    const parsed = raw ? (JSON.parse(raw) as { date?: string; ids?: string[] }) : {};
    return parsed.date === dayKey(today) && Array.isArray(parsed.ids) ? parsed.ids : [];
  } catch {
    return [];
  }
}

export function saveCelebratedToday(ids: string[], today: Date = new Date()): Promise<void> {
  return AsyncStorage.setItem(CELEBRATED_KEY, JSON.stringify({ date: dayKey(today), ids })).catch(() => undefined);
}

const GOAL_NAME_KEY = 'goalName.v1';

/** The name you last gave a shared goal (the others see it). */
export async function loadGoalName(): Promise<string> {
  try {
    return (await AsyncStorage.getItem(GOAL_NAME_KEY)) ?? '';
  } catch {
    return '';
  }
}

export function saveGoalName(name: string): Promise<void> {
  return AsyncStorage.setItem(GOAL_NAME_KEY, name.trim()).catch(() => undefined);
}
