"""Watch a cube's battery over USB serial and sound an alarm on over-voltage.

The firmware (BATTERY_WATCH 1) logs a line like
    I (12345) cube: BATT v=4.081 avg=4.079 pct=86 usb=1
every 10 s while on USB, and "BATT OVERVOLTAGE ..." when a reading is over
BATTERY_OVERVOLT_V (4.30 V). This script prints each reading, keeps a CSV log,
and beeps:
  * alarm (continuous, high/low tone) over the limit: unplug the cube;
  * one short beep for readings over the warning level (4.22 V);
  * a low beep each minute if no reading arrives (cube unplugged, asleep or
    the port taken by another program).

Run (Ctrl+C to stop):
    python battery_watch.py            (finds the cube's port by itself)
    python battery_watch.py COM4 --limit 4.30 --warn 4.22

Needs pyserial (the ESP-IDF Python environment has it). Windows only for the
beeps; elsewhere it prints the alarm instead.
"""
import argparse
import csv
import datetime as dt
import re
import sys
import threading
import time

import serial
from serial.tools import list_ports

try:
    import winsound
except ImportError:  # Not Windows.
    winsound = None

LINE = re.compile(r"BATT v=([\d.]+) avg=([\d.]+) pct=(-?\d+) usb=(\d)")
ESPRESSIF_VID = 0x303A


def find_port():
    for p in list_ports.comports():
        if p.vid == ESPRESSIF_VID:
            return p.device
    return None


class Alarm:
    """Beeps in a background thread while on."""

    def __init__(self):
        self.on = False
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while True:
            if self.on:
                if winsound:
                    winsound.Beep(1800, 300)
                    winsound.Beep(1200, 300)
                else:
                    print("\a*** ALARM ***", flush=True)
                    time.sleep(0.6)
            else:
                time.sleep(0.2)


def beep(freq, ms):
    if winsound:
        threading.Thread(target=winsound.Beep, args=(freq, ms), daemon=True).start()
    else:
        print("\a", end="", flush=True)


def open_port(port):
    s = serial.Serial()
    s.port, s.baudrate, s.timeout = port, 115200, 0.5
    s.dtr = False  # Opening must not reset the ESP32.
    s.rts = False
    s.open()
    return s


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("port", nargs="?", help="serial port, e.g. COM4 (default: the first Espressif device)")
    ap.add_argument("--limit", type=float, default=4.30, help="alarm above this many volts (default 4.30)")
    ap.add_argument("--warn", type=float, default=4.22, help="short beep above this (default 4.22)")
    ap.add_argument("--log", default=f"battery_{dt.datetime.now():%Y%m%d_%H%M%S}.csv", help="CSV file to write")
    args = ap.parse_args()

    alarm = Alarm()
    out = open(args.log, "w", newline="")
    log = csv.writer(out)
    log.writerow(["time", "volts", "average", "percent", "usb", "alarm"])
    print(f"Logging to {args.log}. Alarm above {args.limit:.2f} V, warning above {args.warn:.2f} V. Ctrl+C stops.")

    s, buf = None, b""
    last_reading = time.time()
    last_silence_beep = 0.0
    calm = 0          # Readings in a row back under the limit.
    peak = 0.0
    try:
        while True:
            if s is None:
                port = args.port or find_port()
                try:
                    if not port:
                        raise serial.SerialException("no Espressif device found")
                    s = open_port(port)
                    print(f"{dt.datetime.now():%H:%M:%S}  connected to {port}", flush=True)
                except (serial.SerialException, OSError) as e:
                    s = None
                    time.sleep(2)
            if s is not None:
                try:
                    buf += s.read(4096)
                except (serial.SerialException, OSError):
                    print(f"{dt.datetime.now():%H:%M:%S}  port lost, retrying", flush=True)
                    try:
                        s.close()
                    except Exception:
                        pass
                    s = None
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                text = raw.decode("utf-8", "replace")
                now = dt.datetime.now()
                if "BATT OVERVOLTAGE" in text:
                    alarm.on, calm = True, 0
                    print(f"{now:%H:%M:%S}  !!! {text.strip()}", flush=True)
                m = LINE.search(text)
                if not m:
                    continue
                v, avg, pct, usb = float(m[1]), float(m[2]), int(m[3]), m[4] == "1"
                last_reading = time.time()
                peak = max(peak, v)
                if v > args.limit:
                    alarm.on, calm = True, 0
                elif alarm.on:
                    calm += 1
                    if calm >= 3:
                        alarm.on = False
                        print(f"{now:%H:%M:%S}  alarm cleared (3 readings under the limit)", flush=True)
                flag = "ALARM" if alarm.on else ("warn" if v > args.warn else "")
                if flag == "warn":
                    beep(1500, 120)
                print(f"{now:%H:%M:%S}  {v:.3f} V  (avg {avg:.3f}, {pct:3d} %, {'USB' if usb else 'battery'})"
                      f"  peak {peak:.3f}  {flag}", flush=True)
                if alarm.on:
                    print("          OVER-VOLTAGE: unplug USB from the cube now. If the battery is warm or"
                          " swollen, move it somewhere safe.", flush=True)
                log.writerow([now.isoformat(timespec="seconds"), v, avg, pct, int(usb), int(alarm.on)])
                out.flush()
            if time.time() - last_reading > 60 and time.time() - last_silence_beep > 60:
                last_silence_beep = time.time()
                print(f"{dt.datetime.now():%H:%M:%S}  no reading for {time.time() - last_reading:.0f} s", flush=True)
                beep(600, 200)
    except KeyboardInterrupt:
        print(f"\nStopped. Peak {peak:.3f} V. Log: {args.log}")
    finally:
        alarm.on = False
        out.close()


if __name__ == "__main__":
    sys.exit(main())
