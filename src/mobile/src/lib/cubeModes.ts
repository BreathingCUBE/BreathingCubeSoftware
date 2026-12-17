/**
 * The cube's 5 mode slots and its session log, as pure functions (plain Node
 * tests load this file too).
 *
 * Modes: the person picks up to 5 routines to keep on the cube. On the cube,
 * a tap on the top then a tap on the side switches to the next mode. The app
 * keeps which routine sits in which slot (Firestore, user_profiles.cube_modes)
 * and copies each slot to the cube with {"cmd":"mode","slot":n,...}. Every
 * stored change raises the cube's "mv" (mode version); the app remembers the
 * mv it last saw and what it wrote to each slot, so it only resends what
 * changed, and resends everything if the cube's mv is not the one it knows
 * (cube reset, or changed by another phone).
 *
 * Sessions: the cube keeps every session of 2 minutes or more in flash until
 * the app has saved it. The app reads a page (Sessions characteristic),
 * saves each one under a fixed id (cubeId-seq, so a retry never duplicates),
 * then sends {"cmd":"ack","upto":seq} and the cube deletes them.
 */

import { MAX_COMMAND_BYTES, PALETTE, normalizeColor, settingsCommand, type CubeStatus } from './protocol.ts';
import { displayName, routineForTask, type Routine } from './routines.ts';
import { isoNow, type SessionDoc } from './stats.ts';

export const CUBE_SLOTS = 5;

/** Routine id in each cube slot (null = empty). Always CUBE_SLOTS long. */
export type CubeModes = (string | null)[];

export function emptyModes(): CubeModes {
  return Array.from({ length: CUBE_SLOTS }, () => null);
}

/** Clean data read from Firestore: right length, only existing routines, no duplicates. */
export function normalizeModes(raw: unknown, routineIds: string[]): CubeModes {
  const out = emptyModes();
  if (!Array.isArray(raw)) return out;
  const known = new Set(routineIds);
  const seen = new Set<string>();
  for (let i = 0; i < CUBE_SLOTS; i++) {
    const id = raw[i];
    if (typeof id === 'string' && known.has(id) && !seen.has(id)) {
      out[i] = id;
      seen.add(id);
    }
  }
  return out;
}

export const slotOf = (modes: CubeModes, id: string) => modes.indexOf(id);
export const freeSlot = (modes: CubeModes) => modes.indexOf(null);
export const usedCount = (modes: CubeModes) => modes.filter((m) => m !== null).length;

/**
 * First setup: the routine the cube is using now (by name) goes in the slot
 * the cube has active, so nothing changes on the cube; otherwise the first routine.
 */
export function defaultModes(routines: Routine[], status: CubeStatus | null): CubeModes {
  const modes = emptyModes();
  const current = (status?.task && routineForTask(routines, status.task)) || routines[0];
  if (!current) return modes;
  const slot = typeof status?.slot === 'number' && status.slot >= 0 && status.slot < CUBE_SLOTS ? status.slot : 0;
  modes[slot] = current.id;
  return modes;
}

/** Colours of the routines on the cube, leaving out `exceptIds`. */
export function takenColors(modes: CubeModes, routines: Routine[], exceptIds: (string | null)[] = []): Set<string> {
  const taken = new Set<string>();
  for (const id of modes) {
    if (!id || exceptIds.includes(id)) continue;
    const r = routines.find((x) => x.id === id);
    if (r) taken.add(normalizeColor(r.color));
  }
  return taken;
}

/** The first palette colour no other cube mode uses. */
export function freeColor(taken: Set<string>): string | null {
  return PALETTE.find((c) => !taken.has(c)) ?? null;
}

/**
 * Put `id` on the cube (in `slot`, or the first empty one) and keep every
 * mode's colour different. Returns the new slots, the slot used, and a new
 * colour for the routine if its own was taken. null: no room (cube full).
 */
export function placeOnCube(
  modes: CubeModes, routines: Routine[], id: string, slot?: number,
): { modes: CubeModes; slot: number; recolor: string | null } | null {
  const existing = slotOf(modes, id);
  const target = existing >= 0 ? existing : slot ?? freeSlot(modes);
  if (target < 0 || target >= CUBE_SLOTS) return null;
  // Already on the cube: it stays in its slot.
  const next = [...modes];
  next[target] = id;
  const routine = routines.find((r) => r.id === id);
  const taken = takenColors(next, routines, [id]);
  const recolor = routine && taken.has(normalizeColor(routine.color)) ? freeColor(taken) : null;
  return { modes: next, slot: target, recolor };
}

/**
 * Take `id` off the cube. The cube always keeps at least one mode, so the
 * last one is only replaced (by `fallbackId`) or kept. null: not allowed.
 */
export function removeFromCube(modes: CubeModes, id: string, fallbackId?: string): CubeModes | null {
  const slot = slotOf(modes, id);
  if (slot < 0) return modes;
  const next = [...modes];
  next[slot] = null;
  if (usedCount(next) > 0) return next;
  if (!fallbackId || fallbackId === id) return null;
  next[slot] = fallbackId;
  return next;
}

// ---------- Copying the slots to the cube ----------

/** What a slot should hold, as the JSON of a mode's fields (the same keys as a settings payload). */
export function modeFields(r: Routine): string {
  return settingsCommand({
    name: displayName(r),
    goalSeconds: r.goalMinutes * 60,
    color: r.color,
    breatheSeconds: r.breatheMinutes * 60,
    pattern: r.pattern,
    continueAfter: r.continueAfter,
    stopwatch: r.mode === 'stopwatch',
    colorEverySeconds: r.colorEveryMinutes * 60,
    stillLight: r.stillLight,
    breathSound: r.breathSound,
  });
}

