/**
 * Breathing sounds in phone mode. Only the browser plays them
 * (breathSound.web.ts); the native app has no audio library yet, and with
 * a cube the cube plays them itself.
 */

import type { BreathPattern } from './routines';

export function unlockBreathSound(): void {}

export function playBreath(_pattern: BreathPattern): void {}

export function stopBreathSounds(): void {}
