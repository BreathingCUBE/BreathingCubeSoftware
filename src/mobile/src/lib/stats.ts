/**
 * Stats for the Stats screen, computed from session_history documents
 * ({task, elapsed_time, timestamp ISO string, task_color}). Same numbers as
 * the web stats page: total sessions, streak, total time, daily heatmap.
 */

export interface SessionDoc {
  task: string;
  elapsed_time: number;
  timestamp: string;
  task_color?: string;
  /** Set by the phone app when the task name matches a routine. */
  routine_id?: string;
}

export interface DayTotal {
  date: string; // YYYY-MM-DD, local time
  sessions: number;
  seconds: number;
}

/** Local calendar day of a timestamp. */
export function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function groupByDay(sessions: SessionDoc[]): Map<string, DayTotal> {
  const days = new Map<string, DayTotal>();
  for (const s of sessions) {
    const t = new Date(s.timestamp);
    if (Number.isNaN(t.getTime())) continue;
    const key = dayKey(t);
    const day = days.get(key) ?? { date: key, sessions: 0, seconds: 0 };
    day.sessions += 1;
    day.seconds += Math.max(0, Number(s.elapsed_time) || 0);
    days.set(key, day);
  }
  return days;
}

export function totals(sessions: SessionDoc[]) {
  const seconds = sessions.reduce((sum, s) => sum + Math.max(0, Number(s.elapsed_time) || 0), 0);
  return { sessions: sessions.length, hours: Math.floor(seconds / 3600), minutes: Math.floor((seconds % 3600) / 60) };
}

/** Consecutive days with a session, ending today (or yesterday if today has none yet). */
export function currentStreak(sessions: SessionDoc[], today: Date = new Date()): number {
  const days = groupByDay(sessions);
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (days.has(dayKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/** 0 (none) .. 4 (deep) intensity by minutes in a day. */
export function intensity(seconds: number): number {
  const minutes = seconds / 60;
  if (minutes <= 0) return 0;
  if (minutes < 10) return 1;
  if (minutes < 30) return 2;
  if (minutes < 60) return 3;
  return 4;
}

/**
 * Weeks (Monday first) covering the last `weeks` weeks up to today, newest
 * week last. Each cell is a DayTotal (zeros for empty days) or null for days
 * after today.
 */
export function heatmapWeeks(sessions: SessionDoc[], weeks = 26, today: Date = new Date()): (DayTotal | null)[][] {
  const days = groupByDay(sessions);
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const mondayOffset = (end.getDay() + 6) % 7;
  const start = new Date(end);
  start.setDate(end.getDate() - mondayOffset - (weeks - 1) * 7);
  const out: (DayTotal | null)[][] = [];
  const cursor = new Date(start);
  for (let w = 0; w < weeks; w++) {
    const week: (DayTotal | null)[] = [];
    for (let d = 0; d < 7; d++) {
      const key = dayKey(cursor);
      week.push(cursor > end ? null : days.get(key) ?? { date: key, sessions: 0, seconds: 0 });
      cursor.setDate(cursor.getDate() + 1);
    }
    out.push(week);
  }
  return out;
}

/** ISO timestamp in the server's format (Python isoformat with +00:00). */
export function isoNow(now: Date = new Date()): string {
  return now.toISOString().replace('Z', '+00:00');
}

// ---------- Habit view (stats page of the redesigned app) ----------
//
// A routine counts as done on a day once its sessions that day add up to
// DONE_SECONDS (2 minutes), whatever its goal time.

export const HABIT_DONE_SECONDS = 120;

export interface HabitRoutine {
  id: string;
  name: string;
}

export interface HabitDay {
  date: string; // YYYY-MM-DD, local
  seconds: number;
  done: boolean;
}

export interface HabitRow {
  id: string;
  days: HabitDay[]; // oldest first; the last one is today
  todaySeconds: number;
  doneToday: boolean;
  streak: number; // days in a row, ending today (or yesterday if today is not done yet)
  lastDoneDaysAgo: number | null;
}

const taskKey = (task: string) => task.trim().toLowerCase();

/** Which routine a session belongs to: its routine_id, else a routine with the same name. */
export function sessionRoutineId(s: SessionDoc, routines: HabitRoutine[]): string | null {
  if (s.routine_id && routines.some((r) => r.id === s.routine_id)) return s.routine_id;
  const key = taskKey(s.task ?? '');
  const match = routines.find((r) => taskKey(r.name || 'Untitled') === key);
  return match ? match.id : null;
}

function dayList(days: number, today: Date): string[] {
  const out: string[] = [];
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  cursor.setDate(cursor.getDate() - (days - 1));
  for (let i = 0; i < days; i++) {
    out.push(dayKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

/** Days in a row with done=true, ending today, or yesterday if today is not done (yet). */
export function streakOf(done: boolean[]): number {
  let i = done.length - 1;
  if (i >= 0 && !done[i]) i -= 1;
  let streak = 0;
  while (i >= 0 && done[i]) {
    streak += 1;
    i -= 1;
  }
  return streak;
}

/** Seconds per (day, key) where key is a routine id or, for unknown tasks, the task name. */
function secondsByDayAndKey(sessions: SessionDoc[], routines: HabitRoutine[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const s of sessions) {
    const t = new Date(s.timestamp);
    if (Number.isNaN(t.getTime())) continue;
    const day = dayKey(t);
    const key = sessionRoutineId(s, routines) ?? 'task:' + taskKey(s.task ?? '');
    const perKey = out.get(day) ?? new Map<string, number>();
    perKey.set(key, (perKey.get(key) ?? 0) + Math.max(0, Number(s.elapsed_time) || 0));
    out.set(day, perKey);
  }
  return out;
}

/** One row per routine for the last `days` days. */
export function habitRows(
  sessions: SessionDoc[], routines: HabitRoutine[], days = 28, today: Date = new Date(),
): HabitRow[] {
  const byDay = secondsByDayAndKey(sessions, routines);
  const keys = dayList(days, today);
  return routines.map((r) => {
    const list: HabitDay[] = keys.map((date) => {
      const seconds = byDay.get(date)?.get(r.id) ?? 0;
      return { date, seconds, done: seconds >= HABIT_DONE_SECONDS };
    });
    const doneFlags = list.map((d) => d.done);
    const last = doneFlags.lastIndexOf(true);
    const todayDay = list[list.length - 1];
    return {
      id: r.id,
      days: list,
      todaySeconds: todayDay.seconds,
      doneToday: todayDay.done,
      streak: streakOf(doneFlags),
      lastDoneDaysAgo: last < 0 ? null : list.length - 1 - last,
    };
  });
}

/** Overall day streak: a day counts when any task reached 2 minutes. Looks back up to `maxDays`. */
export function anyTaskStreak(
  sessions: SessionDoc[], routines: HabitRoutine[], today: Date = new Date(), maxDays = 400,
): number {
  const byDay = secondsByDayAndKey(sessions, routines);
  const flags = dayList(maxDays, today).map((date) => {
    const perKey = byDay.get(date);
    if (!perKey) return false;
    for (const seconds of perKey.values()) if (seconds >= HABIT_DONE_SECONDS) return true;
    return false;
  });
  return streakOf(flags);
}

/** All seconds logged today (any task). */
export function secondsToday(sessions: SessionDoc[], today: Date = new Date()): number {
  const key = dayKey(today);
  let total = 0;
  for (const s of sessions) {
    const t = new Date(s.timestamp);
    if (!Number.isNaN(t.getTime()) && dayKey(t) === key) total += Math.max(0, Number(s.elapsed_time) || 0);
  }
  return total;
}
