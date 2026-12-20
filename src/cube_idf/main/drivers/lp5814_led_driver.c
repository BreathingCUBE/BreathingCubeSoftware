// lp5814_led_driver.c - port of drivers/lp5814_ledDriver.py.
#include "lp5814_led_driver.h"
#include "led_curve.h"

#include <string.h>

#include "cube_time.h"
#include "esp_check.h"
#include "esp_log.h"

static const char *TAG = "lp5814";

// ---- Register map ----
#define CHIP_ENABLE_REGISTER      0x00
#define DEV_CONFIG0_REGISTER      0x01
#define DEV_CONFIG1_REGISTER      0x02
#define DEV_CONFIG2_REGISTER      0x03
#define DEV_CONFIG3_REGISTER      0x04
#define DEV_CONFIG4_REGISTER      0x05
#define ENGINE_CONFIG0_REGISTER   0x06
#define ENGINE_CONFIG4_REGISTER   0x0A
#define ENGINE_CONFIG5_REGISTER   0x0B
#define ENGINE_CONFIG6_REGISTER   0x0C
#define SHUTDOWN_CMD_REG          0x0D
#define RESET_REG                 0x0E
#define UPDATE_CMD_REG            0x0F
#define START_CMD_REG             0x10
#define STOP_CMD_REG              0x11
#define PAUSE_CONTINUE_REG        0x12
#define FAULT_CLR_REG             0x13
#define MANUAL_DC_START           0x14
#define MANUAL_PWM_START          0x18
#define PATTERN_START             0x1C
#define PATTERN_GAP               9
#define FLAG_REGISTER             0x40
#define LAST_REGISTER             0x40

#define CHIP_DISABLE              0
#define CHIP_ENABLE               1
#define UPDATE_CMD_VALUE          0x55
#define START_CMD_VALUE           0xFF
#define STOP_CMD_VALUE            0xAA
#define RESET_EN                  0xCC

#define FLAG_TSD                  0x02   // Thermal shutdown.
#define FLAG_ENGINE_BUSY          0x04
#define STOP_TIMEOUT_MS           100
#define I2C_TIMEOUT_MS            50

const uint16_t LP5814_TIME_MS[16] = {
    0, 50, 100, 150, 200, 250, 300, 350,
    400, 450, 500, 1000, 2000, 4000, 6000, 8000,
};

// One-shot feedback blink: codes {2, 3, 4, 5} = 100 + 150 + 200 + 250 ms
// = 700 ms in total (TAP_FEEDBACK_MS in cube_config.h).
static const uint8_t FEEDBACK_TIMES[4] = {2, 3, 4, 5};
static const uint8_t SLOW_TIMES[4] = {15, 15, 15, 15};

esp_err_t lp5814_create(lp5814_t *led, i2c_master_bus_handle_t bus, uint8_t addr)
{
    const i2c_device_config_t config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = 400000,
    };
    for (int i = 0; i < 4; i++) {
        led->current_pwm[i] = 0;
    }
    return i2c_master_bus_add_device(bus, &config, &led->dev);
}

// ---------- Registers ----------

esp_err_t lp5814_write_reg(lp5814_t *led, uint8_t reg, uint8_t value)
{
    if (reg > LAST_REGISTER) {
        return ESP_ERR_INVALID_ARG;
    }
    const uint8_t buf[2] = {reg, value};
    ESP_RETURN_ON_ERROR(i2c_master_transmit(led->dev, buf, sizeof(buf), I2C_TIMEOUT_MS),
                        TAG, "write 0x%02X failed", reg);
    if (reg >= MANUAL_PWM_START && reg < MANUAL_PWM_START + 4) {
        led->current_pwm[reg - MANUAL_PWM_START] = value;
    }
    return ESP_OK;
}

esp_err_t lp5814_read_reg(lp5814_t *led, uint8_t reg, uint8_t *value)
{
    if (reg > LAST_REGISTER) {
        return ESP_ERR_INVALID_ARG;
    }
    return i2c_master_transmit_receive(led->dev, &reg, 1, value, 1, I2C_TIMEOUT_MS);
}

bool lp5814_ping(lp5814_t *led)
{
    uint8_t value;
    return lp5814_read_reg(led, CHIP_ENABLE_REGISTER, &value) == ESP_OK;
}

esp_err_t lp5814_update_cmd(lp5814_t *led)
{
    return lp5814_write_reg(led, UPDATE_CMD_REG, UPDATE_CMD_VALUE);
}

esp_err_t lp5814_start_cmd(lp5814_t *led)
{
    ESP_RETURN_ON_ERROR(lp5814_continue_cmd(led), TAG, "continue failed");
    return lp5814_write_reg(led, START_CMD_REG, START_CMD_VALUE);
}

