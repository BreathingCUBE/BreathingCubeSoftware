// lp5811_led_driver.c - TI LP5811 4-channel RGBW LED driver with boost. See the header.

#include "lp5811_led_driver.h"
#include "led_curve.h"

#include <math.h>
#include <string.h>

#include "driver/gpio.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"

static const char *TAG = "lp5811";

#define I2C_TIMEOUT_MS      50
#define MAX_BURST           32

// ---------- Registers (SNVU925) ----------
#define REG_CHIP_EN         0x000
#define REG_DEV_CONFIG0     0x001   // boost_vout [5:1], max_current [0]
#define REG_DEV_CONFIG1     0x002   // pwm_fre [7] (0 = 24 kHz), led_mode [6:4] (0 = direct drive)
#define REG_DEV_CONFIG3     0x004   // auto_en_3..0
#define REG_DEV_CONFIG5     0x006   // exp_en_3..0
#define REG_DEV_CONFIG12    0x00D   // clamp, lod_action [3], lsd_action [2], lsd_threshold [1:0]
#define REG_CMD_UPDATE      0x010   // Applies 0x001..0x00B.
#define REG_CMD_START       0x011
#define REG_CMD_STOP        0x012
#define REG_CMD_PAUSE       0x013
#define REG_LED_EN1         0x020
#define REG_FAULT_CLEAR     0x022   // tsd [2], lsd [1], lod [0]
#define REG_AUTO_DC0        0x050   // ..0x053: current in autonomous mode
#define REG_LED0_AUTO       0x080   // Per-output animation block, LED_BLOCK apart:
#define LED_BLOCK           0x1A    //   +0 pause (start [7:4], end [3:0]), +1 playback
                                    //   (AEUs used [5:4], plays [3:0]), then AEU1..3 of
                                    //   8 registers each: PWM1..5, T2|T1, T4|T3, plays.
#define REG_TSD_CONFIG_STATUS 0x300 // tsd [1], config_err [0]
#define REG_LOD_STATUS0     0x301
#define REG_LSD_STATUS0     0x303
#define REG_AUTO_PWM0       0x305   // ..0x308: PWM now (exact while paused)
#define REG_AEP_STATUS0     0x315   // ..0x316: which unit each output is in

#define CMD_UPDATE_VALUE    0x55
#define CMD_START_VALUE     0xFF
#define CMD_STOP_VALUE      0xAA
#define CMD_PAUSE_VALUE     0x33

// Playback counts. Measured on the first R4 board (2026-12-16): both the
// pattern count (Auto_Playback bits 3:0) and each AEU's count are REPEATS, not
// plays: 0 plays once, 1 twice, and so on (the register manual says "1h = 1
// times"); 0xF / 3 are forever. Playing a blink "once" with 1s played it four
// times, and a glow's fade ran twice (a flicker after every start and stop).
#define AEU_PLAYS_ONCE      0
#define AEU_PLAYS_FOREVER   3
#define PATTERN_REPEAT(times)  ((uint8_t)((times) >= LP5811_REPEAT_FOREVER ? 0x0F : (times) - 1))

const uint16_t LP5811_TIME_MS[16] = {
    0, 90, 180, 360, 540, 800, 1070, 1520, 2060, 2500, 3040, 4020, 5010, 5990, 7060, 8050,
};

const uint8_t LP5811_EXP_STEPS[64] = {
    0,   0,   1,   1,   1,   2,   2,   2,   2,   3,   3,   4,   4,   5,   6,   6,
    7,   7,   8,   8,   9,   9,   10,  10,  11,  12,  13,  14,  15,  16,  17,  19,
    21,  23,  25,  27,  29,  32,  35,  38,  41,  44,  48,  52,  56,  61,  67,  72,
    78,  84,  92,  100, 109, 118, 128, 138, 148, 160, 172, 182, 192, 205, 231, 255,
};

