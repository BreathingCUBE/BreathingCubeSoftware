// cube_app.c - the cube application (port of cube_app.py, CubeController).
//
// One main loop does all the work, physical input first:
//
//   IMU INT1 / USB pin -> poll_wake_pins ---+
//                                           +-> loop_once()
//   BLE write -> ble_manager (NimBLE task)  |     process_tap_events()
//     parse_command() (cube_commands.c)     |     process_remote_commands()  <- 1 per pass,
//     submit_command() -> remote_commands --+                                 only when no tap pending
//                                                 apply_command() -> start_session / reset_session /
//                                                                    upload_config_settings (shared with taps)
//
// Settings live in cube_config.h.

#include "cube_app.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "nvs_flash.h"

#include "cube_config.h"
#include "alarm.h"
#include "battery_measurement.h"
#include "ble_manager.h"
#include "cube_commands.h"
#include "cube_time.h"
#include "device_settings.h"
#include "event_log.h"
#include "lp5814_led_driver.h"
#include "lsm6dsl.h"
#include "pomodoro_timer.h"
#include "session_log.h"

#include <sys/time.h>
#include <time.h>

static const char *TAG = "cube";

// light_sleep_budget() results.
#define BUDGET_RUN_NOW    0    // Run the next pass now.
#define BUDGET_NO_SLEEP  (-1)  // Light sleep not allowed: wait LOOP_POLL_MS instead.

#define RESULT_MAX_LEN   BLE_RESULT_MAX_LEN

// After INT1 was high, wait this long before trusting TAP_SRC on its own, so
// the tap that pulse already reported is not counted again (pulse is ~11 ms).
#define INT1_SETTLE_MS   30

// Tap lock: accelerometer in the +/-2 g range (LSM6DSL setting).
#define ACCEL_G_PER_LSB     0.000061f
// The cube counts as "at rest" once REST_STABLE_READS readings in a row are
// each close to 1 g and point within REST_MAX_WOBBLE_DEG of each other. One
// reading near 1 g is not enough: while the cube rings after a tap, the total
// swings through 1 g pointing in random directions (measured: 150 deg, then
// 30 deg, 10 ms apart, on a cube sitting still on a desk).
// Tuned for speed (2026-11-30): with 15 ms / 3 deg / 0.90-1.10 g the lock
// added 22-92 ms after the second tap; the angle limits it feeds (25 deg
// upright, 10 deg change) leave room for the looser values below.
#define REST_MIN_G            0.88f
#define REST_MAX_G            1.12f
#define REST_MAX_WOBBLE_DEG   4.0f
#define REST_STABLE_READS     3
#define REST_FIRST_DELAY_MS   5     // Let the sharpest part of the tap shock pass first.
#define REST_READ_INTERVAL_MS 3     // Accelerometer makes a new reading every 2.4 ms.
#define REST_READ_TRIES       40    // Give up (cube is moving) after ~135 ms.

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

// Gravity direction measured by the accelerometer, in g.
typedef struct {
    float x, y, z;
} gravity_t;

// A tap's shake, from the IMU's FIFO.
typedef struct {
    float p2p[3];    // Peak to peak per axis, g.
    float energy[3]; // Sum of squares around the axis's mean, g^2.
    float mean_z;    // About +/-1 g when the readings are in X, Y, Z order.
    size_t count;
} shake_t;

// Everything CubeController kept in `self`.
typedef struct {
    int64_t boot_ms;
    char cube_id[24];       // "cube-" + factory MAC, e.g. "cube-a1b2c3d4e5f6".
    char ble_name[32];      // "BreathingCube-" + last 4 ID digits, upper case.

    // ---- Hardware ----
    i2c_master_bus_handle_t i2c;
    lp5814_t lp;
    lsm6dsl_t lsm6dsl;
    bool lsm6dsl_ok;
    battery_measurement_t battery;
    alarm_t alarm;

    // ---- Settings and timer ----
    device_settings_t settings;   // The active mode: what a session uses.
    mode_slots_t modes;           // Up to MODE_SLOTS stored modes; settings = modes.slots[active].
    pomodoro_timer_t timer;
    cube_mode_t mode;             // The controller toggles between reset and start.
    int64_t mode_switch_until_ms; // Side taps cycle modes until then (0 = not switching).

    // ---- Clock and session log ----
    bool clock_valid;             // The app set the clock since boot.
    uint32_t session_start_epoch; // 0 if the clock was not set at the start.
    uint32_t session_start_uptime_s;
    char session_task[SETTINGS_TASK_MAX_LEN];

    // ---- Taps ----
    int test_num;                 // Taps counted since boot (for the log).
    bool lsm6dsl_irq_pending;
    bool int1_was_high;           // INT1 level on the previous pass (edge detection).
    int64_t int1_high_ms;         // Last time INT1 was seen high.
    bool have_polled_tap_source;  // TAP_SRC already read by poll_wake_pins().
    uint8_t polled_tap_source;
    bool tap_waiting_for_second;
    int64_t first_tap_ms;
    gravity_t first_tap_gravity;  // Orientation at the first tap (tap lock).

    // ---- USB power ----
    bool usb_irq_pending;
    bool usb_power_present;

    // ---- Session phase ----
    bool still_phase;             // true = breathing time is over: steady glow.
    bool overtime;                // true = past the goal with "continue": dimmed light.
    uint8_t session_color[4];     // The colour lit now ({R, G, B, W}); changes in a colour-cycling stopwatch.
    int8_t palette_index;         // session_color's place in CYCLE_PALETTE, -1 = not in it.
    int64_t next_color_ms;        // Stopwatch: session time of the next colour change (0 = none).
    bool two_min_marked;          // The session reached SESSION_LOG_MIN and gave its blink.
    int64_t restore_lights_at_ms; // After the 2-minute blink: put the session light back (0 = nothing to do).
    bool led_manual;              // LP5814 is in manual mode (still light), not animating.
    bool led_off_pending;         // Session finished: power the LED chip down once the fade-out is over.

    // ---- Breathing cues ----
    bool breath_cue_scheduled;
    int64_t next_breath_cue_ms;
    bool breath_cue_inhale;

    // ---- Remote commands (BLE) ----
    QueueHandle_t remote_commands;
    char last_command_result[RESULT_MAX_LEN];   // "" = none yet.

    // ---- Debug ----
    int64_t event_dump_at_ms[2];  // When to print the event log (0 = not scheduled).
} cube_controller_t;

static cube_controller_t cube;

// Forward declarations: callbacks and methods used before they are defined.
static void on_session_complete(void);
static void on_reminder(void);
static bool submit_command(const cube_command_t *cmd);
static void comm_state_changed(void);
static void start_breathing_lights(void);
static bool read_gravity_at_rest(gravity_t *g);
static float tilt_from_upright_deg(const gravity_t *g);
static void publish_sessions(void);

// ============================================================
// Mode slots, clock and session log
// ============================================================

// Copy a stored mode onto settings (the legacy fields stay as they are).
static void slot_to_settings(const mode_slot_t *slot, device_settings_t *s)
{
    device_settings_copy_text(s->task, sizeof(s->task), slot->task);
    s->stopWatchPresetTime = slot->goal;
    s->breathe_time = slot->breathe_time;
    memcpy(s->RGBW, slot->rgbw, sizeof(s->RGBW));
    s->breath_pattern = slot->breath_pattern < BREATH_PATTERN_COUNT ? slot->breath_pattern : BREATH_BOX;
    s->continue_after = slot->continue_after;
    s->stopwatch = slot->stopwatch;
    s->color_every = slot->color_every;
}

static void settings_to_slot(const device_settings_t *s, mode_slot_t *slot)
{
    slot->used = true;
    device_settings_copy_text(slot->task, sizeof(slot->task), s->task);
    slot->goal = s->stopWatchPresetTime;
    slot->breathe_time = s->breathe_time;
    memcpy(slot->rgbw, s->RGBW, sizeof(slot->rgbw));
    slot->breath_pattern = s->breath_pattern;
    slot->continue_after = s->continue_after;
    slot->stopwatch = s->stopwatch;
    slot->color_every = s->color_every;
}

// Make cube.settings the active slot's routine (and save it, so the legacy
// settings in NVS match).
static void apply_active_slot(void)
{
    const mode_slot_t *slot = &cube.modes.slots[cube.modes.active];
    if (!slot->used) {
        return;
    }
    slot_to_settings(slot, &cube.settings);
    device_settings_save(&cube.settings);
}

// The next used slot after `from`, wrapping around; `from` if it is the only one.
static uint8_t next_used_slot(uint8_t from)
{
    for (int i = 1; i <= MODE_SLOTS; i++) {
        const uint8_t j = (uint8_t)((from + i) % MODE_SLOTS);
        if (cube.modes.slots[j].used) {
            return j;
        }
    }
    return from;
}

// Seconds since boot (keeps counting through light sleep).
static uint32_t uptime_s(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000000);
}

// Unix seconds, or 0 while the app has not set the clock since boot.
static uint32_t clock_now(void)
{
    if (!cube.clock_valid) {
        return 0;
    }
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (uint32_t)tv.tv_sec;
}

// A session ended after `duration_s` seconds: keep it until the app has it
// (only if it reached the 2-minute minimum).
static void log_finished_session(uint32_t duration_s)
{
    if (session_log_add(cube.session_start_epoch, cube.session_start_uptime_s, duration_s,
                        cube.session_task)) {
        publish_sessions();
    }
}

