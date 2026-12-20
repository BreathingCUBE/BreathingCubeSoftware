// cube_config.h - every setting that sat at the top of cube_app.py.
// Change behaviour here; cube_app.c reads these values.
#pragma once

#include <stdbool.h>

// ---- Board ----
// 3 = the R3 prototype (LP5814 LED driver).
// 4 = PCB R4 (LP5811 LED driver with boost; GPIOs remapped). Pins below are
//     from BreathingCubeHardware/BreathingCubeR4 (main.SchDoc, bms.SchDoc).
#define BOARD_REVISION         4

#if BOARD_REVISION == 3
// ---- Pins (board R3) ----
#define PIN_I2C_SDA            6
#define PIN_I2C_SCL            7
#define PIN_IMU_INT1           4    // LSM6DSL INT1: ~11 ms high pulse per tap.
#define PIN_USB_SENSE          21   // Active low: 0 = USB VBUS present.
#define PIN_SPEAKER            10
#define PIN_BATTERY_ADC        1
#define PIN_BATTERY_ENABLE     5    // Drive high to connect the battery divider.
#define PIN_BOOT_BUTTON        9    // BOOT button (pulled up). Only the power test uses it.
#else
// ---- Pins (board R4) ----
#define PIN_BATTERY_ADC        0    // AIn_BatteryV: battery through the 10k/12k divider.
#define PIN_LED_ENABLE         1    // IMU_INT2_OR_LP5814_EN -> R5 (0 R) -> LP5811 EN: high = boost on, chip
                                    // answers on I2C. (R33 to IMU INT2 is not fitted.)
#define PIN_BATTERY_ENABLE     3    // V_BATT_MEASURE_EN: drive high to connect the divider.
#define PIN_SPEAKER            4    // PWM_BUZZER: AO3400A gate; the piezo (LS1) sits on 3V3.
#define PIN_IMU_INT1           5    // LSM6DSL INT1: ~11 ms high pulse per tap.
#define PIN_I2C_SDA            6
#define PIN_I2C_SCL            7
#define PIN_BOOT_BUTTON        9    // SW2 (BOOT, pulled up). Not used.
#define PIN_USB_SENSE          10   // IS_USB = LM66200 ST, pulled up to 3V3. Active low: 0 = USB present.
#define PIN_DEBUG_LED_1        20   // GPIO_EXTRA_1: J1 and LED1 (220 R). Not used.
#define PIN_DEBUG_LED_2        21   // GPIO_EXTRA_2: J1 and LED1 (220 R). Not used.
#endif

#define LP5814_I2C_ADDR        0x2C   // R3
#define LP5811_I2C_CHIP        0x16   // R4: LP5811C in the BOM (I2C 0x58..0x5B). The driver uses
                                      // whichever version answers: the first R4 board's (2026-12-16)
                                      // answers as an LP5811A (chip 0x14, I2C 0x50..0x53).
#define LP5811_BOOST_MV        3000   // R4 LED supply: boost to this, or pass the input through
                                      // above it (the setting of the MicroPython driver).
#define LP5811_LED_CURRENT_UA  50000  // R4: each LED colour at full brightness (max 51 mA; the
                                      // Cree CLQ6B is rated 180-200 mA). The user's choice, 2026-12-16.
#define LSM6DSL_I2C_ADDR       0x6A

// Bring-up: while a session runs on USB power, log the LED chip's state
// (faults, PWM) this often. 0 = off.
#define LED_TRACE_MS           0

// ---- Wireless ----
// true  = BLE commands/status (drivers/ble_manager.c): always on while USB is
//         plugged in; on battery only for a short window after a double tap
//         or when a session ends, so the phone can sync.
// false = radio always off, for the longest battery life. (Was COMMUNICATION_MODE.)
#define BLE_ENABLED                 true
#define BLE_BATTERY_WINDOW_MS       60000   // On battery: advertise this long. 0 = never on battery.
#define BLE_BATTERY_IDLE_DISCONNECT_MS 120000  // On battery: drop a silent connection after this.
#define BLE_NAME_PREFIX             "BreathingCube-"   // + last 4 ID digits.
#define BLE_ADV_INTERVAL_MS         500                // Longer = less power, slower discovery.
#define REMOTE_QUEUE_MAX            4                  // Remote commands waiting for the main loop.
#define LOOP_POLL_MS                10                 // Loop interval while light sleep is not allowed.