// The PWM code for a linear brightness (0..255) on the chip's current curve.
static uint8_t to_code(const lp5811_t *led, uint8_t linear)
{
    if (!led->exponential || linear == 0) {
        return linear;
    }
    uint8_t best = 2;   // The first step that lights at all.
    for (uint8_t k = 3; k < 64; k++) {
        const int d = (int)LP5811_EXP_STEPS[k] - linear;
        const int best_d = (int)LP5811_EXP_STEPS[best] - linear;
        if ((d < 0 ? -d : d) < (best_d < 0 ? -best_d : best_d)) {
            best = k;
        }
    }
    return best == 63 ? 255 : (uint8_t)(best * 4 + 2);   // The middle of the step.
}

uint8_t lp5811_time_code(uint32_t ms)
{
    if (ms == 0) {
        return 0;
    }
    uint8_t best = 1;
    for (uint8_t code = 2; code < 16; code++) {
        const int32_t d = (int32_t)LP5811_TIME_MS[code] - (int32_t)ms;
        const int32_t best_d = (int32_t)LP5811_TIME_MS[best] - (int32_t)ms;
        if ((d < 0 ? -d : d) < (best_d < 0 ? -best_d : best_d)) {
            best = code;
        }
    }
    return best;
}

uint32_t lp5811_step_ms(uint32_t ms)
{
    return LP5811_TIME_MS[lp5811_time_code(ms)];
}

esp_err_t lp5811_find(i2c_master_bus_handle_t bus, uint8_t *chip_addr)
{
    for (uint8_t chip = 0x14; chip <= 0x17; chip++) {
        if (i2c_master_probe(bus, (uint16_t)(chip << 2), I2C_TIMEOUT_MS) == ESP_OK) {
            ESP_LOGI(TAG, "LP5811%c found: chip address 0x%02X, I2C 0x%02X", 'A' + (chip - 0x14),
                     chip, chip << 2);
            *chip_addr = chip;
            return ESP_OK;
        }
    }
    return ESP_ERR_NOT_FOUND;
}

esp_err_t lp5811_create(lp5811_t *led, i2c_master_bus_handle_t bus, uint8_t chip_addr,
                        uint32_t boost_mv, uint32_t current_ua)
{
    memset(led, 0, sizeof(*led));
    led->en_pin = -1;        // None until lp5811_set_enable_pin().
    led->powered = true;     // Without an EN pin it is always powered.
    led->dark_at_ms = -1;
    for (uint8_t page = 0; page < 4; page++) {
        const i2c_device_config_t config = {
            .dev_addr_length = I2C_ADDR_BIT_LEN_7,
            .device_address = (uint16_t)(((chip_addr & 0x1F) << 2) | page),
            .scl_speed_hz = 400000,
        };
        ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bus, &config, &led->page[page]), TAG, "add");
    }
    if (boost_mv < 3000) {
        boost_mv = 3000;
    } else if (boost_mv > 5500) {
        boost_mv = 5500;
    }
    led->boost_code = (uint8_t)((boost_mv - 3000 + 50) / 100);
    // The lower range when it is enough (finer steps), else 51 mA full scale.
    led->range_51ma = current_ua > 25500;
    const uint32_t full_ua = led->range_51ma ? 51000 : 25500;
    const uint32_t dc = (current_ua * 255 + full_ua / 2) / full_ua;
    led->dc_full = (uint8_t)(dc > 255 ? 255 : dc);
    led->peak_current = LP5811_PEAK_CURRENT_MAX;
    ESP_LOGI(TAG, "LED current %lu uA: %s range, DC %u", (unsigned long)current_ua,
             led->range_51ma ? "51 mA" : "25.5 mA", led->dc_full);
    return ESP_OK;
}

// ---------- Registers ----------

esp_err_t lp5811_write_regs(lp5811_t *led, uint16_t reg, const uint8_t *values, size_t count)
{
    if (reg > 0x3FF || count == 0 || count > MAX_BURST) {
        return ESP_ERR_INVALID_ARG;
    }
    uint8_t buf[1 + MAX_BURST];
    buf[0] = (uint8_t)(reg & 0xFF);
    memcpy(&buf[1], values, count);
    return i2c_master_transmit(led->page[reg >> 8], buf, count + 1, I2C_TIMEOUT_MS);
}

esp_err_t lp5811_write_reg(lp5811_t *led, uint16_t reg, uint8_t value)
{
    return lp5811_write_regs(led, reg, &value, 1);
}