// The oldest logged sessions, as JSON, for the BLE Sessions characteristic:
// {"pending":5,"boot":3,"up":5021,"clock":true,
//  "s":[{"q":12,"t":1796200000,"u":4410,"b":3,"d":1500,"n":"Read"}, ...]}
//   pending  how many sessions are waiting in total (this page holds the first few)
//   q seq, t start (Unix s, 0 = unknown), u start (s since boot), b boot, d duration (s), n task
// The app saves the page, sends {"cmd":"ack","upto":<last q>}, and reads again.
static void publish_sessions(void)
{
    if (!BLE_ENABLED) {
        return;
    }
    const size_t pending = session_log_count();
    for (size_t page = pending < 3 ? pending : 3;; page--) {
        cJSON *root = cJSON_CreateObject();
        if (root == NULL) {
            return;
        }
        cJSON_AddNumberToObject(root, "pending", (double)pending);
        cJSON_AddNumberToObject(root, "boot", session_log_boot());
        cJSON_AddNumberToObject(root, "up", uptime_s());
        cJSON_AddBoolToObject(root, "clock", cube.clock_valid);
        cJSON *list = cJSON_AddArrayToObject(root, "s");
        for (size_t i = 0; i < page && list != NULL; i++) {
            logged_session_t s;
            if (!session_log_get(i, &s)) {
                continue;
            }
            cJSON *item = cJSON_CreateObject();
            if (item == NULL) {
                break;
            }
            cJSON_AddNumberToObject(item, "q", s.seq);
            cJSON_AddNumberToObject(item, "t", s.start_epoch);
            cJSON_AddNumberToObject(item, "u", s.start_uptime_s);
            cJSON_AddNumberToObject(item, "b", s.boot);
            cJSON_AddNumberToObject(item, "d", s.duration_s);
            cJSON_AddStringToObject(item, "n", s.task);
            cJSON_AddItemToArray(list, item);
        }
        char *json = cJSON_PrintUnformatted(root);
        cJSON_Delete(root);
        if (json == NULL) {
            return;
        }
        // Long task names: put fewer sessions on the page so it fits.
        if (strlen(json) < BLE_SESSIONS_MAX_LEN || page == 0) {
            ble_manager_set_sessions(json);
            cJSON_free(json);
            return;
        }
        cJSON_free(json);
    }
}

// ============================================================
// Setup
// ============================================================

static void init_nvs(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);
}

static void init_ids(void)
{
    // Stable ID from the chip's factory MAC (same as MicroPython's
    // machine.unique_id()). The phone app uses it to find this cube's
    // profile in Firebase (cubes/{CUBE_ID}), so no login is needed.
    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_efuse_mac_get_default(mac));
    snprintf(cube.cube_id, sizeof(cube.cube_id), "cube-%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);

    // The advertised name ends in the last 4 ID digits so a phone can tell cubes apart.
    const char *last4 = cube.cube_id + strlen(cube.cube_id) - 4;
    snprintf(cube.ble_name, sizeof(cube.ble_name), "%s%s", BLE_NAME_PREFIX, last4);
    for (char *c = cube.ble_name + strlen(BLE_NAME_PREFIX); *c; c++) {
        *c = (char)toupper((unsigned char)*c);
    }
}

static void init_gpio(void)
{
    // Inputs without pulls, like MicroPython's Pin(n, Pin.IN).
    const gpio_config_t inputs = {
        .pin_bit_mask = (1ULL << PIN_IMU_INT1) | (1ULL << PIN_USB_SENSE),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&inputs));

    // Battery divider MOSFET enable (active high).
    const gpio_config_t battery_enable = {
        .pin_bit_mask = 1ULL << PIN_BATTERY_ENABLE,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&battery_enable));
    gpio_set_level(PIN_BATTERY_ENABLE, 1);
}

static void init_i2c(void)
{
    const i2c_master_bus_config_t bus_config = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = PIN_I2C_SDA,
        .scl_io_num = PIN_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ESP_ERROR_CHECK(i2c_new_master_bus(&bus_config, &cube.i2c));
}

static bool init_lp5814(void)
{
    ESP_ERROR_CHECK(lp5814_create(&cube.lp, cube.i2c, LP5814_I2C_ADDR));
    if (!lp5814_ping(&cube.lp)) {
        ESP_LOGE(TAG, "LP5814 not detected (NACK)");
        return false;
    }
    ESP_LOGI(TAG, "LP5814 detected (ACK)");
    return true;
}

static void measure_battery_once(void)
{
    if (battery_measurement_init(&cube.battery, PIN_BATTERY_ADC, 10, 50) != ESP_OK) {
        ESP_LOGE(TAG, "Battery ADC not available");
        return;
    }
    float volts;
    if (battery_measure(&cube.battery, &volts) == ESP_OK) {
        ESP_LOGI(TAG, "Battery voltage: %.2f V", volts);
    }
}

// Print the event log a few seconds after USB appears, so a serial monitor
// has time to connect (twice, in case the first one was missed).
static void schedule_event_dump(void)
{
    cube.event_dump_at_ms[0] = ticks_ms() + 4000;
    cube.event_dump_at_ms[1] = ticks_ms() + 10000;
}

static void process_event_dump(void)
{
    for (int i = 0; i < 2; i++) {
        if (cube.event_dump_at_ms[i] != 0 && ticks_ms() >= cube.event_dump_at_ms[i]) {
            cube.event_dump_at_ms[i] = 0;
            if (cube.usb_power_present) {
                event_log_dump();
            }
        }
    }
}

// CubeController.__init__()
static void controller_init(void)
{
    memset(&cube, 0, sizeof(cube));
    cube.boot_ms = ticks_ms();
    event_log_init();
    event_log_add("boot reset_reason", esp_reset_reason());

    // ---- Hardware ----
    init_nvs();
    init_ids();
    init_gpio();
    measure_battery_once();
    init_i2c();
    init_lp5814();

    cube.lsm6dsl_ok = lsm6dsl_create(&cube.lsm6dsl, cube.i2c, LSM6DSL_I2C_ADDR) == ESP_OK;
    if (!cube.lsm6dsl_ok) {
        ESP_LOGE(TAG, "IMU missing: taps will not work");
    }

    alarm_init(&cube.alarm, PIN_SPEAKER, 4000);

    // ---- Settings, modes and timer ----
    // The active mode slot is what a session uses; cube.settings is its
    // working copy (plus the legacy fields).
    device_settings_load(&cube.settings);
    mode_slots_load(&cube.modes, &cube.settings);
    apply_active_slot();
    session_log_init();
    pomodoro_init(&cube.timer, on_session_complete, on_reminder);

    // ---- USB power ----
    // This input is active low: 0 means USB VBUS is present.
    cube.usb_power_present = gpio_get_level(PIN_USB_SENSE) == 0;
    ESP_LOGI(TAG, "USB VBUS present: %s", cube.usb_power_present ? "yes" : "no");
    event_log_add("usb present", cube.usb_power_present);
    if (cube.usb_power_present) {
        schedule_event_dump();
    }

    // ---- BLE ----
    cube.remote_commands = xQueueCreate(REMOTE_QUEUE_MAX, sizeof(cube_command_t));
    configASSERT(cube.remote_commands != NULL);
    if (BLE_ENABLED) {
        const ble_manager_config_t ble_config = {
            .name = cube.ble_name,
            .adv_interval_ms = BLE_ADV_INTERVAL_MS,
            .idle_disconnect_ms = BLE_BATTERY_IDLE_DISCONNECT_MS,
            .submit_command = submit_command,
        };
        ble_manager_init(&ble_config);
        publish_sessions();
    }

    cube.mode = MODE_RESET;
    const uint8_t *rgbw = cube.settings.RGBW;
    ESP_LOGI(TAG, "ID %s, BLE name %s", cube.cube_id, cube.ble_name);
    ESP_LOGI(TAG, "Loaded RGBW [R, G, B, W]: [%u, %u, %u, %u]", rgbw[0], rgbw[1], rgbw[2], rgbw[3]);

    // Boot sound: three wooden clacks.
    if (SOUNDS_ENABLED) {
        alarm_wooden_clack(&cube.alarm, 650, 16000);
        alarm_wooden_clack(&cube.alarm, 1000, 16000);
        alarm_wooden_clack(&cube.alarm, 1100, 16000);
    }
}

// CubeController.setup()
static void setup(void)
{
    ESP_LOGI(TAG, "cube_app running, BLE %s", BLE_ENABLED ? "enabled" : "off");
    if (LIGHTS_ENABLED) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_stop_cmd(&cube.lp));
    } else {
        ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_init_auto(&cube.lp, LP5814_PEAK_CURRENT_MAX, false));
    }

    if (cube.lsm6dsl_ok) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(lsm6dsl_init(&cube.lsm6dsl));
        // Gyro is unused; taps only need the accelerometer.
        ESP_ERROR_CHECK_WITHOUT_ABORT(lsm6dsl_gyro_deinit(&cube.lsm6dsl));
        ESP_ERROR_CHECK_WITHOUT_ABORT(lsm6dsl_set_tap_threshold(&cube.lsm6dsl, TAP_THRESHOLD));
        ESP_LOGI(TAG, "Tap threshold %d (about %d mg)", TAP_THRESHOLD, TAP_THRESHOLD * 625 / 10);
        // The IMU keeps its latest readings, to tell top taps from side taps.
        ESP_ERROR_CHECK_WITHOUT_ABORT(lsm6dsl_fifo_start(&cube.lsm6dsl, TAP_SHAKE_SAMPLES));

        // Log which way gravity points, to check IMU_UP_AXIS_SIGN.
        gravity_t g;
        if (read_gravity_at_rest(&g)) {
            ESP_LOGI(TAG, "Gravity x=%.2f y=%.2f z=%.2f g, tilt from upright %.0f deg",
                     g.x, g.y, g.z, tilt_from_upright_deg(&g));
        } else {
            ESP_LOGI(TAG, "Gravity: cube not at rest at boot");
        }
    }

    // Wake from light sleep as soon as the IMU raises INT1 for a tap, or USB
    // is plugged in (the sense pin goes low). Light sleep only happens on
    // battery, when the sense pin is high.
    ESP_ERROR_CHECK(gpio_wakeup_enable(PIN_IMU_INT1, GPIO_INTR_HIGH_LEVEL));
    ESP_ERROR_CHECK(gpio_wakeup_enable(PIN_USB_SENSE, GPIO_INTR_LOW_LEVEL));
    ESP_ERROR_CHECK(esp_sleep_enable_gpio_wakeup());
}

// ============================================================
// USB power
// ============================================================

// BLE runs only on USB power; battery alone keeps the radio off.
static void update_ble_power(void)
{
    if (!BLE_ENABLED) {
        return;
    }
    if (cube.usb_power_present) {
        ble_manager_request_window("USB power", 0);  // No timeout.
    } else {
        ble_manager_stop_radio("on battery");
    }
}

// On battery the radio is off. Open a short advertising window so the
// phone can sync the change (no effect on USB power, where BLE is always on).
static void open_ble_window_on_battery(const char *reason)
{
    if (BLE_ENABLED && BLE_BATTERY_WINDOW_MS > 0 && !cube.usb_power_present) {
        ble_manager_request_window(reason, BLE_BATTERY_WINDOW_MS);
    }
}