// ---- Session modes ----
typedef enum {
    MODE_RESET = 0,
    MODE_START = 1,
} cube_mode_t;

// ---- Taps and LED feedback ----
#define DOUBLE_TAP_WINDOW_MS        700
#define TAP_FEEDBACK_MS             700   // The blink: 0.1 + 0.15 + 0.2 + 0.25 s (LP5811: ~0.63 s).
#define TAP_FEEDBACK_BRIGHTNESS     150
// First-tap blink brightness, percent of the colour's full brightness
// (was 50; brighter so the top tap is easy to see).
#define TAP_BLINK_PERCENT           75

// ---- Mode switching (side taps) ----
// Top tap, then a side tap within DOUBLE_TAP_WINDOW_MS: the next stored mode
// becomes active and blinks in its colour. More side taps keep cycling while
// they come within MODE_SWITCH_WINDOW_MS of each other. Only while idle.
#define MODE_SWITCH_WINDOW_MS       2500
// Top or side is told from the shake itself, not from TAP_SRC's axis bits
// (measured: top taps mostly reported X). The IMU keeps its latest
// TAP_SHAKE_SAMPLES readings (416 Hz) in its FIFO; after a tap the firmware
// waits TAP_SHAKE_SETTLE_MS for the shake to end, then compares how much the
// cube shook sideways (X, Y) with up-and-down (Z): the energy of each axis
// (sum of squares around its mean). Measured on top taps: Z had 2-6x the
// energy of X or Y, while peak to peak was sometimes equal (the cube rocks).
// Since the table stops a top tap going down, most of its shake is a short
// sharp bounce in Z; a side tap pushes the cube sideways.
#define TAP_SHAKE_SAMPLES           64    // About 154 ms; the shake is ~45 ms back when read.
// 1: print every tap's readings (mg) on the serial log, to tune the rule.
#define TAP_SHAKE_DUMP              0
#define TAP_SHAKE_SETTLE_MS         40    // Measured: the shake lasts ~25 ms.
// Side tap: the sideways energy is more than this many times the up-and-down
// one. Measured (2026-12-02, 33 taps on a desk): top taps 0.41-0.87, side
// taps 2.7-285 (two different sides). 1.5 sits between them in ratio terms.
#define SIDE_TAP_RATIO              1.5f
// IMU tap threshold, 1..31, in steps of 62.5 mg (+/-2 g range). Lower =
// lighter taps register, but more bumps count as taps (the tap lock below
// filters those while carrying). Python used 9 (about 0.56 g), which missed
// many second taps on a cube sitting on a desk.
#define TAP_THRESHOLD               5     // About 0.31 g.

// ---- Tap lock (carry the cube without triggering it) ----
// A double tap only counts if the cube sits upright (top face up) at both
// taps and did not tilt between them. To carry it, hold it any way but
// upright, or turn it on its side: taps then do nothing.
#define TAP_LOCK_ENABLED            true
#define TAP_UPRIGHT_MAX_TILT_DEG    25    // Max tilt from level that still counts as upright.
#define TAP_MAX_TILT_CHANGE_DEG     20    // Max tilt change between the two taps. (10 rejected desk taps at 11-14 deg.)
// Which way the IMU's Z axis points when the cube is upright:
// +1 = Z reads +1 g, -1 = Z reads -1 g (IMU mounted the other way up).
#define IMU_UP_AXIS_SIGN            1

