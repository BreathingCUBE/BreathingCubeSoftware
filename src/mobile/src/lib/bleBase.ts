/**
 * What the rest of the app needs from the cube link, plus the logic shared by
 * the phone version (ble.ts, react-native-ble-plx) and the Chrome version
 * (ble.web.ts, Web Bluetooth): listeners, link state, waiting for a connection
 * and waiting for the cube's answer to a command.
 */

import type { SessionsPage } from './cubeModes';
import { answerFor, commandWithId, statusCommand, type CubeStatus } from './protocol';

export type LinkState =
  | 'bluetooth-off'
  | 'no-permission'
  | 'unsupported' // browser without Web Bluetooth
  | 'choose' // browser: the cube must be picked again (Chrome forgets it after a reload)
  | 'idle'
  | 'searching'
  | 'connecting'
  | 'connected';

export interface FoundCube {
  id: string; // phone/browser-side identifier
  name: string;
  rssi: number | null;
}

export type Listener<T> = (value: T) => void;

export abstract class CubeLinkBase {
  state: LinkState = 'idle';
  status: CubeStatus | null = null;
  /** When the app last heard from the cube (ms since epoch), or null. */
  lastSeenAt: number | null = null;

  /** True in the browser: cubes are picked in the browser's own chooser, not a scan list. */
  abstract readonly needsChooser: boolean;

  private stateListeners = new Set<Listener<LinkState>>();
  private statusListeners = new Set<Listener<CubeStatus>>();
  /** Like statusListeners, but only for updates that arrive after subscribing (no replay). */
  private statusEventListeners = new Set<Listener<CubeStatus>>();
  private perfListeners = new Set<Listener<Record<string, unknown>>>();

  /** Report nearby cubes until the returned stop() is called (phone only). */
  abstract scan(onFound: Listener<FoundCube>, onError?: Listener<string>): () => void;
  /** Open the browser's device chooser (browser only; must run from a tap). */
  abstract requestDevice(): Promise<FoundCube | null>;
  /** Connect once to read the cube's status (and so its ID) for pairing. */
  abstract pair(deviceId: string): Promise<CubeStatus>;
  /** Keep connected to this cube (null = disconnect and stop). */
  abstract use(deviceId: string | null): Promise<void>;
  abstract readStatus(): Promise<CubeStatus | null>;
  /** The oldest logged sessions (null: not connected, or firmware without a session log). */
  abstract readSessions(): Promise<SessionsPage | null>;
  /** Send a command; throws if the cube is not connected. */
  abstract send(command: string): Promise<void>;

  onState(listener: Listener<LinkState>) {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onStatus(listener: Listener<CubeStatus>) {
    this.statusListeners.add(listener);
    if (this.status) listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Perf counters arrive on the Status characteristic after a "perf" command. */
  onPerf(listener: Listener<Record<string, unknown>>) {
    this.perfListeners.add(listener);
    return () => {
      this.perfListeners.delete(listener);
    };
  }

  protected setState(state: LinkState) {
    if (state === this.state) return;
    this.state = state;
    this.stateListeners.forEach((l) => l(state));
  }

  protected setStatus(status: CubeStatus) {
    this.lastSeenAt = Date.now();
    if (!('mode' in status)) {
      this.perfListeners.forEach((l) => l(status as Record<string, unknown>));
      return;
    }
    this.status = status;
    this.statusListeners.forEach((l) => l(status));
    this.statusEventListeners.forEach((l) => l(status));
  }

  /** Resolves true once connected, or false after `timeoutMs`. */
  waitForConnected(timeoutMs: number): Promise<boolean> {
    if (this.state === 'connected') return Promise.resolve(true);
    return new Promise((resolve) => {
      let off: (() => void) | null = null;
      const timer = setTimeout(() => {
        off?.();
        resolve(false);
      }, timeoutMs);
      off = this.onState((s) => {
        if (s !== 'connected') return;
        clearTimeout(timer);
        // onState calls back synchronously when already connected; defer the unsubscribe.
        setTimeout(() => off?.(), 0);
        resolve(true);
      });
    });
  }

  /**
   * Send a command and wait for the cube's answer: the first Status update
   * after sending that `isAnswer` accepts (e.g. "last" is "settings: ok" and
   * the task matches what was sent, so an older identical "last" from a
   * previous command is not mistaken for this answer).
   * Resolves with that status; rejects on a write error or timeout.
   */
  sendAndConfirm(command: string, isAnswer: (s: CubeStatus) => boolean, timeoutMs: number): Promise<CubeStatus> {
    return new Promise((resolve, reject) => {
      let finished = false;
      let written = false;
      const finish = (error: Error | null, status?: CubeStatus) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(poll);
        this.statusEventListeners.delete(listener);
        if (error || !status) reject(error ?? new Error('No answer.'));
        else resolve(status);
      };
      const listener: Listener<CubeStatus> = (s) => {
        if (written && isAnswer(s)) finish(null, s);
      };
      const timer = setTimeout(() => finish(new Error('The cube did not answer.')), timeoutMs);
      // If a notification is missed, reading Status still shows the answer.
      const poll = setInterval(() => {
        this.readStatus().catch(() => undefined);
      }, 2000);
      this.statusEventListeners.add(listener);
      this.send(command).then(
        () => {
          written = true;
          // The answer may already be in Status (it can arrive before the write resolves).
          this.readStatus().catch(() => undefined);
        },
        (e: Error) => finish(e),
      );
    });
  }

  // Ids start somewhere random-ish so an answer left in Status by an earlier
  // run of the app is not mistaken for this run's command.
  private nextId = 1000 + (Date.now() % 90000);

  /**
   * Send a JSON command with an id and wait for its answer ("ok", "busy",
   * ...) in Status. Rejects if the cube is not connected or does not answer.
   */
  async command(body: Record<string, unknown>, timeoutMs = 8000): Promise<{ result: string; status: CubeStatus }> {
    const id = this.nextId++;
    if (this.nextId > 99999) this.nextId = 1000;
    const status = await this.sendAndConfirm(commandWithId(body, id), (s) => answerFor(s, id) !== null, timeoutMs);
    return { result: answerFor(status, id) ?? '', status };
  }

  /** Ask the cube to publish its status again (result arrives via onStatus). */
  refresh() {
    return this.send(statusCommand());
  }
}