esp_err_t lp5814_stop_cmd(lp5814_t *led)
{
    led->breathing = false;
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, STOP_CMD_REG, STOP_CMD_VALUE), TAG, "stop failed");

    // Wait for the hardware to finish stopping before changing patterns.
    const int64_t started = ticks_ms();
    while (true) {
        uint8_t flags;
        ESP_RETURN_ON_ERROR(lp5814_read_reg(led, FLAG_REGISTER, &flags), TAG, "flag read failed");
        if (!(flags & FLAG_ENGINE_BUSY)) {
            return ESP_OK;
        }
        if (ticks_ms() - started >= STOP_TIMEOUT_MS) {
            ESP_LOGE(TAG, "engine did not stop");
            return ESP_ERR_TIMEOUT;
        }
        sleep_ms(1);
    }
}

esp_err_t lp5814_shutdown(lp5814_t *led)
{
    ESP_RETURN_ON_ERROR(lp5814_stop_cmd(led), TAG, "shutdown: stop failed");
    return lp5814_write_reg(led, CHIP_ENABLE_REGISTER, CHIP_DISABLE);
}

esp_err_t lp5814_pause_cmd(lp5814_t *led)
{
    return lp5814_write_reg(led, PAUSE_CONTINUE_REG, 1);
}

esp_err_t lp5814_continue_cmd(lp5814_t *led)
{
    return lp5814_write_reg(led, PAUSE_CONTINUE_REG, 0);
}

esp_err_t lp5814_reset(lp5814_t *led)
{
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, RESET_REG, RESET_EN), TAG, "reset failed");
    for (int i = 0; i < 4; i++) {
        led->current_pwm[i] = 0;
    }
    sleep_ms(2);
    return ESP_OK;
}

// ---------- Initialization ----------

// Datasheet SNVSCQ0A, 7.6.4 / 7.6.5:
//   DEV_CONFIG2 (0x03): bits 7-4 LED_FADE_TIME (same codes as LP5814_TIME_MS),
//                       bits 3-0 OUTx_FADE_EN (fade between manual PWM values).
//   DEV_CONFIG3 (0x04): bits 7-4 OUTx_EXP_EN (exponential dimming),
//                       bits 3-0 OUTx_AUTO_EN (1 = animation engine, 0 = manual PWM).
// Manual PWM is ignored while AUTO_EN is set, so manual mode must clear it.
static esp_err_t lp5814_init(lp5814_t *led, bool auto_mode, uint8_t peak_current,
                             uint8_t initial_pwm, bool exponential, uint8_t fade_code)
{
    led->breathing = false;
    sleep_ms(2);  // Power-up margin.
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, CHIP_ENABLE_REGISTER, CHIP_ENABLE), TAG, "enable");
    ESP_RETURN_ON_ERROR(lp5814_stop_cmd(led), TAG, "stop");
    ESP_RETURN_ON_ERROR(lp5814_continue_cmd(led), TAG, "continue");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG1_REGISTER, 0), TAG, "blank");  // Blank while configuring.
    ESP_RETURN_ON_ERROR(lp5814_update_cmd(led), TAG, "update");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG0_REGISTER, 1), TAG, "config0");  // 25.5 mA full-scale DC.
    // Animation mode keeps the register values it was tested with on the R3
    // cube (fade bits only act on manual outputs). Manual mode: fade on with
    // fade_code (0 = change PWM instantly).
    const uint8_t config2 = auto_mode ? 0xFF
                                      : (fade_code ? (uint8_t)(((fade_code & 0x0F) << 4) | 0x0F) : 0x00);
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG2_REGISTER, config2), TAG, "config2");
    const uint8_t config3 = (exponential ? 0xF0 : 0x00) | (auto_mode ? 0x0F : 0x00);
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG3_REGISTER, config3), TAG, "config3");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG4_REGISTER, 0xE4), TAG, "config4");  // OUTn -> ENGINEn.

    for (uint8_t channel = 0; channel < 4; channel++) {
        ESP_RETURN_ON_ERROR(lp5814_write_reg(led, MANUAL_DC_START + channel, peak_current), TAG, "dc");
        ESP_RETURN_ON_ERROR(lp5814_write_reg(led, MANUAL_PWM_START + channel, initial_pwm), TAG, "pwm");
        ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG0_REGISTER + channel, channel), TAG, "engine");
        const uint8_t base = PATTERN_START + channel * PATTERN_GAP;
        for (uint8_t offset = 0; offset < PATTERN_GAP; offset++) {
            ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base + offset, 0), TAG, "pattern clear");
        }
    }

    // Enable just order0 in each engine, assigned to the matching pattern.
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG4_REGISTER, auto_mode ? 0x11 : 0), TAG, "ecfg4");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG5_REGISTER, auto_mode ? 0x11 : 0), TAG, "ecfg5");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG6_REGISTER, 0), TAG, "ecfg6");  // No extra engine repeats.
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, FAULT_CLR_REG, 0x03), TAG, "fault clear");  // Clear prior POR/TSD flags.
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG1_REGISTER, 0x0F), TAG, "unblank");
    ESP_RETURN_ON_ERROR(lp5814_update_cmd(led), TAG, "update");

    uint8_t flags;
    ESP_RETURN_ON_ERROR(lp5814_read_reg(led, FLAG_REGISTER, &flags), TAG, "flag read");
    if (flags & FLAG_TSD) {
        ESP_LOGE(TAG, "thermal shutdown flag is set");
        return ESP_FAIL;
    }
    return ESP_OK;
}