// ---- Double drop (start/stop) ----
// true: a session starts or stops with a double drop instead of a double tap.
// Lift the cube a little (a few mm is enough) and let it come down onto the
// table, twice; a light knock of the cube on the table works too. Each
// landing counts as one tap: the first blinks, as a first tap does, and a
// second landing within DROP_WINDOW_MS starts or stops the session. Finger
// taps on the top no longer start or stop (between sessions they change the
// mode; see mode selection below). false: the double tap, unchanged.
#define DOUBLE_DROP_ENABLED         true
#define DROP_WINDOW_MS              1000  // The second drop must land within this of the first.
// A landing is a drop if the cube was coming down just before it: the IMU read
// lighter than DROP_LIGHT_MG in total (a cube moving down speeds up only while
// it reads under 1 g) for at least DROP_MIN_LIGHT_MS in a row, and gained at
// least DROP_MIN_SPEED_CM_S of downward speed that way.
// Measured (2026-12-09, 75 tap reports): light drops 5-37 cm/s over 31-108 ms,
// firm drops 28-47; finger taps 0-4 cm/s over 2-14 ms. Older recordings:
// bumps and touches 0-5 cm/s over 0-14 ms; gentle put-downs 6-10 cm/s, so a
// put-down may blink as a first drop (it takes two to start or stop).
// (The first version wanted ~0 g, a real fall: only firm drops got there.)
#define DROP_LIGHT_MG               900
#define DROP_MIN_LIGHT_MS           25
#define DROP_MIN_SPEED_CM_S         5
// A landing rings, and a tap report during that ringing still sees the same
// way down in the IMU's readings. A new drop must land at least this long
// after the last one. Quickest pair measured: 151 ms.
#define DROP_SAME_LANDING_MS        100
// The cube must land upright: within this of level. Looser than
// TAP_UPRIGHT_MAX_TILT_DEG, because it is read while the cube still rings
// (one recorded drop read 33 deg); a cube on its side reads ~90.
#define DROP_UPRIGHT_MAX_TILT_DEG   45

// ---- Mode selection: one tap on the table, then finger taps (drivers/mode_select.c) ----
// Between sessions, tap the cube down on the table once (it blinks in the
// active mode's colour) and leave it there. A finger tap on it within
// MODE_SELECT_IDLE_MS, while it stands upright within MODE_TAP_UPRIGHT_MAX_DEG,
// moves to the next mode and glows in its colour; each further finger tap
// moves on again. MODE_SELECT_IDLE_MS without a tap, or tapping the cube on
// the table, selects the mode shown (nothing starts). A double drop starts or
// stops a session as always. false: side taps switch modes instead.
// (Tried first, 2026-12-09: a double drop then a lift, which the knock's
// jolt spoiled; one tap and a lift, which picking the cube up or putting it
// down set off by accident; a double drop then a finger tap in the hand.)
// (2026-12-13: replaced by lift to choose, below, so a first drop no longer
// waits for finger taps and the start is never held up.)
#define MODE_SELECT_ENABLED         false
#define MODE_SELECT_IDLE_MS         3000
// Finger taps only count on a cube standing upright on the table: tilt from
// upright just before the tap. Resting on the table it reads 0.5-0.7 deg.
#define MODE_TAP_UPRIGHT_MAX_DEG    3.0f
#define MODE_SELECT_PERCENT         60    // Glow while selecting, percent of the mode's colour.
// After a first drop and while selecting, the tap threshold is lower so light
// finger taps count (steps of 62.5 mg).
#define TAP_THRESHOLD_SELECTING     4     // About 0.25 g.
// 1: after a first drop and while selecting, on USB, print each reading as
// "M,<ms>,<state>,<shake mg>,<tilt from upright deg>,<report>,<finger tap?>,<x>,<y>,<z mg>".
#define MODE_SELECT_TRACE           0

