/**
 * Turns the cube's Status updates into finished sessions to save in
 * session_history. Works for sessions started from the app and from a double
 * tap on the cube, as long as the phone is connected when the session ends.
 *
 * Elapsed time: the cube's status carries `elapsed` (seconds) when it changes
 * state, so the tracker remembers when the session started and measures the
 * end on the phone clock. A session that rang (`done`) counts as its full
 * preset time, matching what the cube timed.
 */

import type { CubeStatus } from './protocol';

export interface FinishedSession {
  task: string;
  elapsed_time: number; // seconds, same field name as the Flask server
  task_color?: string;
  endedAt: number; // ms since epoch
}

/** Sessions shorter than this are ignored (accidental start/stop). */
export const MIN_SESSION_SECONDS = 5;

export class SessionTracker {
  private startedAt: number | null = null;
  private task = '';
  private preset = 0;
  private done = false;
  private continueAfter = false;
  private color: string | undefined;

  /** Colour of the preset the app last started, saved with the session. */
  setColor(color: string | undefined) {
    this.color = color;
  }

  get running(): boolean {
    return this.startedAt !== null;
  }

  /** Seconds since the running session started, or 0. */
  elapsedSeconds(now: number = Date.now()): number {
    return this.startedAt === null ? 0 : Math.max(0, Math.floor((now - this.startedAt) / 1000));
  }

  /** Feed every status update; returns a session when one just ended. */
  update(status: CubeStatus, now: number = Date.now()): FinishedSession | null {
    if (status.mode === 'START') {
      const startedAt = now - (status.elapsed ?? 0) * 1000;
      if (this.startedAt === null) {
        this.startedAt = startedAt;
        this.done = false;
      } else if ((status.elapsed ?? 0) === 0 && !status.done && this.elapsedSeconds(now) > 2) {
        // A new focus replaced the running one: close the old session.
        const ended = this.finish(now);
        this.startedAt = startedAt;
        this.done = false;
        this.task = status.task ?? '';
        this.preset = status.preset ?? 0;
        return ended;
      }
      this.task = status.task ?? this.task;
      this.preset = status.preset ?? this.preset;
      if (typeof status.continue === 'boolean') this.continueAfter = status.continue;
      if (status.done) this.done = true;
      return null;
    }
    if (status.mode === 'RESET' && this.startedAt !== null) {
      // The cube finished by itself ("continue" off): RESET with done=true.
      if (status.done) {
        this.done = true;
        if (typeof status.preset === 'number') this.preset = status.preset;
        if (typeof status.continue === 'boolean') this.continueAfter = status.continue;
      }
      return this.finish(now);
    }
    return null;
  }

  /** The link dropped: we can no longer see the end of this session. */
  forget() {
    this.startedAt = null;
    this.done = false;
  }

  private finish(now: number): FinishedSession | null {
    const measured = this.elapsedSeconds(now);
    // A session that rang counts as its goal time: the cube stopped there.
    // With "continue after timer" the cube kept going, so the measured time counts.
    const elapsed = this.done && this.preset > 0
      ? (this.continueAfter ? Math.max(this.preset, measured) : this.preset)
      : measured;
    this.startedAt = null;
    this.done = false;
    if (elapsed < MIN_SESSION_SECONDS) return null;
    return { task: this.task || 'Focus', elapsed_time: elapsed, task_color: this.color, endedAt: now };
  }
}