static void process_usb_sense(void)
{
    if (!cube.usb_irq_pending) {
        return;
    }
    cube.usb_irq_pending = false;

    // Ignore glitches: only act if the pin still shows the new level after
    // a short wait.
    const bool present = gpio_get_level(PIN_USB_SENSE) == 0;
    if (present == cube.usb_power_present) {
        return;
    }
    sleep_ms(USB_DEBOUNCE_MS);
    if ((gpio_get_level(PIN_USB_SENSE) == 0) != present) {
        return;
    }

    cube.usb_power_present = present;
    ESP_LOGI(TAG, "%s", present ? "USB VBUS connected" : "USB VBUS disconnected");
    event_log_add("usb present", present);
    if (present) {
        schedule_event_dump();
    }
    update_ble_power();
    comm_state_changed();   // "usb" is part of the status.
}

// ============================================================
// LEDs
// ============================================================

// One-shot LED blink (700 ms) in the given {R, G, B, W} colour.
static void led_feedback(const uint8_t rgbw[4])
{
    cube.led_manual = false;  // The blink re-initializes the chip in animation mode.
    ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_blink_animation(&cube.lp, rgbw));
}

// The phone app's breathing patterns, as LP5814 shapes. The LED moves
// through five levels (percent of the colour) with timing codes between them
// (LP5814_TIME_MS: 11 = 1 s, 12 = 2 s, 13 = 4 s, 14 = 6 s, 15 = 8 s). The
// LP5814 has no 5.5 s step, so "coherent" is 6 s in, 6 s out. The phone app
// (src/mobile/src/lib/routines.ts, PATTERNS) draws the same shapes; a unit
// test there checks that both lists have the same names.
typedef struct {
    const char *name;        // JSON "pattern" value
    uint8_t levels[5];
    uint8_t times[4];
    uint32_t inhale_ms;      // From the start of a breath to the exhale (for breath cues)
    uint32_t exhale_ms;      // From the exhale to the next breath
} breath_shape_t;

static const breath_shape_t BREATH_SHAPES[BREATH_PATTERN_COUNT] = {
    [BREATH_BOX]      = {"box",      {0, 100, 100, 0, 0},   {13, 13, 13, 13}, 8000, 8000},   // 4 in, 4 hold, 4 out, 4 hold
    [BREATH_478]      = {"478",      {0, 100, 100, 100, 0}, {13, 14, 11, 15}, 11000, 8000},  // 4 in, 6+1 hold, 8 out
    [BREATH_COHERENT] = {"coherent", {0, 100, 0, 0, 0},     {14, 14, 0, 0},   6000, 6000},   // 6 in, 6 out
    [BREATH_SIGH]     = {"sigh",     {0, 70, 100, 0, 0},    {12, 11, 14, 0},  3000, 6000},   // 2 in, 1 top-up in, 6 out
    [BREATH_EXHALE]   = {"exhale",   {0, 100, 0, 0, 0},     {13, 15, 0, 0},   4000, 8000},   // 4 in, 8 out
    [BREATH_TRIANGLE] = {"triangle", {0, 100, 100, 0, 0},   {13, 13, 13, 0},  8000, 4000},   // 4 in, 4 hold, 4 out
    [BREATH_ENERGIZE] = {"energize", {0, 100, 0, 0, 0},     {13, 12, 0, 0},   4000, 2000},   // 4 in, 2 out
};

static const breath_shape_t *current_breath_shape(void)
{
    const uint8_t id = cube.settings.breath_pattern;
    return &BREATH_SHAPES[id < BREATH_PATTERN_COUNT ? id : BREATH_BOX];
}

// The session colour at `percent` of its brightness, halved again past the
// goal (overtime) so it is clear the goal is done.
static void session_rgbw(uint8_t out[4], uint32_t percent)
{
    if (cube.overtime) {
        percent = percent * OVERTIME_BRIGHTNESS_PERCENT / 100;
    }
    for (int i = 0; i < 4; i++) {
        out[i] = (uint8_t)((cube.session_color[i] * percent + 50) / 100);
    }
}

// The phone app's colour palette, in its order ({R, G, B, W}; the app's
// #RRGGBBAA with the white LED off). A colour-cycling stopwatch steps through
// it. Must match PALETTE in src/mobile/src/lib/protocol.ts (a unit test
// there checks).
static const uint8_t CYCLE_PALETTE[][4] = {
    {0xff, 0xff, 0xff, 0},   // White
    {0xff, 0xaa, 0x00, 0},   // Amber
    {0xd6, 0x52, 0x00, 0},   // Ember
    {0xff, 0x69, 0xb4, 0},   // Pink
    {0xff, 0x92, 0xf0, 0},   // Blush
    {0xff, 0x00, 0xff, 0},   // Magenta
    {0x6f, 0x00, 0xd6, 0},   // Violet
    {0x00, 0x00, 0xff, 0},   // Blue
    {0x60, 0xff, 0xff, 0},   // Cyan
    {0x00, 0xff, 0x00, 0},   // Green
};
#define CYCLE_PALETTE_COUNT ((int8_t)(sizeof(CYCLE_PALETTE) / sizeof(CYCLE_PALETTE[0])))

static int8_t palette_index_of(const uint8_t rgbw[4])
{
    for (int8_t i = 0; i < CYCLE_PALETTE_COUNT; i++) {
        if (memcmp(CYCLE_PALETTE[i], rgbw, 4) == 0) {
            return i;
        }
    }
    return -1;
}

// The breathing animation in the session colour and pattern, repeated forever.
static void start_breathing_lights(void)
{
    const breath_shape_t *shape = current_breath_shape();
    uint8_t rgbw[4];
    session_rgbw(rgbw, 100);
    cube.led_manual = false;
    esp_err_t err = lp5814_init_auto(&cube.lp, LP5814_PEAK_CURRENT_MAX, BREATHING_EXPONENTIAL);
    if (err == ESP_OK) {
        err = lp5814_led_all_shape(&cube.lp, rgbw, shape->levels, shape->times,
                                   LP5814_REPEAT_FOREVER, BREATHING_FLOOR_PERCENT);
    }
    if (err == ESP_OK) {
        err = lp5814_start_cmd(&cube.lp);
    }
    ESP_ERROR_CHECK_WITHOUT_ABORT(err);
}

// After the breathing time: a steady glow in the session colour. The chip
// fades to the new level by itself (STILL_LIGHT_FADE_CODE). Already in manual
// mode (e.g. dimming at the goal), only the level changes, so it fades
// smoothly from the current glow.
static void start_still_light(void)
{
    uint8_t rgbw[4];
    session_rgbw(rgbw, STILL_LIGHT_PERCENT);
    esp_err_t err = ESP_OK;
    if (!cube.led_manual) {
        err = lp5814_init_manual(&cube.lp, LP5814_PEAK_CURRENT_MAX, 0, BREATHING_EXPONENTIAL,
                                 STILL_LIGHT_FADE_CODE);
        cube.led_manual = err == ESP_OK;
    }
    if (err == ESP_OK) {
        err = lp5814_set_rgbw(&cube.lp, rgbw);
    }
    ESP_ERROR_CHECK_WITHOUT_ABORT(err);

    // Read back what the chip is doing: AUTO_EN bits (low nibble of
    // DEV_CONFIG3) must be 0, and the manual PWM must hold the still level.
    uint8_t config3 = 0xEE, pwm[4] = {0};
    lp5814_read_reg(&cube.lp, 0x04, &config3);
    for (int i = 0; i < 4; i++) {
        lp5814_read_reg(&cube.lp, 0x18 + i, &pwm[i]);
    }
    ESP_LOGI(TAG, "Still light: DEV_CONFIG3=0x%02X (auto bits %s), PWM W,B,G,R = %u,%u,%u,%u",
             config3, (config3 & 0x0F) == 0 ? "off" : "ON", pwm[0], pwm[1], pwm[2], pwm[3]);
}

// Lights out at the goal (no "continue"): a still light fades out; an
// animation stops.
static void stop_session_lights(void)
{
    if (cube.led_manual) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_set_rgbw(&cube.lp, (const uint8_t[4]){0, 0, 0, 0}));
    } else {
        ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_stop_cmd(&cube.lp));
    }
}

// Whatever the running session should show now: breathing or still light.
static void show_session_lights(void)
{
    if (cube.still_phase) {
        start_still_light();
    } else {
        start_breathing_lights();
    }
}

// Session lights are on from the start until the goal, and after it only with
// "continue after timer" (without it the lights stop at the goal).
static bool session_lights_on(void)
{
    return cube.mode == MODE_START && !(cube.timer.session_done && !cube.settings.continue_after);
}

// Put the session light back after a tap blink replaced it.
static void restore_session_lights(void)
{
    if (LIGHTS_ENABLED && session_lights_on()) {
        show_session_lights();
    }
}

// Tap blink in a colour at TAP_BLINK_PERCENT of its brightness.
static void tap_blink(const uint8_t rgbw[4])
{
    if (!LIGHTS_ENABLED) {
        return;
    }
    uint8_t c[4];
    for (int i = 0; i < 4; i++) {
        c[i] = (uint8_t)((rgbw[i] * TAP_BLINK_PERCENT + 50) / 100);
    }
    led_feedback(c);
}

// ============================================================
// Mode switching (top tap, then side taps; only between sessions)
// ============================================================

// Side tap: the next stored mode becomes active and blinks in its colour.
// Saved to flash once switching ends (finish_mode_switch), not on every tap.
static void switch_to_next_mode(int64_t now)
{
    const uint8_t from = cube.modes.active;
    const uint8_t to = next_used_slot(from);
    cube.modes.active = to;
    slot_to_settings(&cube.modes.slots[to], &cube.settings);
    cube.mode_switch_until_ms = now + MODE_SWITCH_WINDOW_MS;
    ESP_LOGI(TAG, "Side tap: mode %u -> %u (%s)", from + 1, to + 1, cube.settings.task);
    event_log_add("mode switch to", to);
    tap_blink(cube.settings.RGBW);
    comm_state_changed();
}