// ---- Lift to choose: start first, then pick the mode in the hand (drivers/mode_select.c) ----
// A double drop starts the session at once, in the active mode. Lift the cube
// within LIFT_WATCH_MS and finger taps count: the first pauses the session
// and glows in the next mode's colour; each further one moves on again. Tap
// it on the table twice to confirm: the session starts again, in that mode.
// Left on the table without that for LIFT_CHOSEN_IDLE_MS, the mode chosen
// stays selected and nothing starts. Lifted and put down with no finger tap
// (as when holding it to double tap, to stop), nothing changes and the tap
// on the table counts as usual. Not lifted in time: the session goes on.
#define LIFT_SELECT_ENABLED         true
#define LIFT_WATCH_MS               3000  // Lift within this after the start.
#define LIFT_SETTLE_MS              400   // The start's own landing rings this long (its jolt looked like a lift).
// Lifted: off the table, i.e. not standing still (shakiness under
// LIFT_REST_MG) and upright (within LIFT_TILT_DEG; on the table it reads
// 0.5-0.7 deg), for LIFT_MIN_MS without landing again. Picking it straight
// back up after the start counts too. A double drop to stop lifts it for
// ~100-200 ms and lands, so it does not count.
#define LIFT_TILT_DEG               4.0f
#define LIFT_MIN_MS                 250
#define LIFT_REST_MG                15.0f // At rest: shakiness under this (on the table it reads a few mg).
#define LIFT_TAP_DELAY_MS           400   // No finger taps this soon after the lift (picking it up jolts).
#define LIFT_HAND_IDLE_MS           4000  // Lifted but no finger tap this long: nothing is being chosen.
// Back on the table: upright within PLACE_UPRIGHT_MAX_DEG and at rest. With
// no mode chosen, for PLACE_AFTER_LANDING_MS after a landing on the table,
// or PLACE_REST_MS without one (set down gently): watching goes on. With a
// mode chosen, for LIFT_CHOSEN_IDLE_MS with no double tap: choosing ends.
#define PLACE_UPRIGHT_MAX_DEG       6.0f
#define PLACE_LANDING_VALID_MS      1500
#define PLACE_AFTER_LANDING_MS      150
#define PLACE_REST_MS               1500
#define LIFT_CHOSEN_IDLE_MS         5000

// ---- LED driver power (R4) ----
// 1 = pull the LP5811's EN low whenever the light is dark (about 7 mA less).
// Off: on R4 board 2 (2026-12-19) taps stopped working with it on (INT1
// fired with TAP_SRC = 0x00; IMU I2C reads were fine). Cause not found yet.
#define LED_POWER_SAVE              0

// ---- Power test ----
// 1 = instead of the normal app, step through fixed power states (Bluetooth,
// each LED colour, breathing, light sleep) for reading a USB power meter.
// Press BOOT to go to the next state (or wait POWER_TEST_STAGE_MS).
#define POWER_TEST                  0
#define POWER_TEST_STAGE_MS         3600000   // Only BOOT moves on.

// ---- Battery ----
// Measured every BATTERY_MEASURE_EVERY_MS through the 10k/12k divider (R3 and
// R4), switched on only while reading. Sent to the app as "battery" (percent)
// and "vbat" (mV). On battery the percent only goes down (the LEDs' load
// makes the voltage wobble); on USB it is charging and reads high.
#define BATTERY_MEASURE_EVERY_MS    60000
#define BATTERY_SETTLE_MS           5     // After switching the divider on.
// Over-voltage protection (always on): a lithium cell must never go above
// 4.2 V, so a reading over BATTERY_OVERVOLT_V means the charger is broken (R4
// board 1 put USB's 5 V on the battery line). While on USB (charging, the only
// time it can happen) the cube measures every BATTERY_USB_EVERY_MS. On a bad
// reading it shuts everything off: the session, light, sound and Bluetooth,
// then deep sleep (a short red blink first says why it went dark). It wakes
// every BATTERY_OVERVOLT_RECHECK_MS to measure again, before anything else
// starts, and only starts normally once the battery reads safe. It cannot stop the charger itself (no
// control pin): unplug USB.
#define BATTERY_OVERVOLT_V          4.30f
#define BATTERY_USB_EVERY_MS        10000
#define BATTERY_OVERVOLT_RECHECK_MS 60000
// 1 = log every reading as a "BATT" line, for tools/battery_watch.py.
#define BATTERY_WATCH               0

// ---- Low power ----
// Light sleep only runs on battery. While USB power is present the chip stays
// awake, because light sleep shuts off the USB serial port.
#define LOW_POWER_ENABLED           true
#define IDLE_SLEEP_MS               1000  // Longest single light sleep.
#define USB_DEBOUNCE_MS             20    // The USB sense pin must hold a new level this long.
#define BOOT_GRACE_MS               5000  // Stay awake this long after boot.

