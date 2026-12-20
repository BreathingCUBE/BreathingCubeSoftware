/**
 * A session on the phone's screen, for people without a cube. It follows the
 * cube's own flow (see the firmware README):
 *   timer:     breathe for the breathing time, then a still light until the
 *              goal; then it finishes, or with "continue after timer" a dim
 *              light keeps counting until the person ends it.
 *   stopwatch: breathes (or a still light) and counts up until ended; the
 *              colour moves along the palette every `colorEveryMinutes`.
 * Like the cube, only sessions of 2 minutes or more are saved.
 * Pure functions only, so they run in plain Node tests.
 */

// Explicit .ts so the plain-Node unit tests can load these files too.
import { PALETTE } from './protocol.ts';
import { DONE_SECONDS, type Routine } from './routines.ts';

export type PracticeLight = 'breathe' | 'still' | 'dim' | 'off';

export interface PracticeState {
  light: PracticeLight;
  /** What the clock shows: time left before the goal, otherwise time so far. */
  clock: number;
  countingDown: boolean;
  /** The timer reached its goal and stopped by itself. */
  finished: boolean;
  /** Seconds the session is worth if it ends now. */
  seconds: number;
  /** Long enough to count (2 minutes). */
  counts: boolean;
  /** Colour now (#rrggbbaa): stopwatches can move along the palette. */
  color: string;
}

type PracticeRoutine = Pick<
  Routine, 'mode' | 'goalMinutes' | 'breatheMinutes' | 'continueAfter' | 'stillLight' | 'colorEveryMinutes' | 'color'
>;

export function practiceState(r: PracticeRoutine, elapsed: number): PracticeState {
  const t = Math.max(0, elapsed);
  if (r.mode === 'stopwatch') {
    return {
      light: r.stillLight ? 'still' : 'breathe',
      clock: t,
      countingDown: false,
      finished: false,
      seconds: t,
      counts: t >= DONE_SECONDS,
      color: stopwatchColor(r, t),
    };
  }
  const goal = r.goalMinutes * 60;
  if (t < goal) {
    return {
      light: t < r.breatheMinutes * 60 ? 'breathe' : 'still',
      clock: goal - t,
      countingDown: true,
      finished: false,
      seconds: t,
      counts: t >= DONE_SECONDS,
      color: r.color,
    };
  }
  if (r.continueAfter) {
    return { light: 'dim', clock: t, countingDown: false, finished: false, seconds: t, counts: t >= DONE_SECONDS, color: r.color };
  }
  // Finished at the goal: saved at the goal time, like the cube.
  return { light: 'off', clock: 0, countingDown: true, finished: true, seconds: goal, counts: goal >= DONE_SECONDS, color: r.color };
}

function stopwatchColor(r: PracticeRoutine, t: number): string {
  if (r.colorEveryMinutes <= 0) return r.color;
  const start = PALETTE.indexOf(r.color);
  if (start < 0) return r.color;
  const steps = Math.floor(t / (r.colorEveryMinutes * 60));
  return PALETTE[(start + steps) % PALETTE.length];
}
