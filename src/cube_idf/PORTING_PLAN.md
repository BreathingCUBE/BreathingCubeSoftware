# MicroPython -> ESP-IDF (C) porting plan

Source: `src/cube` (MicroPython, branch `feature/ble-manager`, commit a6c25f1).
Target: `src/cube_idf` (ESP-IDF v5.3 or newer, ESP32-C3, C). The MicroPython code is left
untouched so both can be compared.

## Requirements (from the project notes)

1. Double tap on the IMU toggles START / RESET.
2. LEDs play feedback animations on every action, and the 4-4-4-4 breathing
   animation (4 s in, 4 s hold, 4 s out, 4 s hold) once a session starts.
3. Sounds play as feedback; every sound in `drivers/alarm.py` is kept with the
   same notes, timings and loudness.
4. Over BLE, while USB is plugged in, the phone/desktop app can set the session
   time (and colour, task name) and start/stop sessions. The BLE protocol stays
   byte-for-byte compatible so `src/mobile` and DeliberatePracticeTimer keep working.

## File mapping (same names and layout as the Python code)

| MicroPython                   | C (ESP-IDF)                                  |
|-------------------------------|----------------------------------------------|
| `main.py`                     | `main/main.c`                                |
| `cube_app.py` constants       | `main/cube_config.h`                         |
| `cube_app.py` CubeController  | `main/cube_app.c/.h`                         |
| `drivers/lp5814_ledDriver.py` | `main/drivers/lp5814_led_driver.c/.h`        |
| `drivers/lsm6dsl.py`          | `main/drivers/lsm6dsl.c/.h`                  |
| `drivers/alarm.py`            | `main/drivers/alarm.c/.h`                    |
| `drivers/batteryMeasurement.py` | `main/drivers/battery_measurement.c/.h`    |
| `drivers/pomodoroTimer.py`    | `main/drivers/pomodoro_timer.c/.h`           |
| `drivers/dataTransfer.py`     | `main/drivers/device_settings.c/.h` (NVS instead of settings.json) |
| `drivers/cubeCommands.py`     | `main/drivers/cube_commands.c/.h`            |
| `drivers/bleManager.py`       | `main/drivers/ble_manager.c/.h` (NimBLE instead of aioble) |
| `time.ticks_ms / sleep_ms`    | `main/drivers/cube_time.c/.h`                |
| `drivers/perfMonitor.py`      | not ported (it was disabled, `PERF_ENABLED = False`) |
| `drivers/piezoElectric.py`, `lp5811_ledDriver.py` | not ported (not used by cube_app.py) |

## Steps

1. Scaffold the ESP-IDF project: top-level `CMakeLists.txt`, `main/CMakeLists.txt`,
   `idf_component.yml` (cJSON), `sdkconfig.defaults`.
   - Console on USB-Serial-JTAG: GPIO21 is the USB-sense input, but it is also
     UART0 TX, where ESP-IDF logs by default. Logging there would fight the pin.
   - FreeRTOS tick 1000 Hz so the 2-5 ms sound steps are accurate.
   - NimBLE, peripheral role only, preferred MTU 185, 1 connection.
2. `cube_time`: `ticks_ms()` (64-bit, keeps counting through light sleep, so no
   wrap-around maths) and an exact `sleep_ms()`.
3. Drivers, one at a time, register for register and number for number:
   LP5814 (every register write, timing code and animation), LSM6DSL (same tap
   configuration), alarm (LEDC PWM, same duty_u16 values and sound shapes),
   battery (ADC with calibration, same divider maths), pomodoro timer.
4. `device_settings`: same fields and defaults as `dataTransfer.py`, stored in NVS.
5. `cube_commands`: same text and JSON command grammar and error messages.
6. `ble_manager`: same service/characteristic UUIDs, same advertising layout
   (name in the advertisement, service UUID in the scan response, as aioble
   did), radio on only while USB is present, fully off on battery.
   BLE callbacks only parse and queue; the main loop executes (same rule as Python).
7. `cube_app`: port CubeController method by method in the same order:
   USB sense, double-tap state machine, light-sleep budget, start/reset session,
   LED feedback, breathing lights, session-end sound, breath cues, settings
   upload, remote commands, status JSON, main loop.
8. Review pass: re-read every Python file against its C file (constants,
   register values, timing, edge cases), then build with `idf.py build`.