esp_err_t lp5814_init_auto(lp5814_t *led, uint8_t peak_current, bool exponential)
{
    return lp5814_init(led, true, peak_current, 0, exponential, 0);
}

esp_err_t lp5814_init_manual(lp5814_t *led, uint8_t peak_current, uint8_t initial_pwm,
                             bool exponential, uint8_t fade_code)
{
    if (fade_code > 15) {
        return ESP_ERR_INVALID_ARG;
    }
    return lp5814_init(led, false, peak_current, initial_pwm, exponential, fade_code);
}

// ---------- Manual mode ----------

esp_err_t lp5814_set_pwm(lp5814_t *led, uint8_t led_num, uint8_t value)
{
    if (led_num > 3) {
        return ESP_ERR_INVALID_ARG;
    }
    return lp5814_write_reg(led, MANUAL_PWM_START + led_num, value);
}

esp_err_t lp5814_set_rgbw(lp5814_t *led, const uint8_t rgbw[4])
{
    // {R, G, B, W} -> physical OUT0..3 = W, B, G, R.
    const uint8_t physical[4] = {rgbw[3], rgbw[2], rgbw[1], rgbw[0]};
    for (uint8_t channel = 0; channel < 4; channel++) {
        ESP_RETURN_ON_ERROR(lp5814_set_pwm(led, channel, physical[channel]), TAG, "set_rgbw");
    }
    return ESP_OK;
}

// ---------- Animation engine ----------

esp_err_t lp5814_aeu_pause_time_set(lp5814_t *led, uint8_t led_num, uint8_t pause_time_start,
                                    uint8_t pause_time_end, uint8_t playback_times)
{
    if (led_num > 3 || pause_time_start > 15 || pause_time_end > 15 || playback_times > 15) {
        return ESP_ERR_INVALID_ARG;
    }
    ESP_RETURN_ON_ERROR(lp5814_stop_cmd(led), TAG, "pause_time_set: stop");
    const uint8_t base = PATTERN_START + led_num * PATTERN_GAP;
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base, (pause_time_start << 4) | pause_time_end), TAG, "pause");
    return lp5814_write_reg(led, base + 1, playback_times);
}

esp_err_t lp5814_aeu_set(lp5814_t *led, uint8_t led_num, const uint8_t pwm[5],
                         const uint8_t times[4], uint8_t pt)
{
    if (led_num > 3 || pt > 15) {
        return ESP_ERR_INVALID_ARG;
    }
    for (int i = 0; i < 4; i++) {
        if (times[i] > 15) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    ESP_RETURN_ON_ERROR(lp5814_stop_cmd(led), TAG, "aeu_set: stop");
    const uint8_t base = PATTERN_START + led_num * PATTERN_GAP;
    for (uint8_t offset = 0; offset < 5; offset++) {
        ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base + 2 + offset, pwm[offset]), TAG, "aeu pwm");
    }
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base + 7, (times[1] << 4) | times[0]), TAG, "aeu t1/t2");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base + 8, (times[3] << 4) | times[2]), TAG, "aeu t3/t4");
    return lp5814_write_reg(led, base + 1, pt);
}

esp_err_t lp5814_led_dot_breathing(lp5814_t *led, uint8_t led_num, uint8_t gs_start,
                                   uint8_t gs_end, const uint8_t times[4],
                                   uint8_t repeat_times)
{
    ESP_RETURN_ON_ERROR(lp5814_aeu_pause_time_set(led, led_num, 0, 0, repeat_times),
                        TAG, "dot_breathing: pause");
    // Rise start->end, hold at end, fall end->start, hold at start.
    const uint8_t pwm[5] = {gs_start, gs_end, gs_end, gs_start, gs_start};
    return lp5814_aeu_set(led, led_num, pwm, times, repeat_times);
}