// Switching is over (window passed, a top tap, a session start): keep the choice.
static void finish_mode_switch(void)
{
    if (cube.mode_switch_until_ms == 0) {
        return;
    }
    cube.mode_switch_until_ms = 0;
    mode_slots_save(&cube.modes);
    device_settings_save(&cube.settings);
    ESP_LOGI(TAG, "Mode %u selected: %s", cube.modes.active + 1, cube.settings.task);
}

// ============================================================
// Sounds
// ============================================================

// A tap silences the session-end sound.
static bool imu_int1_is_high(void)
{
    return gpio_get_level(PIN_IMU_INT1) == 1;
}

static void play_session_end_sound(void)
{
    switch (SESSION_END_SOUND) {
    case END_SOUND_PHRASE:
        alarm_rising_phrase(&cube.alarm, imu_int1_is_high);
        break;
    case END_SOUND_BOWL:
        alarm_singing_bowl(&cube.alarm, imu_int1_is_high);
        break;
    case END_SOUND_BELL:
        alarm_bell(&cube.alarm, 4000, 1000, 20, 150, 32768);
        break;
    case END_SOUND_NONE:
        break;
    }
}

// Start inhale/exhale cues in step with the breathing pattern. The LED
// pattern starts with "rise" (inhale), so the first cue is now.
static void start_breath_cues(void)
{
    cube.breath_cue_inhale = true;
    cube.breath_cue_scheduled = SOUNDS_ENABLED && BREATH_CUES_ENABLED;
    cube.next_breath_cue_ms = ticks_ms();
}

static void process_breath_cues(void)
{
    if (!cube.breath_cue_scheduled || cube.mode != MODE_START || cube.still_phase) {
        return;
    }
    if (cube.tap_waiting_for_second || cube.lsm6dsl_irq_pending) {
        return;  // Never delay a tap.
    }
    const int64_t late = ticks_ms() - cube.next_breath_cue_ms;
    if (late < 0) {
        return;
    }
    if (late <= BREATH_CUE_MAX_LATE_MS) {
        if (cube.breath_cue_inhale) {
            alarm_inhale_cue(&cube.alarm);
        } else {
            alarm_exhale_cue(&cube.alarm);
        }
    }
    const breath_shape_t *shape = current_breath_shape();
    int64_t wait = cube.breath_cue_inhale ? shape->inhale_ms : shape->exhale_ms;
    if (wait < 1) {
        wait = 1;
    }
    cube.breath_cue_inhale = !cube.breath_cue_inhale;
    // Step from the planned time, not from now, so cues don't drift.
    cube.next_breath_cue_ms += wait;
}

// ============================================================
// Sessions (shared by taps and remote commands)
// ============================================================

// Wait until TAP_FEEDBACK_MS have passed since `started_ms`, so the blink
// finishes before the next animation replaces it.
static void wait_for_feedback(int64_t started_ms)
{
    sleep_ms(TAP_FEEDBACK_MS - (ticks_ms() - started_ms));
}

// A routine: breathe for breathe_time, then still light until the goal
// (stopWatchPresetTime), where the end sound plays. breathe_time 0 = still
// light from the start; breathe_time >= the goal = breathe throughout.
static void start_session(void)
{
    finish_mode_switch();
    cube.mode = MODE_START;
    cube.session_start_epoch = clock_now();
    cube.session_start_uptime_s = uptime_s();
    device_settings_copy_text(cube.session_task, sizeof(cube.session_task), cube.settings.task);
    const uint32_t goal = cube.settings.stopWatchPresetTime;
    const uint32_t breathe = cube.settings.breathe_time;
    const bool stopwatch = cube.settings.stopwatch;
    cube.still_phase = breathe == 0;
    cube.overtime = false;
    cube.led_off_pending = false;
    memcpy(cube.session_color, cube.settings.RGBW, sizeof(cube.session_color));
    cube.palette_index = palette_index_of(cube.session_color);
    cube.next_color_ms = stopwatch && cube.settings.color_every > 0 ? (int64_t)cube.settings.color_every * 1000 : 0;
    cube.two_min_marked = false;
    cube.restore_lights_at_ms = 0;
    const int64_t t = ticks_ms();
    if (LIGHTS_ENABLED) {
        led_feedback(cube.settings.RGBW);
    }
    if (SOUNDS_ENABLED) {
        alarm_chirp_up(&cube.alarm);  // Plays during the LED blink, not after it.
    }
    if (LIGHTS_ENABLED) {
        wait_for_feedback(t);
        show_session_lights();
    }
    if (cube.still_phase) {
        cube.breath_cue_scheduled = false;
    } else {
        start_breath_cues();
    }
    // A stopwatch has no goal: the timer just counts until a double tap.
    pomodoro_set_time(&cube.timer, stopwatch ? STOPWATCH_MAX_SECONDS : goal);
    // The reminder ends the breathing part (on_reminder). The timer also uses
    // it to wake from light sleep in time.
    if (!stopwatch && breathe > 0 && breathe < goal) {
        pomodoro_set_reminder(&cube.timer, breathe, false);
    } else {
        pomodoro_disable_reminder(&cube.timer);
    }
    pomodoro_start(&cube.timer);
    if (stopwatch) {
        ESP_LOGI(TAG, "Session: %s, stopwatch, %s, colour change %s%lu s", cube.settings.task,
                 cube.still_phase ? "still light" : current_breath_shape()->name,
                 cube.next_color_ms ? "every " : "off ", (unsigned long)cube.settings.color_every);
    } else {
        ESP_LOGI(TAG, "Session: %s, breathe %lu s (%s), goal %lu s, then %s",
                 cube.settings.task, (unsigned long)(breathe >= goal ? goal : breathe),
                 current_breath_shape()->name, (unsigned long)goal,
                 cube.settings.continue_after ? "continue" : "stop");
    }
    comm_state_changed();
}

static void reset_session(void)
{
    if (cube.mode == MODE_START) {
        // Ended by hand (or the app). With "continue" this includes the
        // stopwatch time past the goal.
        log_finished_session((uint32_t)(pomodoro_elapsed_ms(&cube.timer) / 1000));
    }
    pomodoro_reset(&cube.timer);
    pomodoro_disable_reminder(&cube.timer);
    pomodoro_set_time(&cube.timer, cube.settings.stopWatchPresetTime);
    cube.mode = MODE_RESET;
    cube.still_phase = false;
    cube.overtime = false;
    cube.led_off_pending = false;
    cube.breath_cue_scheduled = false;
    cube.restore_lights_at_ms = 0;
    const int64_t t = ticks_ms();
    if (LIGHTS_ENABLED) {
        led_feedback((const uint8_t[4]){255, 0, 0, 0});
    }
    if (SOUNDS_ENABLED) {
        alarm_chirp_down(&cube.alarm);
    }
    if (LIGHTS_ENABLED) {
        wait_for_feedback(t);
        ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_shutdown(&cube.lp));
    }
    comm_state_changed();
}

// Toggle between starting a session and resetting it.
static void handle_double_tap(void)
{
    if (cube.mode == MODE_START) {
        ESP_LOGI(TAG, "Double tap detected; resetting session");
        reset_session();
    } else {
        ESP_LOGI(TAG, "Double tap detected; starting session");
        start_session();
    }
    open_ble_window_on_battery("double tap");
}

// ---------- During a session: the 2-minute mark and colour changes ----------

// Once a session reaches SESSION_LOG_MIN_SECONDS it counts (it is logged when
// it ends), so the cube gives one soft blink in the session colour. A timer
// whose goal is that short skips it: the goal sound says it instead. A
// colour-cycling stopwatch moves to the next palette colour every
// color_every seconds. Checked every loop pass (at most IDLE_SLEEP_MS late).
static void process_session_marks(void)
{
    const int64_t now = ticks_ms();
    if (cube.restore_lights_at_ms != 0 && now >= cube.restore_lights_at_ms) {
        cube.restore_lights_at_ms = 0;
        if (!cube.tap_waiting_for_second) {
            restore_session_lights();  // A first tap's blink restores the light itself.
        }
    }
    if (cube.mode != MODE_START || cube.tap_waiting_for_second || cube.restore_lights_at_ms != 0) {
        return;  // Never cover a tap's blink.
    }
    const int64_t elapsed = pomodoro_elapsed_ms(&cube.timer);

    if (!cube.two_min_marked && elapsed >= (int64_t)SESSION_LOG_MIN_SECONDS * 1000) {
        cube.two_min_marked = true;
        const bool goal_says_it = !cube.settings.stopwatch &&
                                  cube.settings.stopWatchPresetTime <= SESSION_LOG_MIN_SECONDS;
        if (!goal_says_it && TWO_MINUTE_BLINK_ENABLED && LIGHTS_ENABLED && session_lights_on()) {
            ESP_LOGI(TAG, "Session reached %d s: it counts now (blink)", SESSION_LOG_MIN_SECONDS);
            event_log_add("2 min mark", 0);
            uint8_t c[4];
            session_rgbw(c, TWO_MINUTE_BLINK_PERCENT);
            led_feedback(c);
            cube.restore_lights_at_ms = now + TAP_FEEDBACK_MS;
            return;
        }
    }

    if (cube.next_color_ms != 0 && elapsed >= cube.next_color_ms) {
        cube.next_color_ms += (int64_t)cube.settings.color_every * 1000;
        cube.palette_index = (int8_t)((cube.palette_index + 1) % CYCLE_PALETTE_COUNT);
        memcpy(cube.session_color, CYCLE_PALETTE[cube.palette_index], sizeof(cube.session_color));
        ESP_LOGI(TAG, "Stopwatch: colour %d", cube.palette_index);
        event_log_add("colour change", cube.palette_index);
        if (LIGHTS_ENABLED) {
            show_session_lights();  // A still light fades to the new colour; breathing restarts in it.
        }
        comm_state_changed();
    }
}

// ---------- Timer callbacks ----------

