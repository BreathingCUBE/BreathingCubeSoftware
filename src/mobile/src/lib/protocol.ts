/**
 * Breathing Cube BLE protocol (must match src/cube/drivers/bleManager.py and
 * src/cube/drivers/cubeCommands.py). Pure functions only, so it can be unit
 * tested with plain Node.
 */

export const CUBE_NAME_PREFIX = 'BreathingCube';
export const SERVICE_UUID = '6e2a0001-8f3b-4c1a-9b4e-2f1c0b5e7a10';
export const COMMAND_UUID = '6e2a0002-8f3b-4c1a-9b4e-2f1c0b5e7a10';
export const STATUS_UUID = '6e2a0003-8f3b-4c1a-9b4e-2f1c0b5e7a10';
/** Read only: the oldest logged sessions waiting for the app (firmware with a session log). */
export const SESSIONS_UUID = '6e2a0004-8f3b-4c1a-9b4e-2f1c0b5e7a10';

/** Same palette as the web dashboard (#RRGGBBAA, alpha = opacity). */
export const PALETTE = [
  '#ffffffff',
  '#ffaa00ff', '#d65200ff', '#ff69b4ff',
  '#ff92f0ff', '#ff00ffff', '#6f00d6ff',
  '#0000ffff', '#60ffffff', '#00ff00ff',
];
export const PALETTE_NAMES = ['White', 'Amber', 'Ember', 'Pink', 'Blush', 'Magenta', 'Violet', 'Blue', 'Cyan', 'Green'];
/** Colour of a new routine, and of one with no valid colour (Amber, not the first swatch). */
export const DEFAULT_COLOR = '#ffaa00ff';

/** Name of a palette colour ("Blue"), or the colour itself. */
export function colorName(color: string): string {
  const i = PALETTE.indexOf(normalizeColor(color));
  return i >= 0 ? PALETTE_NAMES[i] : color;
}

/**
 * Longest goal / breathing time: 999 minutes. The cube firmware stores it as a
 * uint32 of seconds, so this is the app's own limit (the old web server
 * allowed only 99 min; the app no longer goes through it).
 */
export const MAX_TASK_SECONDS = 999 * 60;
export const TASK_NAME_MAX = 30;

export type CubeMode = 'START' | 'RESET';

/** JSON the cube publishes on the Status characteristic. */
export interface CubeStatus {
  id?: string;
  mode?: CubeMode;
  task?: string;
  rgbw?: number[];
  preset?: number;
  elapsed?: number;
  done?: boolean;
  usb?: boolean;
  last?: string;
  /** Battery percent, 0..100 (reads high while charging on USB); the app hides the icon without it. */
  battery?: number;
  /** Battery voltage, mV. */
  vbat?: number;
  /** Last percent the cube measured on battery (kept while charging, so the app can show what was left). */
  battery_unplugged?: number;
  /** Routine settings the cube is using (firmware with routine support). */
  breathe?: number;
  pattern?: string;
  continue?: boolean;
  /** During a session: "breathe" or "still". */
  phase?: 'breathe' | 'still';
  /** Firmware with mode slots: the active slot (0..4) and a version that changes with every stored change. */
  slot?: number;
  mv?: number;
  /** Firmware with a session log: sessions waiting for the app, and whether the app set its clock since boot. */
  pending?: number;
  clock?: boolean;
}

// ---------- UTF-8 + base64 (ble-plx speaks base64) ----------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function utf8Encode(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    let c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

export function utf8Decode(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++];
    let c: number;
    if (b < 0x80) c = b;
    else if (b < 0xe0) c = ((b & 31) << 6) | (bytes[i++] & 63);
    else if (b < 0xf0) c = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else c = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    out += String.fromCodePoint(c);
  }
  return out;
}

export function bytesToBase64(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}

export function base64ToBytes(b64: string): number[] {
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (B64.indexOf(clean[i]) << 18) |
      (B64.indexOf(clean[i + 1]) << 12) |
      ((clean[i + 2] ? B64.indexOf(clean[i + 2]) : 0) << 6) |
      (clean[i + 3] ? B64.indexOf(clean[i + 3]) : 0);
    out.push((n >> 16) & 255);
    if (clean[i + 2]) out.push((n >> 8) & 255);
    if (clean[i + 3]) out.push(n & 255);
  }
  return out;
}

export const textToBase64 = (text: string) => bytesToBase64(utf8Encode(text));
export const base64ToText = (b64: string) => utf8Decode(base64ToBytes(b64));

// ---------- Commands ----------

/** "Start focus": cube saves the preset and breathes, ringing after `seconds`. */
export function focusCommand(seconds: number, taskName?: string, color?: string): string {
  const body: Record<string, string | number> = {
    cmd: 'focus',
    task_time: Math.max(1, Math.min(MAX_TASK_SECONDS, Math.round(seconds))),
  };
  const name = (taskName ?? '').trim().slice(0, TASK_NAME_MAX);
  if (name) body.task_name = name;
  if (color) body.task_color = normalizeColor(color);
  return JSON.stringify(body);
}

