/**
 * Routines: what the user sets up in the app and sends to the cube.
 * Pure functions only (no Firebase, no React), so they run in plain Node tests.
 *
 * Firestore keeps them in user_profiles/{profileUid}.routines.{id}. Older
 * profiles only have the web app's `presets` (keyed by title); those are
 * converted once by presetsToRoutines().
 */

// Explicit .ts so the plain-Node unit tests can load this file too (Metro accepts it as well).
import { DEFAULT_COLOR, MAX_TASK_SECONDS, TASK_NAME_MAX, normalizeColor } from './protocol.ts';

/** Keys are the names the cube firmware uses (cube_app.c BREATH_SHAPES). */
export type BreathPattern = 'coherent' | 'box' | '478' | 'energize';

/**
 * Patterns the app no longer offers (removed 2026-12-14), and what routines
 * that used them become. The cube firmware still knows them, so modes
 * already on a cube keep working until the app syncs them.
 */
const RETIRED_PATTERNS: Record<string, BreathPattern> = { sigh: 'coherent', exhale: '478', triangle: 'box' };

/** A stored pattern name as one the app offers ('box' if unknown). */
export function patternOf(name: unknown): BreathPattern {
  if (typeof name !== 'string') return 'box';
  if (name in PATTERNS) return name as BreathPattern;
  return RETIRED_PATTERNS[name] ?? 'box';
}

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
  // Key 'coherent' kept: it is the name stored in routines and sent to the cube.
  coherent: {
    label: 'Resonant', title: 'Resonant breathing', detail: 'In 5 · out 5',
    why: 'Anxiety disorders; building stress resilience; emotional regulation.',
    // The LED chip has no 5 s step: 4 s + 1 s each way, at an even pace.
    segments: [[0.8, 4], [1, 1], [0.2, 4], [0, 1]],
  },
  box: {
    label: 'Box', title: 'Box breathing', detail: 'In 4 · hold 4 · out 4 · hold 4',
    why: 'Acute stress; pre-performance anxiety; moments requiring immediate composure.',
    segments: [[1, 4], [1, 4], [0, 4], [0, 4]],
  },
  '478': {
    label: '4-7-8', title: '4-7-8 breathing', detail: 'In 4 · hold 7 · out 8',
    why: 'Calm nervous system and winding down for sleep.',
    segments: [[1, 4], [1, 6], [1, 1], [0, 8]], // 7 s hold = 6 + 1 on the LED chip
  },
  energize: {
    label: 'Energize', title: 'Energize', detail: 'In 2 · out 1',
    why: 'A faster breathing rhythm intended to promote alertness and mental focus.',
    segments: [[1, 2], [0, 1]],
  },
};

/**
 * Seconds breathing in (any hold after it included) and breathing out (and
 * any hold after that): when the breathing sounds play. The cube times its
 * tones the same way (cube_app.c inhale_ms / exhale_ms; a unit test checks).
 */
export function breathPhases(pattern: BreathPattern): { inhale: number; exhale: number } {
  let level = 0;
  let inhale = 0;
  let total = 0;
  let out = false;
  for (const [target, seconds] of PATTERNS[pattern].segments) {
    if (target < level) out = true;
    if (!out) inhale += seconds;
    total += seconds;
    level = target;
  }
  return { inhale, exhale: total - inhale };
}

/** Order in the picker. */
export const PATTERN_ORDER: BreathPattern[] = ['coherent', 'box', '478', 'energize'];

/** A day counts as done once a routine reaches this many seconds (the 2-minute habit). */
export const DONE_SECONDS = 120;

/** Goal time is never below the 2-minute habit, never above the cube's limit. */
export const MIN_GOAL_MINUTES = 2;
export const MAX_GOAL_MINUTES = Math.floor(MAX_TASK_SECONDS / 60); // 999

/** 'timer' counts down to the goal; 'stopwatch' counts up until a double tap. */
export type RoutineMode = 'timer' | 'stopwatch';

/** Stopwatch colour change choices, in minutes (0 = keep one colour). */
export const COLOR_EVERY_CHOICES = [0, 1, 2, 5, 10, 15, 20, 30, 45, 60];
export const DEFAULT_COLOR_EVERY_MINUTES = 5;