// The goal time was reached.
static void on_session_complete(void)
{
    const bool keep_going = cube.settings.continue_after;
    ESP_LOGI(TAG, "Goal time reached; %s", keep_going ? "continuing at reduced brightness" : "stopping");
    if (!keep_going) {
        cube.breath_cue_scheduled = false;
    }
    if (SOUNDS_ENABLED) {
        play_session_end_sound();
    }
    if (keep_going) {
        // Stopwatch: a steady dim glow (even if it was still breathing), so
        // the goal is visibly done, and the time keeps counting until a
        // double tap resets the session.
        cube.overtime = true;
        cube.still_phase = true;
        cube.breath_cue_scheduled = false;
        pomodoro_disable_reminder(&cube.timer);  // No breathing-to-still switch left to do.
        if (LIGHTS_ENABLED) {
            show_session_lights();
        }
        pomodoro_keep_counting(&cube.timer);
    } else {
        // Finished: the light fades out and the cube is ready for the next
        // session (one double tap starts it). The timer keeps "done" and the
        // goal time, so Status shows a finished session until the next start.
        if (LIGHTS_ENABLED) {
            stop_session_lights();
            // Power the LED chip down once the fade-out is over (on_reminder).
            cube.led_off_pending = true;
            pomodoro_set_reminder(&cube.timer, cube.led_manual ? 3 : 1, false);
        }
        pomodoro_pause(&cube.timer);
        cube.mode = MODE_RESET;
        cube.still_phase = false;
        cube.overtime = false;
        ESP_LOGI(TAG, "Session finished; ready for the next one");
        // The goal this session ran with (a settings change mid-session only
        // applies to the next one).
        log_finished_session((uint32_t)((pomodoro_elapsed_ms(&cube.timer) + 500) / 1000));
    }
    comm_state_changed();
    open_ble_window_on_battery("session complete");
}

// The one-shot reminder: either a finished session's fade-out is over (power
// the LED chip down), or the breathing time is over (switch to still light).
static void on_reminder(void)
{
    if (cube.led_off_pending) {
        cube.led_off_pending = false;
        if (LIGHTS_ENABLED && cube.mode == MODE_RESET) {
            ESP_ERROR_CHECK_WITHOUT_ABORT(lp5814_shutdown(&cube.lp));
            cube.led_manual = false;
        }
        return;
    }
    if (cube.mode != MODE_START || cube.still_phase) {
        return;
    }
    ESP_LOGI(TAG, "Breathing time over; still light");
    cube.still_phase = true;
    cube.breath_cue_scheduled = false;
    if (LIGHTS_ENABLED) {
        start_still_light();  // Starts fading in; the clacks play meanwhile.
    }
    if (SOUNDS_ENABLED && BREATH_END_SOUND_ENABLED) {
        alarm_wooden_clack(&cube.alarm, 1000, 12000);
        sleep_ms(180);
        alarm_wooden_clack(&cube.alarm, 700, 12000);
    }
    comm_state_changed();
}

// ============================================================
// Taps
// ============================================================

// Catch IMU taps and USB plug changes by reading pin levels.
//
// INT1 is only an ~11 ms pulse per tap (the IMU does not latch it), so a
// loop pass that comes later than that misses the pin. The tap's axis bit in
// TAP_SRC does stay set until read, so it is checked too (one short I2C read
// per pass). The USB sense pin is also checked after every wake.
//
// Only a rising edge of INT1 counts, and TAP_SRC alone is only trusted once
// INT1 has been low for INT1_SETTLE_MS: the C loop is fast enough to see the
// same ~11 ms pulse on two passes, which must not count as two taps.
static void poll_wake_pins(void)
{
    const int64_t now = ticks_ms();
    const bool int1_high = gpio_get_level(PIN_IMU_INT1) == 1;
    const bool int1_rose = int1_high && !cube.int1_was_high;
    cube.int1_was_high = int1_high;
    if (int1_high) {
        cube.int1_high_ms = now;
    }

    if (cube.lsm6dsl_ok && !cube.lsm6dsl_irq_pending) {
        if (int1_rose) {
            event_log_add("int1 rise", 0);
            cube.lsm6dsl_irq_pending = true;
        } else if (!int1_high && now - cube.int1_high_ms > INT1_SETTLE_MS) {
            uint8_t src = 0;
            if (lsm6dsl_read_tap_source(&cube.lsm6dsl, &src) == ESP_OK &&
                (src & (LSM6DSL_TAP_SRC_SINGLE_TAP | LSM6DSL_TAP_SRC_AXES))) {
                event_log_add("tapsrc fallback", src);
                cube.polled_tap_source = src;   // The read cleared it; keep it.
                cube.have_polled_tap_source = true;
                cube.lsm6dsl_irq_pending = true;
            }
        }
    }
    if ((gpio_get_level(PIN_USB_SENSE) == 0) != cube.usb_power_present) {
        cube.usb_irq_pending = true;
    }
}

// ---------- Tap lock: orientation checks ----------

static float gravity_length(const gravity_t *g)
{
    return sqrtf(g->x * g->x + g->y * g->y + g->z * g->z);
}

static float clamp_unit(float value)
{
    return value > 1.0f ? 1.0f : (value < -1.0f ? -1.0f : value);
}

// Angle in degrees between "up" (the IMU Z axis) and the top face of the cube.
static float tilt_from_upright_deg(const gravity_t *g)
{
    const float cos_tilt = IMU_UP_AXIS_SIGN * g->z / gravity_length(g);
    return acosf(clamp_unit(cos_tilt)) * 180.0f / (float)M_PI;
}

// Angle in degrees between two gravity readings (how far the cube tilted).
static float tilt_change_deg(const gravity_t *a, const gravity_t *b)
{
    const float dot = a->x * b->x + a->y * b->y + a->z * b->z;
    const float cos_angle = dot / (gravity_length(a) * gravity_length(b));
    return acosf(clamp_unit(cos_angle)) * 180.0f / (float)M_PI;
}

// Wait for the cube to be at rest and return the gravity direction (the
// average of the stable readings). Takes ~20 ms on a still cube. False if it
// never settles within ~135 ms (the cube is moving) or the I2C read fails.
static bool read_gravity_at_rest(gravity_t *g)
{
    gravity_t previous = {0};
    gravity_t sum = {0};
    int stable = 0;

    sleep_ms(REST_FIRST_DELAY_MS);
    for (int i = 0; i < REST_READ_TRIES; i++) {
        int16_t x, y, z;
        if (lsm6dsl_read_accel_raw(&cube.lsm6dsl, &x, &y, &z) != ESP_OK) {
            return false;
        }
        const gravity_t now = {x * ACCEL_G_PER_LSB, y * ACCEL_G_PER_LSB, z * ACCEL_G_PER_LSB};
        const float length = gravity_length(&now);
        const bool near_1g = length >= REST_MIN_G && length <= REST_MAX_G;

        if (!near_1g) {
            stable = 0;   // Still shaking: start counting again.
        } else if (stable > 0 && tilt_change_deg(&previous, &now) > REST_MAX_WOBBLE_DEG) {
            stable = 1;   // Near 1 g but pointing elsewhere: this one starts a new run.
            sum = now;
        } else {
            if (stable == 0) {
                sum = (gravity_t){0};
            }
            stable++;
            sum.x += now.x;
            sum.y += now.y;
            sum.z += now.z;
        }
        previous = now;

        if (stable >= REST_STABLE_READS) {
            g->x = sum.x / stable;
            g->y = sum.y / stable;
            g->z = sum.z / stable;
            return true;
        }
        sleep_ms(REST_READ_INTERVAL_MS);
    }
    return false;
}

// Tap lock rule 1: a tap only counts while the cube sits upright and still.
// Fills *g with the orientation for rule 2 (no tilt between the taps).
static bool tap_allowed_by_orientation(gravity_t *g)
{
    if (!read_gravity_at_rest(g)) {
        ESP_LOGI(TAG, "Tap ignored: cube is moving");
        event_log_add("tap lock: moving", 0);
        return false;
    }
    const float tilt = tilt_from_upright_deg(g);
    if (tilt > TAP_UPRIGHT_MAX_TILT_DEG) {
        ESP_LOGI(TAG, "Tap ignored: not upright (tilted %.0f deg)", tilt);
        event_log_add("tap lock: tilt deg", (int32_t)tilt);
        return false;
    }
    return true;
}

// ---------- Top or side: the shape of the tap's shake ----------

// Which face was tapped, from the IMU's last TAP_SHAKE_SAMPLES readings: a
// tap on the top shakes the cube mostly up and down (Z), a tap on a side
// mostly sideways (X, Y), compared by energy (see SIDE_TAP_RATIO). TAP_SRC's axis bits can't tell: they name the
// axis that crossed the threshold first, which for top taps was mostly X.
// Unreadable readings count as a top tap (no mode switch).
// Read the IMU's FIFO (its latest readings). False if fewer than 8 came back.
static bool read_shake(shake_t *out)
{
    static int16_t xyz[TAP_SHAKE_SAMPLES][3];
    size_t count = 0;
    const esp_err_t err = lsm6dsl_fifo_read(&cube.lsm6dsl, xyz, TAP_SHAKE_SAMPLES, &count);
    out->count = count;
    if (err != ESP_OK || count < 8) {
        ESP_LOGW(TAG, "Shake unreadable (%s, %u readings)", esp_err_to_name(err), (unsigned)count);
        return false;
    }

    int16_t lo[3] = {INT16_MAX, INT16_MAX, INT16_MAX};
    int16_t hi[3] = {INT16_MIN, INT16_MIN, INT16_MIN};
    int32_t z_sum = 0;
    for (size_t i = 0; i < count; i++) {
        for (int a = 0; a < 3; a++) {
            lo[a] = xyz[i][a] < lo[a] ? xyz[i][a] : lo[a];
            hi[a] = xyz[i][a] > hi[a] ? xyz[i][a] : hi[a];
        }
        z_sum += xyz[i][2];
    }
    float mean[3] = {0};
    for (size_t i = 0; i < count; i++) {
        for (int a = 0; a < 3; a++) {
            mean[a] += xyz[i][a];
        }
    }
    for (int a = 0; a < 3; a++) {
        mean[a] /= count;
        out->p2p[a] = (hi[a] - lo[a]) * ACCEL_G_PER_LSB;
        out->energy[a] = 0;
        for (size_t i = 0; i < count; i++) {
            const float d = (xyz[i][a] - mean[a]) * ACCEL_G_PER_LSB;
            out->energy[a] += d * d;
        }
    }
    out->mean_z = z_sum * ACCEL_G_PER_LSB / count;
    if (TAP_SHAKE_DUMP) {
        printf("SHAKE %u:", (unsigned)count);
        for (size_t i = 0; i < count; i++) {
            printf(" %d,%d,%d", (int)(xyz[i][0] * ACCEL_G_PER_LSB * 1000),
                   (int)(xyz[i][1] * ACCEL_G_PER_LSB * 1000), (int)(xyz[i][2] * ACCEL_G_PER_LSB * 1000));
        }
        printf("\n");
    }
    return true;
}

