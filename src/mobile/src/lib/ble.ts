/**
 * Phone <-> cube BLE link (react-native-ble-plx). On the web, Metro uses
 * ble.web.ts instead, so this file (and its native module) never loads there.
 *
 * The cube advertises while it is on USB-C power (and briefly on battery
 * after a double tap or a finished session), as "BreathingCube-XXXX" with the
 * service UUID below. This class:
 *  - asks for Bluetooth permission on Android (iOS asks by itself),
 *  - scans for cubes (pairing screen),
 *  - connects to the paired cube and keeps reconnecting while the app runs,
 *  - subscribes to Status notifications (reading the full value when a
 *    notification was cut short by the MTU),
 *  - sends commands as UTF-8 text/JSON with write-with-response.
 * Waiting for the cube's answer is shared with the web version (bleBase.ts).
 *
 * Needs a development build: ble-plx is native code, so it does not run in
 * Expo Go.
 */

import { PermissionsAndroid, Platform } from 'react-native';
import { BleManager, State, type Device, type Subscription } from 'react-native-ble-plx';

import { CubeLinkBase, type FoundCube, type Listener } from './bleBase';
import { parseSessionsPage, type SessionsPage } from './cubeModes';
import {
  CUBE_NAME_PREFIX, COMMAND_UUID, SERVICE_UUID, SESSIONS_UUID, STATUS_UUID,
  base64ToText, parseStatus, textToBase64, type CubeStatus,
} from './protocol';

export type { FoundCube, LinkState } from './bleBase';

const RECONNECT_DELAY_MS = 3000;
const CONNECT_TIMEOUT_MS = 10000;
/** Android starts at a 23-byte MTU; JSON commands need more. iOS negotiates by itself. */
const PREFERRED_MTU = 185;

/** Android 12+ needs BLUETOOTH_SCAN/CONNECT at runtime; older Android needs location. */
async function ensureAndroidPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const api = typeof Platform.Version === 'number' ? Platform.Version : parseInt(String(Platform.Version), 10);
  if (api >= 31) {
    const result = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    ]);
    return Object.values(result).every((r) => r === PermissionsAndroid.RESULTS.GRANTED);
  }
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  return result === PermissionsAndroid.RESULTS.GRANTED;
}