esp_err_t lp5814_led_all_breathing(lp5814_t *led, const uint8_t rgbw[4],
                                   const uint8_t times[4], uint8_t repeat_times)
{
    return lp5814_led_all_breathing_floor(led, rgbw, times, repeat_times, 0);
}

esp_err_t lp5814_led_all_breathing_floor(lp5814_t *led, const uint8_t rgbw[4],
                                         const uint8_t times[4], uint8_t repeat_times,
                                         uint8_t floor_percent)
{
    if (repeat_times > 15 || floor_percent > 100) {
        return ESP_ERR_INVALID_ARG;
    }
    // {R, G, B, W} -> physical OUT0..3 = W, B, G, R.
    const uint8_t physical[4] = {rgbw[3], rgbw[2], rgbw[1], rgbw[0]};
    for (uint8_t channel = 0; channel < 4; channel++) {
        const uint8_t peak = physical[channel];
        const uint8_t floor_level = (uint8_t)((peak * floor_percent + 50) / 100);  // Rounded.
        ESP_RETURN_ON_ERROR(lp5814_led_dot_breathing(led, channel, floor_level, peak,
                                                     times, repeat_times),
                            TAG, "all_breathing");
    }
    return ESP_OK;
}

esp_err_t lp5814_led_all_shape(lp5814_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                               const uint8_t times[4], uint8_t repeat_times,
                               uint8_t floor_percent)
{
    if (repeat_times > 15 || floor_percent > 100) {
        return ESP_ERR_INVALID_ARG;
    }
    for (int i = 0; i < 5; i++) {
        if (levels[i] > 100) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    // {R, G, B, W} -> physical OUT0..3 = W, B, G, R.
    const uint8_t physical[4] = {rgbw[3], rgbw[2], rgbw[1], rgbw[0]};
    for (uint8_t channel = 0; channel < 4; channel++) {
        const uint32_t peak = physical[channel];
        const uint32_t floor_level = (peak * floor_percent + 50) / 100;  // Rounded.
        uint8_t pwm[5];
        for (int i = 0; i < 5; i++) {
            pwm[i] = (uint8_t)(floor_level + ((peak - floor_level) * levels[i] + 50) / 100);
        }
        ESP_RETURN_ON_ERROR(lp5814_aeu_pause_time_set(led, channel, 0, 0, repeat_times),
                            TAG, "all_shape: pause");
        ESP_RETURN_ON_ERROR(lp5814_aeu_set(led, channel, pwm, times, repeat_times),
                            TAG, "all_shape");
    }
    return ESP_OK;
}

// ---------- Breath shapes ----------
//
// One pattern holds only 4 slopes, but an engine plays up to 4 patterns in
// order (ENGINE_CONFIG0 ORDER0..3, bits 1-0 .. 7-6), so engine 0 chains
// patterns 0..3 = 16 slopes and repeats them forever (ENGINE_CONFIG6 = 3).
// Every output follows engine 0 (DEV_CONFIG4 = 0) with the same PWM curve;
// the colour comes from each output's DC current instead. init_auto() and
// init_manual() put the one-pattern-per-output setup and full DC back.
void lp5814_breath_step_ms(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                           uint32_t step_ms[4])
{
    led_curve_t plan;
    led_curve_plan(levels, times_ms, floor_percent, LP5814_TIME_MS, LED_CURVE_MAX_SEGMENTS, true, &plan);
    memcpy(step_ms, plan.step_ms, sizeof(plan.step_ms));
}

esp_err_t lp5814_breath(lp5814_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                        const uint16_t times_ms[4], uint8_t peak_current, uint8_t floor_percent)
{
    if (floor_percent > 100) {
        return ESP_ERR_INVALID_ARG;
    }
    for (int i = 0; i < 5; i++) {
        if (levels[i] > 100) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    led_curve_t plan;
    led_curve_plan(levels, times_ms, floor_percent, LP5814_TIME_MS, LED_CURVE_MAX_SEGMENTS, false, &plan);
    if (plan.count == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    ESP_RETURN_ON_ERROR(lp5814_stop_cmd(led), TAG, "breath: stop");  // Unlocks the engine registers.

    // Colour: {R, G, B, W} -> physical OUT0..3 = W, B, G, R, as DC current.
    const uint8_t physical[4] = {rgbw[3], rgbw[2], rgbw[1], rgbw[0]};
    for (uint8_t channel = 0; channel < 4; channel++) {
        const uint8_t dc = (uint8_t)(((uint32_t)peak_current * physical[channel] + 127) / 255);
        ESP_RETURN_ON_ERROR(lp5814_write_reg(led, MANUAL_DC_START + channel, dc), TAG, "breath: dc");
    }

    // Brightness: one PWM curve for all outputs.
    uint8_t pwm[LED_CURVE_MAX_SEGMENTS + 1];
    for (int p = 0; p <= plan.count; p++) {
        pwm[p] = (uint8_t)(255.0f * plan.level[p] + 0.5f);
    }
    const int patterns = (plan.count + 3) / 4;
    for (int u = 0; u < patterns; u++) {
        const uint8_t base = PATTERN_START + u * PATTERN_GAP;
        // No pauses; PT 1 = the slopes play once per pass (on the LP5814, PT 0
        // skips them and only shows PWM0 and PWM4; the blink uses 1 too).
        uint8_t reg[PATTERN_GAP] = {0x00, 0x01};
        uint8_t t[4];
        for (int k = 0; k < 5; k++) {              // Past the last point: stay there.
            const int p = 4 * u + k;
            reg[2 + k] = pwm[p <= plan.count ? p : plan.count];
        }
        for (int k = 0; k < 4; k++) {              // 0 = no slope.
            const int s = 4 * u + k;
            t[k] = s < plan.count ? plan.code[s] : 0;
        }
        reg[7] = (uint8_t)((t[1] << 4) | t[0]);
        reg[8] = (uint8_t)((t[3] << 4) | t[2]);
        for (uint8_t offset = 0; offset < PATTERN_GAP; offset++) {
            ESP_RETURN_ON_ERROR(lp5814_write_reg(led, base + offset, reg[offset]), TAG, "breath: pattern");
        }
    }
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, DEV_CONFIG4_REGISTER, 0x00), TAG, "breath: OUTn -> ENGINE0");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG0_REGISTER, 0xE4), TAG, "breath: orders");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG4_REGISTER, (uint8_t)((1u << patterns) - 1)),
                        TAG, "breath: order enables");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG5_REGISTER, 0), TAG, "breath: engines 2-3 off");
    ESP_RETURN_ON_ERROR(lp5814_write_reg(led, ENGINE_CONFIG6_REGISTER, 0x03), TAG, "breath: repeat forever");
    ESP_RETURN_ON_ERROR(lp5814_update_cmd(led), TAG, "breath: update");
    led->breathing = true;
    return ESP_OK;
}

