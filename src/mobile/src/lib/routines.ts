/**
 * Routines: what the user sets up in the app and sends to the cube.
 * Pure functions only (no Firebase, no React), so they run in plain Node tests.
 *
 * Firestore keeps them in user_profiles/{profileUid}.routines.{id}. Older
 * profiles only have the web app's `presets` (keyed by title); those are
 * converted once by presetsToRoutines().
 */

// Explicit .ts so the plain-Node unit tests can load this file too (Metro accepts it as well).
import { MAX_TASK_SECONDS, PALETTE, TASK_NAME_MAX, normalizeColor } from './protocol.ts';

/** Keys are the names the cube firmware uses (cube_app.c BREATH_SHAPES). */
export type BreathPattern = 'coherent' | 'sigh' | 'box' | '478' | 'exhale' | 'triangle' | 'energize';

export interface PatternInfo {
  label: string; // picker card
  title: string; // under the routine name on home
  detail: string; // the timing in words
  why: string; // when to choose it
  /**
   * The light's shape for one breath, exactly as the cube draws it: steps of
   * [level 0..1, seconds], starting from dark. Only LP5814 step lengths are
   * possible (1, 2, 4, 6 or 8 s here) and at most four steps (a unit test
   * checks this against the firmware).
   */
  segments: [number, number][];
}

export const PATTERNS: Record<BreathPattern, PatternInfo> = {
  coherent: {
    label: 'Coherent', title: 'Coherent breathing', detail: 'In 6 · out 6',
    why: 'Everyday calm. About 5 breaths a minute, the pace most studied for heart rate variability.',
    // 6/6 rather than 5.5/5.5: the cube's LED chip has no 5.5 s step.
    segments: [[1, 6], [0, 6]],
  },
  sigh: {
    label: 'Sigh', title: 'Cyclic sighing', detail: 'In 2 · top-up 1 · out 6',
    why: 'A quick reset when stressed. Lifted mood the most in a 2023 Stanford study.',
    segments: [[0.7, 2], [1, 1], [0, 6]],
  },
  box: {
    label: 'Box', title: 'Box breathing', detail: 'In 4 · hold 4 · out 4 · hold 4',
    why: 'Steady focus under pressure. An even rhythm that is easy to keep.',
    segments: [[1, 4], [1, 4], [0, 4], [0, 4]],
  },
  '478': {
    label: '4-7-8', title: '4-7-8 breathing', detail: 'In 4 · hold 7 · out 8',
    why: 'Winding down for sleep. Popular, though there is little research on it.',
    segments: [[1, 4], [1, 6], [1, 1], [0, 8]], // 7 s hold = 6 + 1 on the LED chip
  },
  exhale: {
    label: 'Long exhale', title: 'Long exhale', detail: 'In 4 · out 8',
    why: 'Settling nerves. Like 4-7-8 but with no hold, so easier for most people.',
    segments: [[1, 4], [0, 8]],
  },
  triangle: {
    label: 'Triangle', title: 'Triangle breathing', detail: 'In 4 · hold 4 · out 4',
    why: 'A gentler box for beginners: no hold with empty lungs.',
    segments: [[1, 4], [1, 4], [0, 4]],
  },
  energize: {
    label: 'Energize', title: 'Energizing breath', detail: 'In 4 · out 2',
    why: 'A gentle wake-up: longer in than out. Weaker evidence; stop if light-headed.',
    segments: [[1, 4], [0, 2]],
  },
};

/** Order in the picker: everyday first, special purposes after. */
export const PATTERN_ORDER: BreathPattern[] = ['coherent', 'sigh', 'box', '478', 'exhale', 'triangle', 'energize'];

/** A day counts as done once a routine reaches this many seconds (the 2-minute habit). */
export const DONE_SECONDS = 120;

/** Goal time is never below the 2-minute habit, never above the cube's limit. */
export const MIN_GOAL_MINUTES = 2;
export const MAX_GOAL_MINUTES = Math.floor(MAX_TASK_SECONDS / 60); // 999