export interface Routine {
  id: string;
  name: string;
  mode: RoutineMode;
  goalMinutes: number; // timer: when the cube chimes
  breatheMinutes: number; // breathing guide first (0..goal), then still light
  pattern: BreathPattern;
  color: string; // #rrggbbaa (same format as the cube and the web app)
  continueAfter: boolean; // keep glowing after the chime
  /** Stopwatch: minutes between colour changes (the next palette colour each time); 0 = never. */
  colorEveryMinutes: number;
  /** Stopwatch: a steady light instead of the breathing pattern. */
  stillLight: boolean;
  /** A soft tone as each breath in and out begins (on the cube, or the phone in phone mode). */
  breathSound: boolean;
  createdAt: string; // ISO, used for ordering
  /** Shared with up to 3 others (goals/{goalId} in Firestore); missing = just yours. */
  goalId?: string;
}

/** Shape stored in Firestore (snake_case like the rest of the database). */
export interface RoutineDoc {
  name: string;
  goal_time: number; // seconds
  breathe_time: number; // seconds
  pattern: string;
  color: string;
  continue_after: boolean;
  mode?: RoutineMode; // missing = timer (routines saved before stopwatch mode)
  color_every?: number; // seconds
  still_light?: boolean;
  breath_sound?: boolean;
  created_at: string;
  /** null after leaving a shared goal (a merged save would otherwise keep the old id). */
  goal_id?: string | null;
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
    pattern: patternOf(r.pattern),
    color: /^#[0-9a-f]{8}$/.test(normalizeColor(r.color ?? '')) ? normalizeColor(r.color) : DEFAULT_COLOR,
    continueAfter: r.continueAfter !== false,
    mode: r.mode === 'stopwatch' ? 'stopwatch' : 'timer',
    colorEveryMinutes: COLOR_EVERY_CHOICES.includes(r.colorEveryMinutes) ? r.colorEveryMinutes : DEFAULT_COLOR_EVERY_MINUTES,
    stillLight: r.stillLight === true,
    breathSound: r.breathSound === true,
    goalId: typeof r.goalId === 'string' && r.goalId ? r.goalId : undefined,
  };
}

/** A new routine: 2 minutes, all breathing, keep going after the chime. */
export function newRoutine(id: string, createdAt: string, name = ''): Routine {
  return {
    id, name, mode: 'timer', goalMinutes: 2, breatheMinutes: 2, pattern: 'box', color: DEFAULT_COLOR, continueAfter: true,
    colorEveryMinutes: DEFAULT_COLOR_EVERY_MINUTES, stillLight: false, breathSound: false, createdAt,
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
    mode: n.mode,
    color_every: n.colorEveryMinutes * 60,
    still_light: n.stillLight,
    breath_sound: n.breathSound,
    created_at: n.createdAt,
    goal_id: n.goalId ?? null,
  };
}

export function fromDoc(id: string, d: Partial<RoutineDoc>): Routine {
  const goal = Number(d.goal_time) || 120;
  return normalizeRoutine({
    id,
    name: typeof d.name === 'string' ? d.name : '',
    goalMinutes: goal / 60,
    breatheMinutes: (Number(d.breathe_time) || 0) / 60,
    pattern: patternOf(d.pattern),
    color: typeof d.color === 'string' ? d.color : DEFAULT_COLOR,
    continueAfter: d.continue_after !== false,
    mode: d.mode === 'stopwatch' ? 'stopwatch' : 'timer',
    colorEveryMinutes: d.color_every === undefined ? DEFAULT_COLOR_EVERY_MINUTES : (Number(d.color_every) || 0) / 60,
    stillLight: d.still_light === true,
    breathSound: d.breath_sound === true,
    createdAt: typeof d.created_at === 'string' ? d.created_at : '',
    goalId: typeof d.goal_id === 'string' ? d.goal_id : undefined,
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
      color: p.task_color ?? DEFAULT_COLOR,
      continueAfter: true,
      mode: 'timer',
      colorEveryMinutes: DEFAULT_COLOR_EVERY_MINUTES,
      stillLight: false,
      breathSound: false,
      createdAt: new Date(now + i).toISOString(),
    });
  });
}

/** A stopwatch with a steady light: no breathing animation. */
export const showsStillLight = (r: Pick<Routine, 'mode' | 'stillLight'>) => r.mode === 'stopwatch' && r.stillLight;

/** Does the light breathe at all (so breathing sounds apply)? */
export const breathes = (r: Pick<Routine, 'mode' | 'stillLight' | 'breatheMinutes'>) =>
  r.mode === 'stopwatch' ? !r.stillLight : r.breatheMinutes > 0;

/** The line under the routine name on home. */
export function routineSubtitle(r: Pick<Routine, 'mode' | 'stillLight' | 'pattern'>): string {
  if (r.mode !== 'stopwatch') return PATTERNS[r.pattern].title;
  return `Stopwatch · ${r.stillLight ? 'still light' : PATTERNS[r.pattern].label.toLowerCase()}`;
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
