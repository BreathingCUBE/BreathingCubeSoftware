// cube_config.h - every setting that sat at the top of cube_app.py.
// Change behaviour here; cube_app.c reads these values.
#pragma once

#include <stdbool.h>

// ---- Pins (board R3) ----
#define PIN_I2C_SDA            6
#define PIN_I2C_SCL            7
#define PIN_IMU_INT1           4    // LSM6DSL INT1: ~11 ms high pulse per tap.
#define PIN_USB_SENSE          21   // Active low: 0 = USB VBUS present.
#define PIN_SPEAKER            10
#define PIN_BATTERY_ADC        1
#define PIN_BATTERY_ENABLE     5    // Drive high to connect the battery divider.

#define LP5814_I2C_ADDR        0x2C
#define LSM6DSL_I2C_ADDR       0x6A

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
#define TAP_FEEDBACK_MS             700   // LP5814 timing codes {2, 3, 4, 5} total 700 ms.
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
// true = the LP5814's exponential curve. Tested on the R3 cube (2026-11-30):
// exponential made the slow breathing visibly flicker, linear did not.
// Keep false unless the hardware changes. (The short feedback blinks use the
// exponential curve; they are too quick for it to show.)
#define BREATHING_EXPONENTIAL       false
// Lowest breathing brightness, in percent of the session colour; the LED
// stays faintly lit at the bottom of each breath instead of going dark.
// Did not cure the flicker above (that was the exponential curve).
// 0 = fade fully out (the Python behaviour).
#define BREATHING_FLOOR_PERCENT     0
// Still light (after the routine's breathing time): a steady glow in the
// session colour, at this percent of the colour's full brightness. The switch
// from breathing is immediate, so it also marks "breathing is done".
#define STILL_LIGHT_PERCENT         100
// The still light fades in (and later dims or fades out) in hardware over this
// LP5814 timing code: 11 = 1 s, 12 = 2 s, 13 = 4 s. 0 = switch instantly.
#define STILL_LIGHT_FADE_CODE       12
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
#define BREATH_CUES_ENABLED         false  // Soft tone on each inhale/exhale. Off by default.
#define BREATH_CUE_MAX_LATE_MS      300    // Skip a cue that is this late instead of playing it off-beat.