esp_err_t lp5811_read_regs(lp5811_t *led, uint16_t reg, uint8_t *values, size_t count)
{
    if (reg > 0x3FF || count == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    const uint8_t low = (uint8_t)(reg & 0xFF);
    return i2c_master_transmit_receive(led->page[reg >> 8], &low, 1, values, count, I2C_TIMEOUT_MS);
}

bool lp5811_ping(lp5811_t *led)
{
    uint8_t value;
    return lp5811_read_regs(led, REG_CHIP_EN, &value, 1) == ESP_OK;
}

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

esp_err_t lp5811_start_cmd(lp5811_t *led)
{
    if (!led->powered) {
        return ESP_ERR_INVALID_STATE;   // Nothing loaded: lp5811_init() first.
    }
    return lp5811_write_reg(led, REG_CMD_START, CMD_START_VALUE);
}

esp_err_t lp5811_stop_cmd(lp5811_t *led)
{
    // The chip goes back to its initial state, so configure it again before use.
    led->ready = false;
    led->glowing = false;
    led->breathing = false;
    memset(led->level, 0, sizeof(led->level));
    led->dark_at_ms = now_ms();
    if (!led->powered) {
        return ESP_OK;   // Already off, and dark.
    }
    return lp5811_write_reg(led, REG_CMD_STOP, CMD_STOP_VALUE);
}

esp_err_t lp5811_shutdown(lp5811_t *led)
{
    const esp_err_t err = lp5811_stop_cmd(led);
    if (led->powered) {
        ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_CHIP_EN, 0x00), TAG, "chip off");
    }
    return err;
}

// ---------- Power (EN pin) ----------

static void set_en(lp5811_t *led, int level)
{
    gpio_hold_dis(led->en_pin);
    gpio_set_level(led->en_pin, level);
    gpio_hold_en(led->en_pin);   // Keeps the level through light sleep.
}

void lp5811_set_enable_pin(lp5811_t *led, int gpio)
{
    led->en_pin = gpio;
    led->powered = true;
}

static void power_on(lp5811_t *led)
{
    if (led->en_pin < 0 || led->powered) {
        return;
    }
    set_en(led, 1);
    esp_rom_delay_us(2000);   // Boost and oscillator start (TI: about 1 ms).
    led->powered = true;
    led->ready = false;
}

esp_err_t lp5811_power_off(lp5811_t *led)
{
    esp_err_t err = ESP_OK;
    if (led->powered) {
        err = lp5811_shutdown(led);
    }
    led->ready = false;
    led->glowing = false;
    led->breathing = false;
    memset(led->level, 0, sizeof(led->level));
    led->dark_at_ms = -1;
    if (led->en_pin >= 0 && led->powered) {
        set_en(led, 0);
        led->powered = false;
        ESP_LOGI(TAG, "Powered off (EN low)");
    }
    return err;
}

bool lp5811_power_save(lp5811_t *led)
{
    if (led->en_pin < 0 || !led->powered || led->dark_at_ms < 0 || now_ms() < led->dark_at_ms) {
        return false;
    }
    lp5811_power_off(led);
    return true;
}

// ---------- Animations ----------