export function desiredSlots(modes: CubeModes, routines: Routine[]): (string | null)[] {
  return modes.map((id) => {
    const r = id ? routines.find((x) => x.id === id) : undefined;
    return r ? modeFields(r) : null;
  });
}

/** Marks a slot whose content on the cube is not known (resend it). */
export const UNKNOWN = '?';

/** What the app last wrote to the cube: its mode version then, and each slot's fields. */
export interface SyncRecord {
  mv: number;
  slots: (string | null)[];
}

function knownSlots(record: SyncRecord | null, cubeMv: number): (string | null)[] {
  if (record && record.mv === cubeMv && record.slots.length === CUBE_SLOTS) return record.slots;
  return Array.from({ length: CUBE_SLOTS }, () => UNKNOWN);
}

/**
 * The next slot to write, or null when the cube matches. Slots to fill go
 * first and slots to empty last, so the cube never runs out of modes on the
 * way (it refuses to clear its last one).
 */
export function nextSyncStep(
  desired: (string | null)[], record: SyncRecord | null, cubeMv: number,
): { slot: number; fields: string | null } | null {
  if (desired.every((d) => d === null)) return null;
  const known = knownSlots(record, cubeMv);
  for (let i = 0; i < CUBE_SLOTS; i++) {
    if (desired[i] !== null && known[i] !== desired[i]) return { slot: i, fields: desired[i] };
  }
  for (let i = 0; i < CUBE_SLOTS; i++) {
    if (desired[i] === null && known[i] !== null) return { slot: i, fields: null };
  }
  return null;
}

/** The record after the cube accepted a step (`newMv` from its answer). */
export function applySyncStep(
  record: SyncRecord | null, cubeMvBefore: number, step: { slot: number; fields: string | null }, newMv: number,
): SyncRecord {
  const slots = [...knownSlots(record, cubeMvBefore)];
  slots[step.slot] = step.fields;
  return { mv: newMv, slots };
}

/** The command for a step (without the id, which the link adds). */
export function modeCommandBody(step: { slot: number; fields: string | null }): Record<string, unknown> {
  if (step.fields === null) return { cmd: 'mode', slot: step.slot, clear: true };
  return { cmd: 'mode', slot: step.slot, ...(JSON.parse(step.fields) as Record<string, unknown>) };
}

/** Bytes of a command with an id as large as the app sends: must fit the cube's buffer. */
export function commandBytes(body: Record<string, unknown>): number {
  return new TextEncoder().encode(JSON.stringify({ ...body, id: 99999 })).length;
}
export const fitsCube = (body: Record<string, unknown>) => commandBytes(body) <= MAX_COMMAND_BYTES;

// ---------- Session log ----------

export interface CubeSession {
  q: number; // seq, never reused by this cube
  t: number; // start, Unix seconds; 0 = the cube did not know the time
  u: number; // start, seconds since boot
  b: number; // boot number
  d: number; // duration, seconds
  n: string; // task name
}

export interface SessionsPage {
  pending: number;
  boot: number;
  up: number;
  clock: boolean;
  s: CubeSession[];
}

export function parseSessionsPage(text: string): SessionsPage | null {
  try {
    const v = JSON.parse(text) as Partial<SessionsPage>;
    if (!v || typeof v !== 'object' || typeof v.pending !== 'number' || !Array.isArray(v.s)) return null;
    const s = v.s.filter(
      (x): x is CubeSession => !!x && typeof x.q === 'number' && typeof x.d === 'number' && typeof x.n === 'string',
    );
    return { pending: v.pending, boot: Number(v.boot) || 0, up: Number(v.up) || 0, clock: v.clock === true, s };
  } catch {
    return null;
  }
}

/** Firestore id for a cube session: the same session always gets the same id. */
export const cubeSessionDocId = (cubeId: string, q: number) => `${cubeId}-${q}`;

export interface CubeSessionDoc extends SessionDoc {
  source: 'cube';
  cube_seq: number;
  /** The cube had no clock for this session (reset before the app set it); timestamp = when the app got it. */
  time_unknown?: true;
}

/** A logged session as a session_history document, matched to a routine by name. */
export function cubeSessionDoc(s: CubeSession, routines: Routine[], now: Date = new Date()): CubeSessionDoc {
  const routine = routineForTask(routines, s.n);
  const doc: CubeSessionDoc = {
    task: s.n || 'Focus',
    elapsed_time: Math.max(0, Math.round(s.d)),
    timestamp: isoNow(s.t > 0 ? new Date(s.t * 1000) : now),
    source: 'cube',
    cube_seq: s.q,
  };
  if (s.t <= 0) doc.time_unknown = true;
  if (routine) {
    doc.routine_id = routine.id;
    doc.task_color = normalizeColor(routine.color);
  }
  return doc;
}

/** Add newly saved sessions to the list on screen (newest first, no duplicates). */
export function mergeSessions(list: SessionDoc[], added: SessionDoc[]): SessionDoc[] {
  const key = (s: SessionDoc) =>
    'cube_seq' in s ? `q${(s as CubeSessionDoc).cube_seq}` : `${s.timestamp}|${s.task}|${s.elapsed_time}`;
  const seen = new Set(list.map(key));
  const merged = [...list, ...added.filter((s) => !seen.has(key(s)))];
  return merged.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}