esp_err_t lp5814_breath_restart(lp5814_t *led)
{
    return led->breathing ? lp5814_start_cmd(led) : ESP_OK;
}

// ---------- Ready-made animations ----------

// init_auto() + one breathing pattern + start, the path every animation uses.
static esp_err_t play_animation(lp5814_t *led, const uint8_t rgbw[4], const uint8_t times[4],
                                uint8_t repeat_times)
{
    ESP_RETURN_ON_ERROR(lp5814_init_auto(led, LP5814_PEAK_CURRENT_MAX, true), TAG, "animation init");
    ESP_RETURN_ON_ERROR(lp5814_led_all_breathing(led, rgbw, times, repeat_times), TAG, "animation set");
    return lp5814_start_cmd(led);
}

esp_err_t lp5814_success_animation(lp5814_t *led)
{
    ESP_LOGI(TAG, "Success animation");
    return play_animation(led, (const uint8_t[4]){0, 255, 0, 0}, FEEDBACK_TIMES, 1);
}

esp_err_t lp5814_connected_animation(lp5814_t *led)
{
    ESP_LOGI(TAG, "USB connected animation");
    return play_animation(led, (const uint8_t[4]){127, 0, 255, 0}, FEEDBACK_TIMES, 1);
}

esp_err_t lp5814_blink_animation(lp5814_t *led, const uint8_t rgbw[4])
{
    ESP_LOGI(TAG, "Blink animation [%u, %u, %u, %u]", rgbw[0], rgbw[1], rgbw[2], rgbw[3]);
    return play_animation(led, rgbw, FEEDBACK_TIMES, 1);
}

esp_err_t lp5814_fail_animation(lp5814_t *led)
{
    return play_animation(led, (const uint8_t[4]){255, 0, 0, 0}, FEEDBACK_TIMES, 1);
}

esp_err_t lp5814_loading_animation(lp5814_t *led)
{
    return play_animation(led, (const uint8_t[4]){126, 126, 0, 0}, SLOW_TIMES, 15);
}

esp_err_t lp5814_broken_animation(lp5814_t *led)
{
    return play_animation(led, (const uint8_t[4]){126, 0, 0, 0}, SLOW_TIMES, 15);
}
