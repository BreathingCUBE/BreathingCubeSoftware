/**
 * Breathing sounds in the browser (phone mode, no cube): the cube's soft
 * tones, a higher one as each breath in begins and a lower one as each
 * breath out begins. GlowCube calls playBreath() at the start of every
 * breath, so the tones stay in step with the light; Web Audio's own clock
 * times the breath out within it.
 */

import { breathPhases, type BreathPattern } from './routines';

const INHALE_HZ = 1200; // Same pitches and length as the cube (drivers/alarm.c).
const EXHALE_HZ = 900;
const TONE_SECONDS = 0.4;
const VOLUME = 0.15;
const MAX_LATE_SECONDS = 0.3; // Like the cube: skip a tone this late rather than play it off the beat.

let context: AudioContext | null = null;
let playing: OscillatorNode[] = [];
let generation = 0; // Bumped by stopBreathSounds, so a breath still waiting for audio is dropped.

function audio(): AudioContext | null {
  if (typeof window === 'undefined' || typeof window.AudioContext !== 'function') return null;
  context ??= new window.AudioContext();
  return context;
}

/** Call from a tap: some browsers (Safari) only let sound start in one. */
export function unlockBreathSound(): void {
  const ctx = audio();
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
}

function tone(ctx: AudioContext, hz: number, at: number): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = hz;
  // Swell up and back down, like the cube's tone.
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(VOLUME, at + TONE_SECONDS / 2);
  gain.gain.linearRampToValueAtTime(0, at + TONE_SECONDS);
  osc.connect(gain).connect(ctx.destination);
  osc.start(at);
  osc.stop(at + TONE_SECONDS + 0.02);
  playing.push(osc);
  osc.onended = () => {
    playing = playing.filter((o) => o !== osc);
  };
}

/** One breath: the breath-in tone now, the breath-out tone when breathing out begins. */
export function playBreath(pattern: BreathPattern): void {
  const ctx = audio();
  if (!ctx) return;
  const calledAt = performance.now();
  const mine = generation;
  const { inhale } = breathPhases(pattern);
  // Audio can take a moment to start (its clock stands still until then),
  // so time both tones from when this breath really began.
  const schedule = () => {
    if (mine !== generation) return;
    const late = (performance.now() - calledAt) / 1000;
    const now = ctx.currentTime + 0.02;
    if (late <= MAX_LATE_SECONDS) tone(ctx, INHALE_HZ, now);
    if (inhale - late > 0) tone(ctx, EXHALE_HZ, now + inhale - late);
  };
  if (ctx.state === 'running') schedule();
  else void ctx.resume().then(schedule, () => undefined);
}

/** Silence any tone still to come (the session ended or stopped breathing). */
export function stopBreathSounds(): void {
  generation++;
  for (const osc of playing) {
    try {
      osc.stop();
    } catch {
      // Already stopped.
    }
  }
  playing = [];
}
