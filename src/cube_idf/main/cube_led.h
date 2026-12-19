// cube_led.h - the LED driver of the board being built (BOARD_REVISION in
// cube_config.h), behind one set of calls for cube_app.c.
//
// Times are in milliseconds. Each chip has its own timing steps (LP5814: 1, 2,
// 4, 6, 8 s and 50 ms steps below 0.5 s; LP5811: 0.09 s to 8.05 s, combined
// into curves) and gets as close as it can; cube_led_step_durations() says
// how long each step of a shape really takes, so the breathing sounds can
// follow the light exactly.
//
// Colours are {R, G, B, W}. A "manual" light is a steady glow: init it once
// (from dark), then each cube_led_set_rgbw() fades to the new colour.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "cube_config.h"

#if BOARD_REVISION >= 4

#include "lp5811_led_driver.h"

#define CUBE_LED_CHIP "LP5811"
typedef lp5811_t cube_led_t;

static inline esp_err_t cube_led_create(cube_led_t *led, i2c_master_bus_handle_t bus)
{
    uint8_t chip = LP5811_I2C_CHIP;
    lp5811_find(bus, &chip);  // Whichever version is fitted; else the expected one.
    const esp_err_t err = lp5811_create(led, bus, chip, LP5811_BOOST_MV, LP5811_LED_CURRENT_UA);
    lp5811_set_enable_pin(led, PIN_LED_ENABLE);   // Powered off whenever the light is dark.
    return err;
}
static inline bool cube_led_ping(cube_led_t *led) { return lp5811_ping(led); }
static inline void cube_led_step_durations(const uint8_t levels[5], const uint16_t times_ms[4],
                                           uint32_t step_ms[4])
{
    lp5811_breath_step_ms(levels, times_ms, BREATHING_FLOOR_PERCENT, step_ms);
}

// Animation mode, stopped and blank: then cube_led_shape() and cube_led_start().
static inline esp_err_t cube_led_init_auto(cube_led_t *led, bool exponential)
{
    return lp5811_init(led, LP5811_PEAK_CURRENT_MAX, exponential);
}
// A breath repeated forever, shaped like a real one (see led_curve.h).
static inline esp_err_t cube_led_shape(cube_led_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                                       const uint16_t times_ms[4], uint8_t floor_percent)
{
    return lp5811_breath(led, rgbw, levels, times_ms, floor_percent, LP5811_REPEAT_FOREVER);
}
static inline esp_err_t cube_led_start(cube_led_t *led) { return lp5811_start_cmd(led); }
// The breath again from its beginning, if a breath is what is playing.
static inline esp_err_t cube_led_breath_restart(cube_led_t *led) { return lp5811_breath_restart(led); }
static inline esp_err_t cube_led_stop(cube_led_t *led) { return lp5811_stop_cmd(led); }
static inline esp_err_t cube_led_shutdown(cube_led_t *led) { return lp5811_shutdown(led); }

static inline esp_err_t cube_led_init_manual(cube_led_t *led, bool exponential, uint32_t fade_ms)
{
    return lp5811_glow_begin(led, LP5811_PEAK_CURRENT_MAX, exponential, fade_ms);
}
static inline esp_err_t cube_led_set_rgbw(cube_led_t *led, const uint8_t rgbw[4])
{
    return lp5811_glow(led, rgbw);
}
static inline esp_err_t cube_led_blink(cube_led_t *led, const uint8_t rgbw[4])
{
    return lp5811_blink(led, rgbw);
}
static inline void cube_led_log_state(cube_led_t *led, const char *what) { lp5811_log_state(led, what); }
// R4: cut the chip's power (EN) once the light has gone dark; the next light powers it up.
static inline bool cube_led_power_save(cube_led_t *led) { return lp5811_power_save(led); }
static inline esp_err_t cube_led_power_off(cube_led_t *led) { return lp5811_power_off(led); }

