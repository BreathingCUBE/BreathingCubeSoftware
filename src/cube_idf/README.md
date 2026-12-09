# Breathing Cube firmware (ESP-IDF, C)

C port of the MicroPython firmware in `../cube`. Same behaviour, same BLE
protocol, same sounds. See `PORTING_PLAN.md` for which Python file became which
C file.

## Build and flash

Needs ESP-IDF v5.3 or newer. In an ESP-IDF PowerShell:

```powershell
cd src/cube_idf
idf.py set-target esp32c3
idf.py build
idf.py -p COM5 flash monitor
```

Flashing replaces MicroPython, including its `settings.json`. The cube starts
with the defaults in `main/drivers/device_settings.c` until the app sends new
settings over BLE.

## Gestures

A tap here means tapping the cube on the table: lift it a few millimetres and
let it land (`DOUBLE_DROP_ENABLED`). Finger taps on the cube are something else.

- **Start / stop:** tap the cube on the table twice within 1 s. The first tap
  blinks.
- **Change mode (between sessions):** tap it on the table once and leave it
  standing. Within 3 s, tap it with a finger: it moves to the next mode and
  glows in that colour; each further finger tap moves on again. 3 s without a
  tap, or a tap on the table, selects the mode shown (nothing starts); two
  taps on the table start it. Finger taps only count while the cube stands
  within 3° of upright (`MODE_TAP_UPRIGHT_MAX_DEG`; it reads 0.5–0.7° resting
  on a table), so holding or carrying it changes nothing.
- A landing counts as a tap on the table if the cube came down at 5 cm/s or
  more just before it (light drops measured 5–37 cm/s, finger taps 0–4).

The thresholds and their measurements are in `main/cube_config.h` (`DROP_*`,
`MODE_*`). `DOUBLE_DROP_ENABLED false` brings back the finger double tap;
`MODE_SELECT_ENABLED false` brings back mode switching with side taps.

## What it does