export interface Routine {
  id: string;
  name: string;
  goalMinutes: number; // when the cube chimes
  breatheMinutes: number; // breathing guide first (0..goal), then still light
  pattern: BreathPattern;
  color: string; // #rrggbbaa (same format as the cube and the web app)
  continueAfter: boolean; // keep glowing after the chime
  createdAt: string; // ISO, used for ordering
}

/** Shape stored in Firestore (snake_case like the rest of the database). */
export interface RoutineDoc {
  name: string;
  goal_time: number; // seconds
  breathe_time: number; // seconds
  pattern: string;
  color: string;
  continue_after: boolean;
  created_at: string;
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Fix any out-of-range values (also used for data read from Firestore). */
export function normalizeRoutine(r: Routine): Routine {
  const goalMinutes = clampInt(r.goalMinutes, MIN_GOAL_MINUTES, MAX_GOAL_MINUTES);
  return {
    ...r,
    name: (r.name ?? '').slice(0, TASK_NAME_MAX),
    goalMinutes,
    breatheMinutes: clampInt(r.breatheMinutes, 0, goalMinutes),
    pattern: r.pattern in PATTERNS ? r.pattern : 'box',
    color: /^#[0-9a-f]{8}$/.test(normalizeColor(r.color ?? '')) ? normalizeColor(r.color) : PALETTE[0],
    continueAfter: r.continueAfter !== false,
  };
}

/** A new routine: 2 minutes, all breathing, keep going after the chime. */
export function newRoutine(id: string, createdAt: string, name = ''): Routine {
  return {
    id, name, goalMinutes: 2, breatheMinutes: 2, pattern: 'box', color: PALETTE[0], continueAfter: true, createdAt,
  };
}

/** Field-path-safe id for routines.{id}. */
export function makeRoutineId(now: number = Date.now(), random: number = Math.random()): string {
  return 'r' + now.toString(36) + Math.floor(random * 36 ** 4).toString(36).padStart(4, '0');
}

export function toDoc(r: Routine): RoutineDoc {
  const n = normalizeRoutine(r);
  return {
    name: n.name.trim(),
    goal_time: n.goalMinutes * 60,
    breathe_time: n.breatheMinutes * 60,
    pattern: n.pattern,
    color: n.color,
    continue_after: n.continueAfter,
    created_at: n.createdAt,
  };
}

export function fromDoc(id: string, d: Partial<RoutineDoc>): Routine {
  const goal = Number(d.goal_time) || 120;
  return normalizeRoutine({
    id,
    name: typeof d.name === 'string' ? d.name : '',
    goalMinutes: goal / 60,
    breatheMinutes: (Number(d.breathe_time) || 0) / 60,
    pattern: (d.pattern as BreathPattern) ?? 'box',
    color: typeof d.color === 'string' ? d.color : PALETTE[0],
    continueAfter: d.continue_after !== false,
    createdAt: typeof d.created_at === 'string' ? d.created_at : '',
  });
}

/** Oldest first, so new routines appear at the end of the carousel. */
export function sortRoutines(list: Routine[]): Routine[] {
  return [...list].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
}

/** One-time conversion of the web app's presets ({task_name, task_time, task_color}). */
export function presetsToRoutines(
  presets: Record<string, { task_name?: string; task_time?: number; task_color?: string }>,
  now: number = Date.now(),
): Routine[] {
  return Object.entries(presets).map(([key, p], i) => {
    const goal = Math.max(MIN_GOAL_MINUTES, Math.round((Number(p.task_time) || 120) / 60));
    return normalizeRoutine({
      id: makeRoutineId(now + i, (i + 1) / 1000),
      name: p.task_name ?? key,
      goalMinutes: goal,
      breatheMinutes: Math.min(goal, 2),
      pattern: 'box',
      color: p.task_color ?? PALETTE[0],
      continueAfter: true,
      createdAt: new Date(now + i).toISOString(),
    });
  });
}

/** Name shown on screen and sent to the cube. */
export function displayName(r: Pick<Routine, 'name'>): string {
  return r.name.trim() || 'Untitled';
}

/** Match a session's task name (from the cube) to a routine. */
export function routineForTask(routines: Routine[], task: string): Routine | undefined {
  const t = task.trim().toLowerCase();
  return routines.find((r) => displayName(r).toLowerCase() === t);
}