#else  // R3

#include "esp_log.h"
#include "lp5814_led_driver.h"

#define CUBE_LED_CHIP "LP5814"
typedef lp5814_t cube_led_t;

// The LP5814 timing code nearest to `ms` (0 only for 0 ms).
static inline uint8_t cube_led_code(uint32_t ms)
{
    if (ms == 0) {
        return 0;
    }
    uint8_t best = 1;
    for (uint8_t code = 2; code < 16; code++) {
        const int32_t d = (int32_t)LP5814_TIME_MS[code] - (int32_t)ms;
        const int32_t best_d = (int32_t)LP5814_TIME_MS[best] - (int32_t)ms;
        if ((d < 0 ? -d : d) < (best_d < 0 ? -best_d : best_d)) {
            best = code;
        }
    }
    return best;
}

static inline esp_err_t cube_led_create(cube_led_t *led, i2c_master_bus_handle_t bus)
{
    return lp5814_create(led, bus, LP5814_I2C_ADDR);
}
static inline bool cube_led_ping(cube_led_t *led) { return lp5814_ping(led); }
static inline void cube_led_step_durations(const uint8_t levels[5], const uint16_t times_ms[4],
                                           uint32_t step_ms[4])
{
    lp5814_breath_step_ms(levels, times_ms, BREATHING_FLOOR_PERCENT, step_ms);
}

static inline esp_err_t cube_led_init_auto(cube_led_t *led, bool exponential)
{
    return lp5814_init_auto(led, LP5814_PEAK_CURRENT_MAX, exponential);
}
static inline esp_err_t cube_led_shape(cube_led_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                                       const uint16_t times_ms[4], uint8_t floor_percent)
{
    return lp5814_breath(led, rgbw, levels, times_ms, LP5814_PEAK_CURRENT_MAX, floor_percent);
}
static inline esp_err_t cube_led_start(cube_led_t *led) { return lp5814_start_cmd(led); }
static inline esp_err_t cube_led_breath_restart(cube_led_t *led) { return lp5814_breath_restart(led); }
static inline esp_err_t cube_led_stop(cube_led_t *led) { return lp5814_stop_cmd(led); }
static inline esp_err_t cube_led_shutdown(cube_led_t *led) { return lp5814_shutdown(led); }

static inline esp_err_t cube_led_init_manual(cube_led_t *led, bool exponential, uint32_t fade_ms)
{
    return lp5814_init_manual(led, LP5814_PEAK_CURRENT_MAX, 0, exponential, cube_led_code(fade_ms));
}
static inline esp_err_t cube_led_set_rgbw(cube_led_t *led, const uint8_t rgbw[4])
{
    return lp5814_set_rgbw(led, rgbw);
}
static inline esp_err_t cube_led_blink(cube_led_t *led, const uint8_t rgbw[4])
{
    return lp5814_blink_animation(led, rgbw);
}
// AUTO_EN bits (low nibble of DEV_CONFIG3) and the manual PWM, W,B,G,R.
static inline void cube_led_log_state(cube_led_t *led, const char *what)
{
    uint8_t config3 = 0xEE, pwm[4] = {0};
    lp5814_read_reg(led, 0x04, &config3);
    for (int i = 0; i < 4; i++) {
        lp5814_read_reg(led, 0x18 + i, &pwm[i]);
    }
    ESP_LOGI("lp5814", "%s: DEV_CONFIG3=0x%02X (auto bits %s), PWM W,B,G,R = %u,%u,%u,%u", what,
             config3, (config3 & 0x0F) == 0 ? "off" : "ON", pwm[0], pwm[1], pwm[2], pwm[3]);
}
// R3 has no EN pin on the LED driver.
static inline bool cube_led_power_save(cube_led_t *led) { (void)led; return false; }
static inline esp_err_t cube_led_power_off(cube_led_t *led) { return lp5814_stop_cmd(led); }

#endif