esp_err_t lp5811_init(lp5811_t *led, uint8_t peak_current, bool exponential)
{
    power_on(led);
    const bool was_ready = led->ready;
    led->ready = false;
    led->glowing = false;
    led->breathing = false;
    memset(led->level, 0, sizeof(led->level));
    led->dark_at_ms = now_ms();   // Stopped and blank until something is loaded.
    // Stop whatever is playing first (outputs off at once). Rewriting the
    // settings and steps of a running animation makes it jump for a moment
    // (a visible flicker), and Update_cmd would restart the old animation.
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_CMD_STOP, CMD_STOP_VALUE), TAG, "stop");
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_CHIP_EN, 0x01), TAG, "chip_en");
    // Boost setpoint (passes the input straight through above it), current range.
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_DEV_CONFIG0,
                                         (uint8_t)((led->boost_code << 1) | (led->range_51ma ? 1 : 0))),
                        TAG, "config0");
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_DEV_CONFIG1, 0x00), TAG, "config1");  // 24 kHz PWM
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_DEV_CONFIG3, 0x0F), TAG, "config3");  // All autonomous
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_DEV_CONFIG5, exponential ? 0x0F : 0x00),
                        TAG, "config5");
    // TI's programming example: an open LED switches its own output off; a
    // short is only flagged (never "one fail, all fail"), at the highest
    // threshold "to avoid incorrect LSD detection".
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_DEV_CONFIG12, 0x0B), TAG, "config12");
    if (!was_ready) {
        esp_rom_delay_us(1000);  // Settle after enabling, as TI's procedure waits.
    }
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_CMD_UPDATE, CMD_UPDATE_VALUE), TAG, "update");

    uint8_t status = 0;
    if (lp5811_read_regs(led, REG_TSD_CONFIG_STATUS, &status, 1) == ESP_OK && status != 0) {
        ESP_LOGW(TAG, "Status 0x%02X:%s%s", status, (status & 0x01) ? " configuration error" : "",
                 (status & 0x02) ? " over temperature" : "");
    }
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_FAULT_CLEAR, 0x07), TAG, "fault clear");
    ESP_RETURN_ON_ERROR(lp5811_write_reg(led, REG_LED_EN1, 0x0F), TAG, "led_en");
    const uint8_t level = (uint8_t)((peak_current * led->dc_full + 127) / 255);
    const uint8_t dc[4] = {level, level, level, level};
    ESP_RETURN_ON_ERROR(lp5811_write_regs(led, REG_AUTO_DC0, dc, 4), TAG, "auto dc");
    led->peak_current = peak_current;
    led->exponential = exponential;
    led->ready = true;
    return ESP_OK;
}

// {R, G, B, W} -> physical OUT0..3 = W, B, G, R.
static void to_physical(const uint8_t rgbw[4], uint8_t out[4])
{
    out[0] = rgbw[3];
    out[1] = rgbw[2];
    out[2] = rgbw[1];
    out[3] = rgbw[0];
}

// ---------- Breath shapes ----------
//
// Each output has 3 AEUs of 4 straight slopes: 12 per pass, planned by
// led_curve.c in the chip's smooth 256-level linear mode (its exponential
// table has only 64 coarse steps, which flicker on a slow breath). Every
// output gets the same PWM curve and the colour comes from each output's
// AUTO_DC current, so all four step together at full PWM resolution.
#define LP5811_MAX_SEGMENTS 12

void lp5811_breath_step_ms(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                           uint32_t step_ms[4])
{
    led_curve_t plan;
    led_curve_plan(levels, times_ms, floor_percent, LP5811_TIME_MS, LP5811_MAX_SEGMENTS, true, &plan);
    memcpy(step_ms, plan.step_ms, sizeof(plan.step_ms));
}