static bool tap_was_on_side(void)
{
    sleep_ms(TAP_SHAKE_SETTLE_MS);   // Let the shake end, so all of it is in the FIFO.
    shake_t shake;
    if (!read_shake(&shake)) {
        event_log_add("shake unreadable", (int32_t)shake.count);
        return false;   // Counted as a top tap.
    }
    const float ex = shake.energy[0], ey = shake.energy[1], ez = shake.energy[2];
    const float sideways = ex > ey ? ex : ey;
    const bool side = sideways > SIDE_TAP_RATIO * ez;
    ESP_LOGI(TAG, "Tap shake: energy x %.2f y %.2f z %.2f (side/top %.2f), peak to peak x %.2f y %.2f z %.2f g, "
             "%u readings, mean z %.2f g -> %s",
             ex, ey, ez, ez > 0 ? sideways / ez : 99.0f, shake.p2p[0], shake.p2p[1], shake.p2p[2],
             (unsigned)shake.count, shake.mean_z, side ? "SIDE" : "TOP");
    event_log_add(side ? "shake side, x100" : "shake top, x100", (int32_t)(ez > 0 ? 100 * sideways / ez : 9999));
    return side;
}

// Recognize a software double tap from two IMU single-tap events.
static void process_tap_events(void)
{
    const int64_t now = ticks_ms();

    if (cube.lsm6dsl_irq_pending) {
        cube.lsm6dsl_irq_pending = false;  // Reset so the next tap can be caught.

        uint8_t tap_source = 0;
        if (cube.have_polled_tap_source) {
            // poll_wake_pins() already read (and so cleared) TAP_SRC.
            tap_source = cube.polled_tap_source;
            cube.have_polled_tap_source = false;
        } else {
            const esp_err_t err = lsm6dsl_read_tap_source(&cube.lsm6dsl, &tap_source);
            if (err != ESP_OK) {
                event_log_add("tapsrc i2c error", err);
            }
            ESP_ERROR_CHECK_WITHOUT_ABORT(err);
        }
        ESP_LOGI(TAG, "TAP_SRC = 0x%02X", tap_source);

        // SINGLE_TAP is only set during the ~11 ms INT1 pulse. A tap read
        // after the pulse shows just its axis bit, which still counts.
        if (tap_source & (LSM6DSL_TAP_SRC_SINGLE_TAP | LSM6DSL_TAP_SRC_AXES)) {
            cube.test_num++;
            ESP_LOGI(TAG, "Single tap event: %d", cube.test_num);
            event_log_add("tap (TAP_SRC)", tap_source);
            // Before the tap lock's gravity reads, while the shake is still
            // in the FIFO.
            const bool side = tap_was_on_side();

            gravity_t gravity = {0};
            if (TAP_LOCK_ENABLED && !tap_allowed_by_orientation(&gravity)) {
                // Locked: the tap does nothing, and it also cancels a
                // waiting first tap. In START mode that first tap's blink
                // replaced the session light, so put it back.
                if (cube.tap_waiting_for_second) {
                    cube.tap_waiting_for_second = false;
                    restore_session_lights();
                }
                return;
            }

            // Side taps only switch modes, between sessions: right after a
            // top tap, or while already switching, a side tap moves to the
            // next stored mode. Any other side tap does nothing, so it can't
            // be half of a double tap (start/reset) or pair with another
            // side tap.
            if (side) {
                const bool switching = cube.mode_switch_until_ms != 0 && now < cube.mode_switch_until_ms;
                const bool after_top_tap = cube.tap_waiting_for_second &&
                                           now - cube.first_tap_ms <= DOUBLE_TAP_WINDOW_MS;
                if (cube.mode != MODE_START && (switching || after_top_tap)) {
                    cube.tap_waiting_for_second = false;
                    switch_to_next_mode(now);
                } else {
                    ESP_LOGI(TAG, "Side tap ignored: it only switches modes right after a top tap");
                    event_log_add("side tap ignored", cube.mode);
                }
                return;
            }
            // A top tap ends switching, and also counts as the first tap of
            // a double tap (so: pick a mode, then double tap to start it).
            finish_mode_switch();

            if (cube.tap_waiting_for_second) {
                if (now - cube.first_tap_ms <= DOUBLE_TAP_WINDOW_MS) {
                    // Tap lock rule 2: the cube must not tilt between the taps.
                    const float moved = TAP_LOCK_ENABLED
                                            ? tilt_change_deg(&cube.first_tap_gravity, &gravity)
                                            : 0.0f;
                    if (moved <= TAP_MAX_TILT_CHANGE_DEG) {
                        cube.tap_waiting_for_second = false;
                        event_log_add("double tap, gap ms", (int32_t)(now - cube.first_tap_ms));
                        handle_double_tap();
                        return;
                    }
                    ESP_LOGI(TAG, "Cube tilted %.0f deg between taps; starting over", moved);
                    event_log_add("tap lock: moved deg", (int32_t)moved);
                    // Fall through: this tap becomes a new first tap.
                }
            }

            // A single tap has no effect; only a second tap in the window
            // can change the state.
            cube.tap_waiting_for_second = true;
            cube.first_tap_ms = now;
            cube.first_tap_gravity = gravity;
            // No sound here: the speaker's vibration stops the IMU from
            // detecting the second tap. Sounds play only once the double tap
            // is confirmed (start_session / reset_session).
            // First-tap blink: red (a second tap resets) during a session,
            // otherwise the active mode's colour.
            tap_blink(cube.mode == MODE_START ? (const uint8_t[4]){255, 0, 0, 0} : cube.settings.RGBW);
        } else {
            ESP_LOGI(TAG, "Interrupt was not identified as a single tap");
            event_log_add("not a tap", tap_source);
        }
    }

    // Expired first taps are discarded. In START mode the blink replaced the
    // session light, so put it back.
    if (cube.tap_waiting_for_second && now - cube.first_tap_ms >= DOUBLE_TAP_WINDOW_MS) {
        cube.tap_waiting_for_second = false;
        event_log_add("tap window expired", (int32_t)(now - cube.first_tap_ms));
        restore_session_lights();
    }
    // No side tap for a while: the mode shown last stays selected.
    if (cube.mode_switch_until_ms != 0 && now >= cube.mode_switch_until_ms) {
        finish_mode_switch();
        comm_state_changed();
    }
}

// ============================================================
// Settings upload (BLE "settings" / "focus" payloads)
// ============================================================

