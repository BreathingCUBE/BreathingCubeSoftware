/**
 * Browser <-> cube link with Web Bluetooth (Chrome / Edge on Windows, macOS,
 * ChromeOS, Android). Metro uses this file instead of ble.ts on the web.
 * Same commands, same Status JSON, same waiting for answers (bleBase.ts).
 *
 * Differences from the phone:
 *  - Pairing uses the browser's own device chooser, which may only open from
 *    a tap (requestDevice()), not a scan list.
 *  - After a page reload Chrome may forget the chosen cube. If it can't be
 *    found again (navigator.bluetooth.getDevices), the link state becomes
 *    'choose' and the app asks for one tap to pick the cube again.
 *  - Safari and Firefox have no Web Bluetooth: state 'unsupported'.
 */

import { CubeLinkBase, type FoundCube, type Listener } from './bleBase';
import { parseSessionsPage, type SessionsPage } from './cubeModes';
import {
  CUBE_NAME_PREFIX, COMMAND_UUID, SERVICE_UUID, SESSIONS_UUID, STATUS_UUID,
  parseStatus, utf8Decode, utf8Encode, type CubeStatus,
} from './protocol';

export type { FoundCube, LinkState } from './bleBase';

// ---------- The small part of the Web Bluetooth API used here ----------

interface BtCharacteristic {
  value?: DataView | null;
  readValue(): Promise<DataView>;
  writeValueWithResponse(value: Uint8Array): Promise<void>;
  startNotifications(): Promise<BtCharacteristic>;
  addEventListener(type: 'characteristicvaluechanged', listener: () => void): void;
  removeEventListener(type: 'characteristicvaluechanged', listener: () => void): void;
}
interface BtService {
  getCharacteristic(uuid: string): Promise<BtCharacteristic>;
}
interface BtServer {
  connected: boolean;
  connect(): Promise<BtServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BtService>;
}
interface BtDevice {
  id: string;
  name?: string;
  gatt?: BtServer;
  addEventListener(type: 'gattserverdisconnected', listener: () => void): void;
  removeEventListener(type: 'gattserverdisconnected', listener: () => void): void;
}
interface WebBluetooth {
  getAvailability?(): Promise<boolean>;
  getDevices?(): Promise<BtDevice[]>;
  requestDevice(options: {
    filters: { namePrefix?: string; services?: string[] }[];
    optionalServices?: string[];
  }): Promise<BtDevice>;
}

function webBluetooth(): WebBluetooth | null {
  const nav = (globalThis as unknown as { navigator?: { bluetooth?: WebBluetooth } }).navigator;
  return nav?.bluetooth ?? null;
}

const bytesOf = (view: DataView): number[] => Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));

const RECONNECT_DELAY_MS = 3000;

class CubeWebBle extends CubeLinkBase {
  readonly needsChooser = true;
  private known = new Map<string, BtDevice>(); // devices this page may use
  private targetId: string | null = null;
  private device: BtDevice | null = null;
  private commandChar: BtCharacteristic | null = null;
  private statusChar: BtCharacteristic | null = null;
  private sessionsChar: BtCharacteristic | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private onDisconnect = () => {
    this.commandChar = null;
    this.statusChar = null;
    this.sessionsChar = null;
    this.setState('searching');
    this.scheduleReconnect();
  };
  private onNotify = () => {
    const view = this.statusChar?.value;
    if (!view) return;
    const status = parseStatus(utf8Decode(bytesOf(view)));
    if (status) this.setStatus(status);
    else this.readStatus().catch(() => undefined); // Cut off at the MTU.
  };

  // ---------- Pairing ----------

  scan(_onFound: Listener<FoundCube>, onError?: Listener<string>): () => void {
    // Browsers can't list nearby devices; the pair screen uses requestDevice() instead.
    if (!webBluetooth()) onError?.(UNSUPPORTED);
    return () => undefined;
  }