esp_err_t lp5811_breath(lp5811_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                        const uint16_t times_ms[4], uint8_t floor_percent, uint8_t repeat_times)
{
    if (floor_percent > 100 || led->exponential || repeat_times == 0 || repeat_times > 15) {
        return ESP_ERR_INVALID_ARG;     // Needs init(.., exponential = false).
    }
    for (int i = 0; i < 5; i++) {
        if (levels[i] > 100) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    led_curve_t plan;
    led_curve_plan(levels, times_ms, floor_percent, LP5811_TIME_MS, LP5811_MAX_SEGMENTS, false, &plan);
    if (plan.count == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    // Colour: current per output.
    uint8_t physical[4];
    to_physical(rgbw, physical);
    const uint32_t full = ((uint32_t)led->peak_current * led->dc_full + 127) / 255;
    uint8_t dc[4];
    for (int ch = 0; ch < 4; ch++) {
        dc[ch] = (uint8_t)((full * physical[ch] + 127) / 255);
    }
    ESP_RETURN_ON_ERROR(lp5811_write_regs(led, REG_AUTO_DC0, dc, 4), TAG, "breath dc");

    // Brightness: one PWM curve for all outputs.
    uint8_t pwm[LP5811_MAX_SEGMENTS + 1];
    for (int p = 0; p <= plan.count; p++) {
        pwm[p] = (uint8_t)(255.0f * plan.level[p] + 0.5f);
    }
    const int aeus = (plan.count + 3) / 4;
    uint8_t block[LED_BLOCK] = {
        0x00,                                                    // No pause at either end.
        (uint8_t)(((aeus - 1) << 4) | PATTERN_REPEAT(repeat_times)),
    };
    for (int u = 0; u < 3; u++) {
        uint8_t *aeu = &block[2 + 8 * u];
        uint8_t t[4];
        for (int k = 0; k < 5; k++) {       // Past the last point: stay there.
            const int p = 4 * u + k;
            aeu[k] = pwm[p <= plan.count ? p : plan.count];
        }
        for (int k = 0; k < 4; k++) {       // 0 = slope skipped.
            const int s = 4 * u + k;
            t[k] = s < plan.count ? plan.code[s] : 0;
        }
        aeu[5] = (uint8_t)((t[1] << 4) | t[0]);
        aeu[6] = (uint8_t)((t[3] << 4) | t[2]);
        aeu[7] = AEU_PLAYS_ONCE;            // Once per pass of the pattern.
    }
    for (uint8_t channel = 0; channel < 4; channel++) {
        ESP_RETURN_ON_ERROR(lp5811_write_regs(led, REG_LED0_AUTO + channel * LED_BLOCK, block,
                                              sizeof(block)),
                            TAG, "breath");
    }
    led->glowing = false;
    led->breathing = true;
    led->dark_at_ms = -1;   // Never fully dark (the floor), until stopped.
    return ESP_OK;
}

esp_err_t lp5811_breath_restart(lp5811_t *led)
{
    if (!led->breathing || !led->ready) {
        return ESP_OK;
    }
    return lp5811_start_cmd(led);
}

// ---------- Straight shapes ----------

esp_err_t lp5811_shape(lp5811_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                       const uint16_t times_ms[4], uint8_t repeat_times, uint8_t floor_percent)
{
    if (repeat_times == 0 || repeat_times > 15 || floor_percent > 100) {
        return ESP_ERR_INVALID_ARG;
    }
    for (int i = 0; i < 5; i++) {
        if (levels[i] > 100) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    uint8_t t[4];
    for (int i = 0; i < 4; i++) {
        t[i] = lp5811_time_code(times_ms[i]);
    }
    uint8_t physical[4];
    to_physical(rgbw, physical);
    for (uint8_t channel = 0; channel < 4; channel++) {
        const uint32_t peak = physical[channel];
        const uint32_t floor_level = (peak * floor_percent + 50) / 100;  // Rounded.
        uint8_t block[10] = {
            0x00,                                   // No pause at either end.
            PATTERN_REPEAT(repeat_times),           // AEU1 only, the pattern `repeat_times`.
        };
        for (int i = 0; i < 5; i++) {
            block[2 + i] = to_code(led, (uint8_t)(floor_level + ((peak - floor_level) * levels[i] + 50) / 100));
        }
        block[7] = (uint8_t)((t[1] << 4) | t[0]);
        block[8] = (uint8_t)((t[3] << 4) | t[2]);
        block[9] = AEU_PLAYS_ONCE;                  // Once per pass of the pattern.
        ESP_RETURN_ON_ERROR(lp5811_write_regs(led, REG_LED0_AUTO + channel * LED_BLOCK, block,
                                              sizeof(block)),
                            TAG, "shape");
    }
    led->dark_at_ms = -1;   // Lit while it plays (lp5811_blink() sets when it ends).
    led->glowing = false;
    return ESP_OK;
}

esp_err_t lp5811_glow_begin(lp5811_t *led, uint8_t peak_current, bool exponential,
                            uint32_t fade_ms)
{
    led->fade_ms = fade_ms;
    return lp5811_init(led, peak_current, exponential);
}

esp_err_t lp5811_glow(lp5811_t *led, const uint8_t rgbw[4])
{
    if (!led->ready) {
        ESP_RETURN_ON_ERROR(lp5811_init(led, led->peak_current, led->exponential), TAG, "glow init");
    }
    uint8_t from[4];
    memcpy(from, led->level, sizeof(from));
    if (led->glowing) {
        // It may still be fading: pause there and start the new fade from it.
        uint8_t now[4];
        if (lp5811_write_reg(led, REG_CMD_PAUSE, CMD_PAUSE_VALUE) == ESP_OK &&
            lp5811_read_regs(led, REG_AUTO_PWM0, now, 4) == ESP_OK) {
            for (int i = 0; i < 4; i++) {
                from[i] = to_code(led, now[i]);   // The register shows the output.
            }
        }
    }
    uint8_t to[4];
    to_physical(rgbw, to);
    for (int i = 0; i < 4; i++) {
        to[i] = to_code(led, to[i]);
    }
    const uint8_t fade = lp5811_time_code(led->fade_ms ? led->fade_ms : 1);
    for (uint8_t channel = 0; channel < 4; channel++) {
        const uint8_t a = from[channel], b = to[channel];
        const uint8_t block[18] = {
            0x00,                                   // No pause at either end.
            (uint8_t)((1 << 4) | LP5811_REPEAT_FOREVER),  // AEU1 then AEU2.
            a, b, b, b, b, fade, 0x00, AEU_PLAYS_ONCE,    // AEU1: fade a -> b once.
            b, b, b, b, b, 0xFF, 0xFF, AEU_PLAYS_FOREVER, // AEU2: hold b.
        };
        ESP_RETURN_ON_ERROR(lp5811_write_regs(led, REG_LED0_AUTO + channel * LED_BLOCK, block,
                                              sizeof(block)),
                            TAG, "glow");
    }
    ESP_RETURN_ON_ERROR(lp5811_start_cmd(led), TAG, "glow start");
    memcpy(led->level, to, sizeof(to));
    led->glowing = true;
    const bool black = (to[0] | to[1] | to[2] | to[3]) == 0;
    led->dark_at_ms = black ? now_ms() + LP5811_TIME_MS[fade] + 200 : -1;
    return ESP_OK;
}

esp_err_t lp5811_blink(lp5811_t *led, const uint8_t rgbw[4])
{
    ESP_LOGI(TAG, "Blink [%u, %u, %u, %u]", rgbw[0], rgbw[1], rgbw[2], rgbw[3]);
    // Up, hold, down, rest: about 0.1 + 0.2 + 0.2 + 0.2 s (the LP5814 blink's steps).
    static const uint8_t levels[5] = {0, 100, 100, 0, 0};
    static const uint16_t times_ms[4] = {100, 150, 200, 250};
    ESP_RETURN_ON_ERROR(lp5811_init(led, LP5811_PEAK_CURRENT_MAX, true), TAG, "blink init");
    ESP_RETURN_ON_ERROR(lp5811_shape(led, rgbw, levels, times_ms, 1, 0), TAG, "blink set");
    ESP_RETURN_ON_ERROR(lp5811_start_cmd(led), TAG, "blink start");
    led->dark_at_ms = now_ms() + 1500;   // About 0.7 s of blink, then dark.
    return ESP_OK;
}

void lp5811_log_state(lp5811_t *led, const char *what)
{
    uint8_t config3 = 0xEE, status = 0xEE, lod = 0xEE, lsd = 0xEE, pwm[4] = {0}, aep[2] = {0};
    lp5811_read_regs(led, REG_DEV_CONFIG3, &config3, 1);
    lp5811_read_regs(led, REG_TSD_CONFIG_STATUS, &status, 1);
    lp5811_read_regs(led, REG_LOD_STATUS0, &lod, 1);
    lp5811_read_regs(led, REG_LSD_STATUS0, &lsd, 1);
    lp5811_read_regs(led, REG_AUTO_PWM0, pwm, 4);
    lp5811_read_regs(led, REG_AEP_STATUS0, aep, 2);
    ESP_LOGI(TAG, "%s: auto 0x%X, status 0x%02X, open 0x%X, short 0x%X, PWM W,B,G,R = %u,%u,%u,%u, "
             "units 0x%02X 0x%02X", what, config3 & 0x0F, status, lod & 0x0F, lsd & 0x0F,
             pwm[0], pwm[1], pwm[2], pwm[3], aep[0], aep[1]);
}