class CubeBle extends CubeLinkBase {
  readonly needsChooser = false;
  private manager: BleManager | null = null;
  private targetId: string | null = null;
  private device: Device | null = null;
  private subs: Subscription[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private poweredOn = false;
  private permitted: boolean | null = null;

  private get ble(): BleManager {
    if (!this.manager) {
      this.manager = new BleManager();
      this.manager.onStateChange((s) => {
        this.poweredOn = s === State.PoweredOn;
        if (!this.poweredOn) {
          this.setState('bluetooth-off');
        } else if (this.state === 'bluetooth-off') {
          this.setState('idle');
          this.scheduleReconnect(0);
        }
      }, true);
    }
    return this.manager;
  }

  private async permission(): Promise<boolean> {
    if (this.permitted) return true;
    this.permitted = await ensureAndroidPermissions().catch(() => false);
    if (!this.permitted) this.setState('no-permission');
    return this.permitted;
  }

  // ---------- Pairing ----------

  scan(onFound: Listener<FoundCube>, onError?: Listener<string>): () => void {
    const seen = new Set<string>();
    let stopped = false;
    (async () => {
      if (!(await this.permission())) {
        onError?.('Bluetooth permission is off. Allow "Nearby devices" for this app in Settings.');
        return;
      }
      if (stopped) return;
      this.ble.startDeviceScan([SERVICE_UUID], { allowDuplicates: false }, (error, device) => {
        if (error) {
          onError?.(error.message);
          return;
        }
        if (!device) return;
        const name = device.localName ?? device.name ?? '';
        if (seen.has(device.id) || !name.startsWith(CUBE_NAME_PREFIX)) return;
        seen.add(device.id);
        onFound({ id: device.id, name, rssi: device.rssi });
      });
    })();
    return () => {
      stopped = true;
      this.manager?.stopDeviceScan().catch(() => undefined);
    };
  }

  requestDevice(): Promise<FoundCube | null> {
    return Promise.reject(new Error('The device chooser is only used in the browser.'));
  }

  async pair(deviceId: string): Promise<CubeStatus> {
    this.ble.stopDeviceScan().catch(() => undefined);
    await this.use(deviceId);
    if (this.state !== 'connected') throw new Error("Could not connect. The cube talks to one phone or tab at a time: close other tabs or apps using it (or turn that phone's Bluetooth off), then try again. Also keep it plugged in and close by.");
    const status = await this.readStatus();
    if (!status?.id) throw new Error('This cube did not report an ID. Update its firmware.');
    return status;
  }

  // ---------- Active link ----------

  async use(deviceId: string | null): Promise<void> {
    if (deviceId === this.targetId && (this.state === 'connected' || this.state === 'connecting')) return;
    this.targetId = deviceId;
    await this.dropConnection();
    if (deviceId) await this.connect();
    else this.setState('idle');
  }

  private scheduleReconnect(delay = RECONNECT_DELAY_MS) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (!this.targetId) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => undefined);
    }, delay);
  }

  private async connect(): Promise<void> {
    const id = this.targetId;
    if (!id) return;
    if (!(await this.permission())) return;
    if (!this.poweredOn) {
      const state = await this.ble.state();
      this.poweredOn = state === State.PoweredOn;
      if (!this.poweredOn) {
        this.setState('bluetooth-off');
        return; // onStateChange reconnects when Bluetooth turns on.
      }
    }
    this.setState('connecting');
    try {
      const device = await this.ble.connectToDevice(id, { timeout: CONNECT_TIMEOUT_MS, requestMTU: PREFERRED_MTU });
      await device.discoverAllServicesAndCharacteristics();
      if (id !== this.targetId) {
        await device.cancelConnection().catch(() => undefined);
        return;
      }
      this.device = device;
      this.subs.push(
        this.ble.onDeviceDisconnected(id, () => {
          this.device = null;
          this.clearSubs();
          this.setState('searching');
          this.scheduleReconnect();
        }),
        this.ble.monitorCharacteristicForDevice(id, SERVICE_UUID, STATUS_UUID, (error, ch) => {
          if (error || !ch?.value) return;
          const status = parseStatus(base64ToText(ch.value));
          if (status) this.setStatus(status);
          else this.readStatus().catch(() => undefined); // Cut off at the MTU.
        }),
      );
      this.setState('connected');
      await this.readStatus();
    } catch {
      // Not advertising (unplugged), out of range, or busy: keep trying.
      this.device = null;
      this.clearSubs();
      this.setState('searching');
      this.scheduleReconnect();
    }
  }

  private clearSubs() {
    this.subs.forEach((s) => s.remove());
    this.subs = [];
  }

  private async dropConnection() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearSubs();
    const device = this.device;
    this.device = null;
    this.status = null;
    if (device) await device.cancelConnection().catch(() => undefined);
  }

  async readStatus(): Promise<CubeStatus | null> {
    if (!this.device) return null;
    const ch = await this.ble.readCharacteristicForDevice(this.device.id, SERVICE_UUID, STATUS_UUID);
    const status = ch.value ? parseStatus(base64ToText(ch.value)) : null;
    if (status) this.setStatus(status);
    return status && 'mode' in status ? status : this.status;
  }

  async readSessions(): Promise<SessionsPage | null> {
    if (!this.device) return null;
    try {
      const ch = await this.ble.readCharacteristicForDevice(this.device.id, SERVICE_UUID, SESSIONS_UUID);
      return ch.value ? parseSessionsPage(base64ToText(ch.value)) : null;
    } catch {
      return null; // Older firmware has no Sessions characteristic.
    }
  }

  async send(command: string): Promise<void> {
    if (!this.device) throw new Error('Cube not connected. Plug it into USB-C and keep it nearby.');
    await this.ble.writeCharacteristicWithResponseForDevice(
      this.device.id, SERVICE_UUID, COMMAND_UUID, textToBase64(command),
    );
  }
}

export const cubeBle: CubeLinkBase = new CubeBle();