// How to read the last two digits of an 8-digit task_color like "#ffaa00ff":
//   COLOR_FORMAT_RGBA - opacity, as web colour pickers send it; the white LED stays off.
//   COLOR_FORMAT_RGBW - white LED level.
#define COLOR_FORMAT_RGBA           0
#define COLOR_FORMAT_RGBW           1
#define SERVER_COLOR_FORMAT         COLOR_FORMAT_RGBA

#define LIGHTS_ENABLED              true
// Breathing brightness curve. false = linear (the Python setting).
// true = the LED chip's exponential curve. Neither chip's exponential curve
// is smooth enough for a slow breath: on R3 (2026-11-30) and R4 (2026-12-16,
// the LP5811 steps through a 64-level table) it visibly flickered. Keep false.
// (The short feedback blinks use the exponential curve; they are too quick
// for it to show.)
#define BREATHING_EXPONENTIAL       false
// Breaths are drawn like a real one instead (drivers/led_curve.c): the light
// eases in and out like lung volume, evenly to the eye, from up to 12 (R4) or
// 16 (R3) straight slopes in the chip's smooth linear mode. The user found
// the earlier curve (speeding up into the top) stressful, 2026-12-17.
// Breathing floor: brightness at the bottom of each breath, percent of full.
// A glow (about half of full to the eye) instead of dark: PWM has 256 levels,
// and near the bottom each one is a big relative step (+100 %, +50 %, ...)
// that shows on a slow breath. 8 % (PWM 20, steps up to +5 %) still looked
// rough at the bottom to the user; at 20 % (PWM 51) no step is over +2 %
// (2026-12-17).
#define BREATHING_FLOOR_PERCENT     20
// Still light (after the routine's breathing time): a steady glow in the
// session colour, at this percent of the colour's full brightness. The switch
// from breathing is immediate, so it also marks "breathing is done".
#define STILL_LIGHT_PERCENT         100
// The still light fades in (and later dims or fades out) in the LED chip over
// this long (the chip's nearest step; LP5811: 2.06 s). 0 = switch instantly.
#define STILL_LIGHT_FADE_MS         2000
// Two soft wooden clacks when the breathing time ends and the still light starts.
#define BREATH_END_SOUND_ENABLED    true
// "Continue after timer": once the goal time is reached the cube shows a steady
// glow at this percent of the still light (a stopwatch, until a double tap).
// Eyes see brightness roughly logarithmically, so 50 % PWM only looks a little
// dimmer; 30 % reads as clearly "half" (it is the level the user approved).
#define OVERTIME_BRIGHTNESS_PERCENT 30

// ---- The 2-minute mark and stopwatch mode ----
// A session counts (is logged) once it reaches 2 minutes
// (SESSION_LOG_MIN_SECONDS). Then the cube gives one soft blink in the
// session colour, so you know without the phone. Timers with a goal of
// 2 minutes or less skip it: their goal sound says the same.
#define TWO_MINUTE_BLINK_ENABLED    true
#define TWO_MINUTE_BLINK_PERCENT    100   // Of the session colour; the blink rises and falls from dark.
// Stopwatch mode counts up with no goal until a double tap. The timer still
// needs an end, so it is set this far away (7 days).
#define STOPWATCH_MAX_SECONDS       (7 * 24 * 3600)

// ---- Sounds (drivers/alarm.c) ----
#define SOUNDS_ENABLED              true   // Master switch for every sound below.
// Session start: rising chirp. Session stop: falling chirp.
typedef enum {
    END_SOUND_PHRASE,
    END_SOUND_BOWL,
    END_SOUND_BELL,
    END_SOUND_NONE,
} end_sound_t;
#define SESSION_END_SOUND           END_SOUND_PHRASE
#define BREATH_CUES_ENABLED         true   // Allows a soft tone on each inhale/exhale; each mode turns
                                           // them on with the app's "Breathing sounds" (breath_sound).
#define BREATH_CUE_MAX_LATE_MS      300    // Skip a cue that is this late instead of playing it off-beat.