  async requestDevice(): Promise<FoundCube | null> {
    const bt = webBluetooth();
    if (!bt) throw new Error(UNSUPPORTED);
    let device: BtDevice;
    try {
      device = await bt.requestDevice({
        filters: [{ namePrefix: CUBE_NAME_PREFIX }, { services: [SERVICE_UUID] }],
        optionalServices: [SERVICE_UUID],
      });
    } catch (e) {
      if ((e as Error).name === 'NotFoundError') return null; // Chooser closed without a pick.
      throw e;
    }
    this.known.set(device.id, device);
    // Picking the paired cube again after a reload: reconnect straight away.
    if (device.id === this.targetId && this.state !== 'connected') this.connect().catch(() => undefined);
    return { id: device.id, name: device.name ?? CUBE_NAME_PREFIX, rssi: null };
  }

  async pair(deviceId: string): Promise<CubeStatus> {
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
    this.dropConnection();
    if (!deviceId) {
      this.setState('idle');
      return;
    }
    if (!webBluetooth()) {
      this.setState('unsupported');
      return;
    }
    await this.connect();
  }

  private async findDevice(id: string): Promise<BtDevice | null> {
    const known = this.known.get(id);
    if (known) return known;
    // Chrome can return devices this site was allowed before (not in every Chrome version).
    const remembered = await webBluetooth()?.getDevices?.().catch(() => []) ?? [];
    const match = remembered.find((d) => d.id === id) ?? null;
    if (match) this.known.set(id, match);
    return match;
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
    const device = await this.findDevice(id);
    if (!device?.gatt) {
      this.setState('choose');
      return;
    }
    this.setState('connecting');
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE_UUID);
      const command = await service.getCharacteristic(COMMAND_UUID);
      const statusChar = await service.getCharacteristic(STATUS_UUID);
      // Older firmware has no session log.
      const sessionsChar = await service.getCharacteristic(SESSIONS_UUID).catch(() => null);
      if (id !== this.targetId) {
        server.disconnect();
        return;
      }
      this.device?.removeEventListener('gattserverdisconnected', this.onDisconnect);
      this.statusChar?.removeEventListener('characteristicvaluechanged', this.onNotify);
      this.device = device;
      this.commandChar = command;
      this.statusChar = statusChar;
      this.sessionsChar = sessionsChar;
      device.addEventListener('gattserverdisconnected', this.onDisconnect);
      statusChar.addEventListener('characteristicvaluechanged', this.onNotify);
      await statusChar.startNotifications();
      this.setState('connected');
      await this.readStatus();
    } catch {
      // Not advertising (unplugged), out of range, or busy: keep trying.
      this.commandChar = null;
      this.statusChar = null;
      this.sessionsChar = null;
      this.setState('searching');
      this.scheduleReconnect();
    }
  }

  private dropConnection() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const device = this.device;
    this.statusChar?.removeEventListener('characteristicvaluechanged', this.onNotify);
    device?.removeEventListener('gattserverdisconnected', this.onDisconnect);
    this.device = null;
    this.commandChar = null;
    this.statusChar = null;
    this.sessionsChar = null;
    this.status = null;
    if (device?.gatt?.connected) device.gatt.disconnect();
  }

  async readStatus(): Promise<CubeStatus | null> {
    if (!this.statusChar) return null;
    const view = await this.statusChar.readValue();
    const status = parseStatus(utf8Decode(bytesOf(view)));
    if (status) this.setStatus(status);
    return status && 'mode' in status ? status : this.status;
  }

  async readSessions(): Promise<SessionsPage | null> {
    if (!this.sessionsChar) return null;
    const view = await this.sessionsChar.readValue();
    return parseSessionsPage(utf8Decode(bytesOf(view)));
  }

  async send(command: string): Promise<void> {
    if (!this.commandChar) throw new Error('Cube not connected. Plug it into USB-C and keep it nearby.');
    await this.commandChar.writeValueWithResponse(new Uint8Array(utf8Encode(command)));
  }
}

const UNSUPPORTED = 'This browser has no Bluetooth. Use Chrome or Edge.';

export const cubeBle: CubeLinkBase = new CubeWebBle();
