/**
 * Shared goals: one routine done together by up to GOAL_MAX_PEOPLE people.
 * Pure functions only (no Firebase, no React), so they run in plain Node tests.
 *
 * Someone turns on "Shared goal" for a routine and sends the invite link.
 * Each person who opens it gets a copy of the routine on their own cube. A
 * day counts for the group once everyone in it has done the 2-minute habit
 * that day (HABIT_DONE_SECONDS, the same rule as a routine of your own).
 *
 * Firestore:
 *   goals/{goalId}                    { name, routine (RoutineDoc to copy), members: [profileUid] (oldest first),
 *                                       created_by, created_at }
 *   goals/{goalId}/members/{profileUid} { name, joined_at, days: { "YYYY-MM-DD": seconds }, updated_at }
 * Each person's app writes only its own member document: the seconds per
 * day (local dates) of its copy of the routine. Nobody sees anyone else's
 * session times, only these daily totals.
 */

// Explicit .ts so the plain-Node unit tests can load these files too.
import { dayKey, habitRows, HABIT_DONE_SECONDS, streakOf, type SessionDoc } from './stats.ts';

/** Four people: each one is a quarter of a day's dot, and everyone finishing stays likely enough. */
export const GOAL_MAX_PEOPLE = 4;
/** Room for a first and last name. */
export const GOAL_NAME_MAX = 40;

/** " Parry ", "Zhuo" -> "Parry Zhuo": the name typed when making an account, kept as typed. */
export function fullName(first: string, last: string): string {
  return [first, last].map((w) => w.trim().replace(/\s+/g, ' ')).filter(Boolean).join(' ').slice(0, GOAL_NAME_MAX);
}

/**
 * The name the others in a shared goal see, from the signed-in account:
 * its display name (Google gives one), else made from the email's first
 * part ("parry.zhuo@…" -> "Parry Zhuo"). The email itself is never shown.
 * null: no account, or nothing usable (then the app asks).
 */
export function accountGoalName(displayName: string | null | undefined, email: string | null | undefined): string | null {
  const shown = displayName?.trim();
  if (shown) return shown.slice(0, GOAL_NAME_MAX).trim();
  const local = email?.split('@')[0] ?? '';
  const words = local
    .split(/[._+-]+/)
    .map((w) => w.replace(/\d+/g, ''))
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
  const name = words.join(' ').slice(0, GOAL_NAME_MAX).trim();
  return name || null;
}
/** Where invite links open (the web app on Firebase Hosting). */
export const WEB_BASE = 'https://the-cube-7885.web.app';

export interface GoalMember {
  uid: string; // profile uid
  name: string;
  joinedAt: string; // ISO
  days: Record<string, number>; // local date -> seconds
}

export interface GoalPerson {
  uid: string;
  name: string; // "You" for this phone's profile
  isMe: boolean;
  seconds: number;
  done: boolean;
}

export interface GoalDay {
  date: string;
  /** Everyone who was in the goal that day, you first, then in the order they joined. */
  people: GoalPerson[];
  doneCount: number;
  allDone: boolean;
}

/** Local date someone joined (they only count from that day on). */
const joinDay = (m: GoalMember) => {
  const t = new Date(m.joinedAt);
  return Number.isNaN(t.getTime()) ? '' : dayKey(t);
};

/** You first, then the others in the order they joined. */
export function orderMembers(members: GoalMember[], myUid: string): GoalMember[] {
  return [...members].sort((a, b) => {
    if (a.uid === myUid) return -1;
    if (b.uid === myUid) return 1;
    return a.joinedAt < b.joinedAt ? -1 : a.joinedAt > b.joinedAt ? 1 : a.uid < b.uid ? -1 : 1;
  });
}

/** Who was in the goal on `date`, and who of them did 2 minutes. */
export function goalDay(members: GoalMember[], date: string, myUid: string): GoalDay {
  const people = orderMembers(members, myUid)
    .filter((m) => joinDay(m) <= date)
    .map((m): GoalPerson => {
      const seconds = Math.max(0, Number(m.days[date]) || 0);
      return { uid: m.uid, name: m.uid === myUid ? 'You' : m.name || 'Someone', isMe: m.uid === myUid, seconds, done: seconds >= HABIT_DONE_SECONDS };
    });
  const doneCount = people.filter((p) => p.done).length;
  return { date, people, doneCount, allDone: people.length > 0 && doneCount === people.length };
}

/** The note under a shared routine's name: the group's streak, or how many are done today. */
export function goalNote(today: GoalDay, streak: number): string {
  const n = today.people.length;
  if (n <= 1) return 'Just you so far';
  if (today.allDone) return streak > 1 ? `${streak} days together` : 'Together today';
  return `${today.doneCount} of ${n} today`;
}

/** Days in a row the whole group did it, ending today (or yesterday if today is not complete yet). */
export function goalStreak(members: GoalMember[], myUid: string, today: Date = new Date(), maxDays = 400): number {
  const flags: boolean[] = [];
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  cursor.setDate(cursor.getDate() - (maxDays - 1));
  for (let i = 0; i < maxDays; i++) {
    const day = goalDay(members, dayKey(cursor), myUid);
    // Only days with at least two people count as "together".
    flags.push(day.people.length >= 2 && day.allDone);
    cursor.setDate(cursor.getDate() + 1);
  }
  return streakOf(flags);
}

/**
 * Seconds per day of one routine, for this person's member document: the
 * days already stored, updated with what the loaded sessions show (they only
 * go back so far, and older days must not be lost).
 */
export function memberDays(
  stored: Record<string, number>, sessions: SessionDoc[], routine: { id: string; name: string }, days: number,
  today: Date = new Date(),
): Record<string, number> {
  const out: Record<string, number> = { ...stored };
  const row = habitRows(sessions, [routine], days, today)[0];
  for (const d of row.days) {
    if (d.seconds > 0) out[d.date] = Math.round(d.seconds);
    else delete out[d.date]; // Within the loaded window, no sessions means nothing that day.
  }
  return out;
}

export function sameDays(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

export const inviteLink = (goalId: string, base: string = WEB_BASE) => `${base}/join?g=${encodeURIComponent(goalId)}`;

/** The goal id in a pasted invite link (or a bare id); null if there is none. */
export function parseInvite(text: string): string | null {
  const t = text.trim();
  const fromLink = /[?&]g=([A-Za-z0-9]{10,40})/.exec(t);
  if (fromLink) return fromLink[1];
  return /^[A-Za-z0-9]{10,40}$/.test(t) ? t : null;
}

/** "You, Sam and Alex" */
export function namesText(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