static int hex_digit(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// Turn a task_color into {R, G, B, W} for the LEDs. Accepts #RRGGBB or
// #RRGGBBXX. What XX means is set by SERVER_COLOR_FORMAT: RGBA treats it as
// opacity (white LED off), RGBW uses it as the white LED level.
static bool parse_server_color(const char *color, uint8_t rgbw[4])
{
    const size_t len = strlen(color);
    if (color[0] != '#' || (len != 7 && len != 9)) {
        ESP_LOGW(TAG, "- Ignored task_color: must be #RRGGBB or #RRGGBBXX, got '%s'", color);
        return false;
    }
    uint8_t values[4] = {0, 0, 0, 0};
    const int channels = (len == 9) ? 4 : 3;
    for (int i = 0; i < channels; i++) {
        const int high = hex_digit(color[1 + 2 * i]);
        const int low = hex_digit(color[2 + 2 * i]);
        if (high < 0 || low < 0) {
            ESP_LOGW(TAG, "- Ignored task_color: invalid hex in '%s'", color);
            return false;
        }
        values[i] = (uint8_t)(high * 16 + low);
    }
    if (SERVER_COLOR_FORMAT != COLOR_FORMAT_RGBW) {
        values[3] = 0;
    }
    memcpy(rgbw, values, 4);
    return true;
}

// Python str.strip(), in place.
static char *strip_text(char *text)
{
    while (isspace((unsigned char)*text)) {
        text++;
    }
    char *end = text + strlen(text);
    while (end > text && isspace((unsigned char)end[-1])) {
        end--;
    }
    *end = '\0';
    return text;
}

// Apply each valid setting from a settings payload to `s` (not saved).
// Returns false if nothing valid was found.
static bool apply_payload(device_settings_t *s, const settings_payload_t *payload)
{
    char applied[96] = "";

    // --- task_name ---
    char name[COMMAND_TEXT_MAX_LEN];
    snprintf(name, sizeof(name), "%s", payload->task_name);
    const char *task_name = strip_text(name);
    if (payload->task_name_state == FIELD_VALID && task_name[0] != '\0') {
        device_settings_copy_text(s->task, sizeof(s->task), task_name);
        strlcat(applied, "task", sizeof(applied));
    } else if (payload->task_name_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored task_name (must be a non-empty string)");
    }

    // --- task_color ---
    if (payload->task_color_state == FIELD_VALID) {
        if (parse_server_color(payload->task_color, s->RGBW)) {
            strlcat(applied, applied[0] ? ", RGBW" : "RGBW", sizeof(applied));
        }
    } else if (payload->task_color_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored task_color (must be a string)");
    }

    // --- task_time (seconds) ---
    if (payload->task_time_state == FIELD_VALID && payload->task_time > 0 &&
        payload->task_time <= UINT32_MAX) {
        s->stopWatchPresetTime = (uint32_t)payload->task_time;  // Used on the next start.
        strlcat(applied, applied[0] ? ", stopWatchPresetTime" : "stopWatchPresetTime",
                sizeof(applied));
    } else if (payload->task_time_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored task_time (must be a positive whole number)");
    }

    // --- breathe_time (seconds; 0 = still light from the start) ---
    if (payload->breathe_time_state == FIELD_VALID && payload->breathe_time >= 0 &&
        payload->breathe_time < BREATHE_WHOLE_SESSION) {
        s->breathe_time = (uint32_t)payload->breathe_time;
        strlcat(applied, applied[0] ? ", breathe_time" : "breathe_time", sizeof(applied));
    } else if (payload->breathe_time_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored breathe_time (must be a whole number >= 0)");
    }

    // --- pattern ("box", "478", "coherent", ...) ---
    if (payload->pattern_state == FIELD_VALID) {
        bool known = false;
        for (uint8_t id = 0; id < BREATH_PATTERN_COUNT; id++) {
            if (strcasecmp(payload->pattern, BREATH_SHAPES[id].name) == 0) {
                s->breath_pattern = id;
                known = true;
                break;
            }
        }
        if (known) {
            strlcat(applied, applied[0] ? ", pattern" : "pattern", sizeof(applied));
        } else {
            ESP_LOGW(TAG, "- Ignored unknown pattern '%s'", payload->pattern);
        }
    } else if (payload->pattern_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored pattern (must be a string)");
    }

    // --- continue (keep glowing after the goal) ---
    if (payload->continue_state == FIELD_VALID) {
        s->continue_after = payload->continue_after;
        strlcat(applied, applied[0] ? ", continue" : "continue", sizeof(applied));
    } else if (payload->continue_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored continue (must be true or false)");
    }

    // --- stopwatch (count up, no goal) ---
    if (payload->stopwatch_state == FIELD_VALID) {
        s->stopwatch = payload->stopwatch;
        strlcat(applied, applied[0] ? ", stopwatch" : "stopwatch", sizeof(applied));
    } else if (payload->stopwatch_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored stopwatch (must be true or false)");
    }

    // --- color_every (seconds between stopwatch colour changes; 0 = off) ---
    if (payload->color_every_state == FIELD_VALID && payload->color_every >= 0 &&
        payload->color_every <= UINT32_MAX) {
        s->color_every = (uint32_t)payload->color_every;
        strlcat(applied, applied[0] ? ", color_every" : "color_every", sizeof(applied));
    } else if (payload->color_every_state != FIELD_ABSENT) {
        ESP_LOGW(TAG, "- Ignored color_every (must be a whole number >= 0)");
    }

    if (applied[0] == '\0') {
        ESP_LOGW(TAG, "No valid settings in payload; nothing changed");
        return false;
    }
    const uint8_t *c = s->RGBW;
    ESP_LOGI(TAG, "Applied: %s", applied);
    ESP_LOGI(TAG, "  task = %s, RGBW [%u, %u, %u, %u], goal %lu s", s->task, c[0], c[1], c[2], c[3],
             (unsigned long)s->stopWatchPresetTime);
    if (s->breathe_time == BREATHE_WHOLE_SESSION) {
        ESP_LOGI(TAG, "  breathe whole session, pattern %s, continue %s",
                 BREATH_SHAPES[s->breath_pattern].name, s->continue_after ? "yes" : "no");
    } else {
        ESP_LOGI(TAG, "  breathe %lu s, pattern %s, continue %s", (unsigned long)s->breathe_time,
                 BREATH_SHAPES[s->breath_pattern].name, s->continue_after ? "yes" : "no");
    }
    return true;
}

// Apply a settings payload to the cube and save it so it survives a reboot.
static bool upload_config_settings(const settings_payload_t *payload)
{
    ESP_LOGI(TAG, "Applying settings");
    if (!apply_payload(&cube.settings, payload)) {
        return false;
    }
    if (device_settings_save(&cube.settings) != ESP_OK) {
        ESP_LOGW(TAG, "Settings applied but could not be saved");
    }
    return true;
}

// cube.settings changed (new colour or pattern): during a session, show it
// right away. The times (goal, breathing time) apply from the next session.
static void show_changed_settings(const uint8_t old_rgbw[4], uint8_t old_pattern)
{
    const bool looks_different = memcmp(old_rgbw, cube.settings.RGBW, 4) != 0 ||
                                 (old_pattern != cube.settings.breath_pattern && !cube.still_phase);
    if (looks_different) {
        restore_session_lights();
    }
}

// The active slot's contents were edited: keep the slot in step with cube.settings.
static void save_active_slot_from_settings(void)
{
    settings_to_slot(&cube.settings, &cube.modes.slots[cube.modes.active]);
    cube.modes.version++;
    mode_slots_save(&cube.modes);
}

// {"cmd":"mode","slot":n, ...}: store (or with "clear" empty) a mode slot.
static void apply_mode_command(const cube_command_t *cmd, char *result, size_t result_size)
{
    if (cmd->slot < 0 || cmd->slot >= MODE_SLOTS) {
        snprintf(result, result_size, "slot must be 0..%d", MODE_SLOTS - 1);
        return;
    }
    const uint8_t index = (uint8_t)cmd->slot;
    mode_slot_t *slot = &cube.modes.slots[index];
    const bool active = index == cube.modes.active;

    if (cmd->clear) {
        if (!slot->used) {
            snprintf(result, result_size, "ok");
            return;
        }
        if (active) {
            // The active mode can only go once another one takes over, and
            // not in the middle of its session.
            const uint8_t next = next_used_slot(index);
            if (next == index) {
                snprintf(result, result_size, "last mode");
                return;
            }
            if (cube.mode == MODE_START) {
                snprintf(result, result_size, "busy");
                return;
            }
            cube.modes.active = next;
            apply_active_slot();
        }
        memset(slot, 0, sizeof(*slot));
        cube.modes.version++;
        mode_slots_save(&cube.modes);
        ESP_LOGI(TAG, "Mode slot %u cleared", index + 1);
        snprintf(result, result_size, "ok");
        return;
    }

    // Start from what the slot holds (or defaults for an empty one), then
    // apply the payload on top.
    device_settings_t s = cube.settings;   // Legacy fields carry over.
    if (slot->used) {
        slot_to_settings(slot, &s);
    } else {
        s.task[0] = '\0';
        s.stopWatchPresetTime = 0;
        memset(s.RGBW, 0, sizeof(s.RGBW));
        s.breathe_time = BREATHE_WHOLE_SESSION;
        s.breath_pattern = BREATH_BOX;
        s.continue_after = false;
        s.stopwatch = false;
        s.color_every = 0;
    }
    ESP_LOGI(TAG, "Mode slot %u:", index + 1);
    if (!apply_payload(&s, &cmd->payload)) {
        snprintf(result, result_size, "no valid settings");
        return;
    }
    const uint8_t *c = s.RGBW;
    if (s.task[0] == '\0' || s.stopWatchPresetTime == 0 || (c[0] | c[1] | c[2] | c[3]) == 0) {
        snprintf(result, result_size, "needs task_name, task_color, task_time");
        return;
    }
    settings_to_slot(&s, slot);
    cube.modes.version++;
    mode_slots_save(&cube.modes);

    if (active) {
        uint8_t old_rgbw[4];
        memcpy(old_rgbw, cube.settings.RGBW, sizeof(old_rgbw));
        const uint8_t old_pattern = cube.settings.breath_pattern;
        apply_active_slot();
        show_changed_settings(old_rgbw, old_pattern);
    }
    snprintf(result, result_size, "ok");
}

// ============================================================
// Remote commands (BLE)
// ============================================================
// The BLE link only parses bytes and calls submit_command(). Everything that
// touches LEDs, the timer, I2C or flash happens here, on the main loop, and
// only while no tap is being handled.

// Queue a parsed command. Called from the NimBLE task; never blocks.
static bool submit_command(const cube_command_t *cmd)
{
    return xQueueSend(cube.remote_commands, cmd, 0) == pdTRUE;
}

// True when no tap or USB change is waiting to be handled.
static bool physical_input_idle(void)
{
    return !(cube.lsm6dsl_irq_pending || cube.tap_waiting_for_second || cube.usb_irq_pending);
}

static bool remote_commands_ready(void)
{
    return uxQueueMessagesWaiting(cube.remote_commands) > 0 && physical_input_idle();
}

// Execute one command with the same functions the taps use.
static void apply_command(const cube_command_t *cmd, char *result, size_t result_size)
{
    switch (cmd->op) {
    case CMD_START:
        if (cube.mode == MODE_START) {
            snprintf(result, result_size, "already started");
            return;
        }
        start_session();
        snprintf(result, result_size, "ok");
        return;

    case CMD_RESET:
    case CMD_STOP:
        if (cube.mode != MODE_START) {
            snprintf(result, result_size, "already stopped");
            return;
        }
        reset_session();
        snprintf(result, result_size, "ok");
        return;

    case CMD_FOCUS:
        // Desktop/phone app "Switch to Focus": save the preset (and task
        // name), then (re)start the session so the alarm rings after
        // task_time while the breathing animation plays.
        if (!upload_config_settings(&cmd->payload)) {
            snprintf(result, result_size, "no valid settings");
            return;
        }
        if (cube.mode == MODE_START) {
            // Restart from zero with the new preset; the old session ends here.
            log_finished_session((uint32_t)(pomodoro_elapsed_ms(&cube.timer) / 1000));
            pomodoro_reset(&cube.timer);
        }
        start_session();
        snprintf(result, result_size, "ok %lus", (unsigned long)cube.settings.stopWatchPresetTime);
        return;

    case CMD_TOGGLE:
        handle_double_tap();
        snprintf(result, result_size, "ok");
        return;

    case CMD_SETTINGS: {
        uint8_t old_rgbw[4];
        memcpy(old_rgbw, cube.settings.RGBW, sizeof(old_rgbw));
        const uint8_t old_pattern = cube.settings.breath_pattern;
        if (!upload_config_settings(&cmd->payload)) {
            snprintf(result, result_size, "no valid settings");
            return;
        }
        save_active_slot_from_settings();   // A settings payload edits the active mode.
        show_changed_settings(old_rgbw, old_pattern);
        comm_state_changed();
        snprintf(result, result_size, "ok");
        return;
    }

    case CMD_MODE:
        apply_mode_command(cmd, result, result_size);
        return;

    case CMD_SELECT: {
        if (cmd->slot < 0 || cmd->slot >= MODE_SLOTS || !cube.modes.slots[cmd->slot].used) {
            snprintf(result, result_size, "no such mode");
            return;
        }
        if (cube.mode == MODE_START) {
            snprintf(result, result_size, "busy");   // Not in the middle of a session.
            return;
        }
        cube.mode_switch_until_ms = 0;
        cube.modes.active = (uint8_t)cmd->slot;
        apply_active_slot();
        mode_slots_save(&cube.modes);
        tap_blink(cube.settings.RGBW);   // Same feedback as a side tap.
        ESP_LOGI(TAG, "Mode %u selected by the app: %s", cube.modes.active + 1, cube.settings.task);
        snprintf(result, result_size, "ok");
        return;
    }

    case CMD_CLOCK: {
        // The app sends the time on every connect: the ESP32 has no
        // battery-backed clock, so it is lost on a reset or a flat battery.
        if (cmd->number < 1600000000LL || cmd->number > UINT32_MAX) {
            snprintf(result, result_size, "bad epoch");
            return;
        }
        const uint32_t epoch = (uint32_t)cmd->number;
        const struct timeval tv = {.tv_sec = (time_t)epoch, .tv_usec = 0};
        settimeofday(&tv, NULL);
        const bool was_valid = cube.clock_valid;
        cube.clock_valid = true;
        const uint32_t up = uptime_s();
        if (cube.mode == MODE_START && cube.session_start_epoch == 0) {
            cube.session_start_epoch = epoch - (up - cube.session_start_uptime_s);
        }
        session_log_fix_times(epoch, up);
        publish_sessions();
        if (!was_valid) {
            ESP_LOGI(TAG, "Clock set by the app: %lu", (unsigned long)epoch);
        }
        snprintf(result, result_size, "ok");
        return;
    }

    case CMD_ACK: {
        if (cmd->number < 0 || cmd->number > UINT32_MAX) {
            snprintf(result, result_size, "bad upto");
            return;
        }
        const size_t deleted = session_log_ack((uint32_t)cmd->number);
        publish_sessions();
        snprintf(result, result_size, "ok %u", (unsigned)deleted);
        return;
    }

    default:
        // status / perf / disconnect are answered by ble_manager itself.
        snprintf(result, result_size, "unknown op");
        return;
    }
}

// Run at most one remote command per pass, after physical input.
static void process_remote_commands(void)
{
    if (!remote_commands_ready()) {
        return;
    }
    cube_command_t cmd;
    if (xQueueReceive(cube.remote_commands, &cmd, 0) != pdTRUE) {
        return;
    }
    char result[64];
    apply_command(&cmd, result, sizeof(result));
    if (cmd.has_id) {
        // The app matches the answer to its command by this number.
        snprintf(cube.last_command_result, sizeof(cube.last_command_result), "%s: %s #%lld",
                 cube_op_name(cmd.op), result, (long long)cmd.id);
    } else {
        snprintf(cube.last_command_result, sizeof(cube.last_command_result), "%s: %s",
                 cube_op_name(cmd.op), result);
    }
    ESP_LOGI(TAG, "Command %s", cube.last_command_result);
    comm_state_changed();
}

// ============================================================
// Status (BLE Status characteristic)
// ============================================================

// Cube state as compact JSON, e.g.
// {"mode":"START","task":"Read","rgbw":[0,255,0,0],"preset":1500,"elapsed":42,
//  "done":false,"usb":true,"id":"cube-a1b2c3d4e5f6","breathe":120,"pattern":"box",
//  "continue":true,"phase":"breathe","slot":0,"mv":4,"pending":2,"clock":true,
//  "last":"start: ok"}
// (The first fields come first so a notification cut at the MTU keeps them.)
static void publish_status(bool notify)
{
    cJSON *status = cJSON_CreateObject();
    if (status == NULL) {
        return;
    }
    const uint8_t *c = cube.settings.RGBW;
    const int rgbw[4] = {c[0], c[1], c[2], c[3]};
    const uint32_t goal = cube.settings.stopWatchPresetTime;
    const uint32_t breathe = cube.settings.breathe_time >= goal ? goal : cube.settings.breathe_time;

    cJSON_AddStringToObject(status, "mode", cube.mode == MODE_START ? "START" : "RESET");
    cJSON_AddStringToObject(status, "task", cube.settings.task);
    cJSON_AddItemToObject(status, "rgbw", cJSON_CreateIntArray(rgbw, 4));
    cJSON_AddNumberToObject(status, "preset", goal);
    cJSON_AddNumberToObject(status, "elapsed", (double)(pomodoro_elapsed_ms(&cube.timer) / 1000));
    cJSON_AddBoolToObject(status, "done", cube.timer.session_done);
    cJSON_AddBoolToObject(status, "usb", cube.usb_power_present);
    cJSON_AddStringToObject(status, "id", cube.cube_id);
    cJSON_AddNumberToObject(status, "breathe", breathe);
    cJSON_AddStringToObject(status, "pattern", current_breath_shape()->name);
    cJSON_AddBoolToObject(status, "continue", cube.settings.continue_after);
    if (cube.settings.stopwatch) {
        cJSON_AddBoolToObject(status, "stopwatch", true);
    }
    if (cube.mode == MODE_START) {
        cJSON_AddStringToObject(status, "phase", cube.still_phase ? "still" : "breathe");
        cJSON_AddBoolToObject(status, "dimmed", cube.overtime);
    }
    // Modes and the session log: active slot, slot version (changes with
    // every stored change), sessions waiting for the app, clock set.
    cJSON_AddNumberToObject(status, "slot", cube.modes.active);
    cJSON_AddNumberToObject(status, "mv", cube.modes.version);
    cJSON_AddNumberToObject(status, "pending", (double)session_log_count());
    cJSON_AddBoolToObject(status, "clock", cube.clock_valid);
    if (cube.last_command_result[0] != '\0') {
        cJSON_AddStringToObject(status, "last", cube.last_command_result);
    }

    char *json = cJSON_PrintUnformatted(status);
    cJSON_Delete(status);
    if (json == NULL) {
        return;
    }
    ble_manager_set_status(json, notify);
    cJSON_free(json);
}

// Tell the BLE link that the cube's state changed.
static void comm_state_changed(void)
{
    if (BLE_ENABLED) {
        publish_status(true);
    }
}

// BLE housekeeping on the main loop: radio power, results produced in the
// BLE task, and status refresh requests.
static void process_ble(void)
{
    if (!BLE_ENABLED) {
        return;
    }
    ble_manager_process(physical_input_idle());

    char result[RESULT_MAX_LEN];
    if (ble_manager_take_result(result, sizeof(result))) {
        snprintf(cube.last_command_result, sizeof(cube.last_command_result), "%s", result);
        publish_status(true);
    } else if (ble_manager_take_status_request()) {
        publish_status(true);
    }
}

// ============================================================
// Low power
// ============================================================

static bool low_power_allowed(void)
{
    if (!LOW_POWER_ENABLED) {
        return false;
    }
    if (cube.usb_power_present) {
        return false;  // Keep the USB serial port alive.
    }
    if (BLE_ENABLED && ble_manager_busy()) {
        return false;  // Light sleep and an active BLE radio do not mix.
    }
    if (ticks_ms() - cube.boot_ms < BOOT_GRACE_MS) {
        return false;
    }
    return true;
}

// How long the loop may wait before its next pass: BUDGET_RUN_NOW,
// BUDGET_NO_SLEEP (poll every LOOP_POLL_MS), or milliseconds of light sleep.
static int64_t light_sleep_budget(void)
{
    if (cube.lsm6dsl_irq_pending || cube.usb_irq_pending) {
        return BUDGET_RUN_NOW;
    }
    if (remote_commands_ready()) {
        return BUDGET_RUN_NOW;
    }
    if (!low_power_allowed()) {
        return BUDGET_NO_SLEEP;
    }

    const int64_t now = ticks_ms();
    int64_t sleep_time = IDLE_SLEEP_MS;

    // Do not sleep past the software double-tap deadline.
    if (cube.tap_waiting_for_second) {
        const int64_t remaining = DOUBLE_TAP_WINDOW_MS - (now - cube.first_tap_ms);
        if (remaining <= 0) {
            return BUDGET_RUN_NOW;
        }
        if (remaining < sleep_time) {
            sleep_time = remaining;
        }
    }

    // Do not sleep past the session end or a reminder.
    const int64_t next_event = pomodoro_ms_until_next_event(&cube.timer);
    if (next_event >= 0) {
        if (next_event == 0) {
            return BUDGET_RUN_NOW;
        }
        if (next_event < sleep_time) {
            sleep_time = next_event;
        }
    }

    // Do not sleep past the next breathing cue.
    if (cube.breath_cue_scheduled) {
        const int64_t wait = cube.next_breath_cue_ms - now;
        if (wait <= 0) {
            return BUDGET_RUN_NOW;
        }
        if (wait < sleep_time) {
            sleep_time = wait;
        }
    }
    return sleep_time;
}

// Wait until the next loop pass, using light sleep when allowed.
static void idle(void)
{
    const int64_t budget = light_sleep_budget();
    if (budget == BUDGET_RUN_NOW) {
        return;
    }
    if (budget == BUDGET_NO_SLEEP) {
        vTaskDelay(pdMS_TO_TICKS(LOOP_POLL_MS));   // Other tasks (BLE) run meanwhile.
        return;
    }
    esp_sleep_enable_timer_wakeup((uint64_t)budget * 1000);
    const esp_err_t err = esp_light_sleep_start();
    if (err == ESP_OK) {
        // The chip only goes to sleep while INT1 is low (a high INT1 is a
        // wake-up source, so ESP-IDF rejects the sleep). The level from the
        // last pass may be stale, so record the low level here: an INT1 that
        // is high after waking is a new tap, not the end of the old pulse.
        cube.int1_was_high = false;
    } else {
        event_log_add("light sleep rejected", err);
    }
    // Value = wake-up cause * 10000 + planned sleep in ms
    // (cause 4 = timer, 7 = GPIO; see esp_sleep_wakeup_cause_t).
    event_log_add("sleep -> wake", (int32_t)esp_sleep_get_wakeup_cause() * 10000 +
                                   (int32_t)(budget > 9999 ? 9999 : budget));
}

// ============================================================
// Main loop
// ============================================================

// One pass of the cube's work. Physical input is handled first.
static void loop_once(void)
{
    poll_wake_pins();
    pomodoro_process(&cube.timer);
    process_usb_sense();
    process_tap_events();
    process_breath_cues();
    process_session_marks();
    process_remote_commands();
    process_ble();
    process_event_dump();
}

void cube_app_main(void)
{
    controller_init();
    setup();
    update_ble_power();
    while (true) {
        loop_once();
        idle();
    }
}