| Action                         | LEDs                                    | Sound              |
|--------------------------------|-----------------------------------------|--------------------|
| Boot                           | off                                     | three wooden clacks |
| First tap on the table         | half-bright blink (active mode's colour, or dim red while running) | none (it would hide the second tap) |
| Double tap from RESET / `start`| blink in the session colour, then the routine's breathing pattern | rising chirp |
| Breathing time over            | steady glow fades in over 2 s (`STILL_LIGHT_PERCENT` of the colour, LP5814 manual mode) | two soft wooden clacks |
| Double tap from START / `stop` | red blink, then off                     | falling chirp      |
| Goal time reached, "continue" off | light fades out and the session ends by itself (ready for the next double tap) | rising C-E-G-C phrase (a tap silences it) |
| Goal time reached, "continue" on  | steady dim glow (`OVERTIME_BRIGHTNESS_PERCENT`, 30 %), even if it was still breathing; keeps counting like a stopwatch until a double tap | rising C-E-G-C phrase |
| Finger tap while changing mode | steady glow (`MODE_SELECT_PERCENT`, 60 %) in the next mode's colour | none |
| Mode selected                  | the glow fades out                      | none               |

**Tap lock (carrying the cube):** with the finger double tap
(`DOUBLE_DROP_ENABLED false`), a double tap only counts if the cube sits
upright (within 25° of level) at both taps and does not tilt more than 10°
between them. Hold it any way but upright, or lay it on its side, and taps
do nothing. A tap while locked also cancels a waiting first tap. The angles
and an on/off switch (`TAP_LOCK_ENABLED`) are in `main/cube_config.h`; the
boot log prints the measured gravity so `IMU_UP_AXIS_SIGN` can be checked.
A tap on the table needs no lock: the cube must land upright (within 45°,
`DROP_UPRIGHT_MAX_TILT_DEG`).

**Routines (set from the phone app, saved in NVS):** a session breathes for
`breathe_time`, then shows a steady glow until the goal (`task_time`), where
the end sound plays. With `continue` the glow and the timer keep going until a
double tap; without it the lights stop at the goal (the old behaviour, and the
default for a cube that never got a routine). Breathing patterns
(`BREATH_SHAPES` in `cube_app.c`, LP5814 timing codes):

| `pattern`  | Breath                      | LP5814 shape |
|------------|-----------------------------|--------------|
| `box`      | in 4, hold 4, out 4, hold 4 | levels {0,100,100,0,0}, codes {13,13,13,13} |
| `478`      | in 4, hold 7, out 8         | levels {0,100,100,100,0}, codes {13,14,11,15} (hold = 6 s + 1 s) |
| `coherent` | in 6, out 6                 | levels {0,100,0,0,0}, codes {14,14,0,0} (no 5.5 s step exists) |
| `sigh`     | in 2, top-up in 1, out 6    | levels {0,70,100,0,0}, codes {12,11,14,0} (cyclic sighing) |
| `exhale`   | in 4, out 8                 | levels {0,100,0,0,0}, codes {13,15,0,0} |
| `triangle` | in 4, hold 4, out 4         | levels {0,100,100,0,0}, codes {13,13,13,0} |
| `energize` | in 4, out 2                 | levels {0,100,0,0,0}, codes {13,12,0,0} |

New patterns are added at the end of `breath_pattern_t` (the number is saved
in NVS). The phone app's `PATTERNS` must match; `npm test` in `src/mobile`
reads this file and fails if they differ.

Past the goal with `continue`, the cube always shows a steady glow at
`OVERTIME_BRIGHTNESS_PERCENT` (30 %; 50 % PWM barely looks dimmer) so the goal
is visibly done; Status reports `"phase": "still", "dimmed": true`.

All switches (lights, sounds, end sound, breath cues, BLE, light sleep) are at
the top of `main/cube_config.h`, like the constants at the top of `cube_app.py`.

## BLE (always on USB-C; on battery, 60 s after a double tap)

Unchanged from the MicroPython version (see `../cube/WIRELESS.md`), so the
phone app (`src/mobile`) and the desktop app keep working:

- Name `BreathingCube-XXXX`, service `6e2a0001-8f3b-4c1a-9b4e-2f1c0b5e7a10`.
- Command characteristic `...0002`: `start`, `stop`, `reset`, `toggle`,
  `focus <seconds>`, `time <seconds>`, `color #RRGGBB[XX]`, `task <name>`,
  `status`, `disconnect`, or JSON such as
  `{"cmd":"focus","task_time":1500,"task_name":"Read"}`.
- Phone app "Use on cube" (settings only, nothing starts):
  `{"task_name":"Morning","task_time":120,"task_color":"#ffaa00ff","breathe_time":120,"pattern":"box","continue":true}`,
  answered with `"last":"settings: ok"`.
- Status characteristic `...0003` (read/notify): JSON with mode, task, colour,
  preset, elapsed seconds, done, usb, id, breathe, pattern, continue, phase
  (`breathe`/`still` during a session) and the last command result.
- One connection at a time: if a phone or the desktop timer app is connected,
  other devices can't see the cube until it disconnects.

Setting a time: `time 900` saves a 15-minute session for the next start;
`focus 900` saves it and starts the session right away. Both are kept in flash.

On battery the BLE stack is shut down completely and the chip light-sleeps
between taps. A double tap, or the end of a session, opens a 60-second
advertising window so the phone can sync. Connecting, disconnecting or sending
a command restarts the 60 s; a connection that sends nothing for 2 minutes is
dropped. Then the radio turns off again. Set `BLE_BATTERY_WINDOW_MS` to 0 in
`main/cube_config.h` to keep BLE off on battery entirely.

## Differences from the MicroPython version

- Settings are stored in NVS instead of `settings.json`.
- `perf` / `perf reset` answer "not available" (the perf monitor was disabled
  in the Python code and is not ported).
- A tap counts on the rising edge of INT1. The C loop runs fast enough to see
  one 11 ms pulse twice, which the Python loop never did.
- On battery, BLE advertises for 60 s after a double tap or session end
  (Python kept it off on battery).
- Plugging in USB wakes the chip from light sleep at once (Python noticed it
  within one second).
- The battery voltage is logged once at boot. (The Python code had a debug
  loop that printed it forever and stopped the cube from starting.)