/**
 * "Use on cube": save a routine on the cube WITHOUT starting a session (the
 * person starts it with a double tap). This is the server's settings payload
 * (no "cmd"), which the firmware handles as CMD_SETTINGS and answers with
 * "last":"settings: ok" in Status.
 *
 * task_name / task_time / task_color are what the current firmware reads.
 * breathe_time / pattern / continue / stopwatch / color_every are the
 * routine's own settings (cube_commands.h lists them).
 */
export interface CubeSettings {
  name: string;
  goalSeconds: number;
  color: string;
  breatheSeconds: number;
  pattern: string;
  continueAfter: boolean;
  /** Count up with no goal (the goal, breathing time and "continue" are then unused). */
  stopwatch?: boolean;
  /** Stopwatch: seconds between colour changes; 0 = never. */
  colorEverySeconds?: number;
  /** Stopwatch: steady light instead of breathing. */
  stillLight?: boolean;
  /** A soft tone as each breath in and out begins. */
  breathSound?: boolean;
}

/** Same limit as the firmware's MAX_COMMAND_BYTES. */
export const MAX_COMMAND_BYTES = 320;

export function settingsCommand(s: CubeSettings): string {
  const taskTime = Math.max(1, Math.min(MAX_TASK_SECONDS, Math.round(s.goalSeconds)));
  const stopwatch = s.stopwatch === true;
  // A stopwatch breathes throughout (any breathe_time > 0) or shows a still
  // light (breathe_time 0).
  const breathe = stopwatch
    ? (s.stillLight ? 0 : taskTime)
    : Math.max(0, Math.min(taskTime, Math.round(s.breatheSeconds)));
  const body: Record<string, unknown> = {
    task_name: (s.name.trim() || 'Untitled').slice(0, TASK_NAME_MAX),
    task_time: taskTime,
    task_color: normalizeColor(s.color),
    breathe_time: breathe,
    pattern: s.pattern,
    continue: s.continueAfter,
    // Always sent: a mode command starts from what the slot held before.
    stopwatch,
    sound: s.breathSound === true,
  };
  if (stopwatch) body.color_every = Math.max(0, Math.round(s.colorEverySeconds ?? 0));
  return JSON.stringify(body);
}

/** Prefix of the Status "last" field after a settings command. */
export const SETTINGS_RESULT_PREFIX = 'settings:';

/**
 * Is this Status the cube's answer to a settings command we sent?
 *  'ok'       - "settings: ok" and the cube now shows the sent task and time
 *  'rejected' - the cube refused it ("settings: no valid settings")
 *  null       - not the answer (yet); an older "settings: ok" for different
 *               settings is ignored so it is not mistaken for this one.
 * The cube may cut a long name at a UTF-8 boundary, so its task only has to
 * be the start of the sent name.
 */
export function settingsAnswer(
  status: CubeStatus, sent: { task_name: string; task_time: number },
): 'ok' | 'rejected' | null {
  const last = status.last;
  if (typeof last !== 'string' || !last.startsWith(SETTINGS_RESULT_PREFIX)) return null;
  if (last.slice(SETTINGS_RESULT_PREFIX.length).trim() !== 'ok') return 'rejected';
  const task = (status.task ?? '').trim();
  if (!task || !sent.task_name.startsWith(task) || status.preset !== sent.task_time) return null;
  return 'ok';
}

/**
 * A JSON command with an "id": the cube ends its answer (Status "last") with
 * " #<id>", e.g. "mode: ok #17", so the app can tell its own answer apart.
 */
export function commandWithId(body: Record<string, unknown>, id: number): string {
  return JSON.stringify({ ...body, id });
}

/** The cube's answer to command `id` ("ok", "busy", ...), or null if Status does not hold it. */
export function answerFor(status: CubeStatus, id: number): string | null {
  const last = status.last;
  const tag = ` #${id}`;
  if (typeof last !== 'string' || !last.endsWith(tag)) return null;
  const body = last.slice(0, -tag.length);
  const colon = body.indexOf(': ');
  return colon >= 0 ? body.slice(colon + 2) : body;
}

export const stopCommand = () => 'stop';
export const statusCommand = () => 'status';
export const perfCommand = () => 'perf';

/**
 * Parse a Status value. Returns null if the JSON is cut off (notifications
 * are truncated to the BLE MTU); the caller should then read the
 * characteristic, which always returns the whole value.
 */
export function parseStatus(text: string): CubeStatus | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? (value as CubeStatus) : null;
  } catch {
    return null;
  }
}

// ---------- Presets / colours ----------

/** Same as the server's normalize_task_color: #rrggbb -> #rrggbbff. */
export function normalizeColor(color: string): string {
  const c = color.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(c)) return c + 'ff';
  return c;
}

/** #rrggbbaa -> #rrggbb for drawing on screen. */
export function displayColor(color: string | undefined): string {
  const c = normalizeColor(color ?? DEFAULT_COLOR);
  return /^#[0-9a-f]{8}$/.test(c) ? c.slice(0, 7) : '#ffaa00';
}

/** The server looks presets up by task_name.strip().title(). */
export function presetKey(taskName: string): string {
  return taskName
    .trim()
    .toLowerCase()
    .replace(/(^|[^a-z])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  return (h ? `${h}:` : '') + `${mm}:${String(sec).padStart(2, '0')}`;
}
