// lp5814_led_driver.h - TI LP5814 4-channel LED driver (port of lp5814_ledDriver.py).
//
// Source: TI LP5814 datasheet SNVSCQ0A, sections 7.3.4, 7.5 and 7.6.
//
// * Fixed 7-bit I2C address 0x2C; 8-bit register addresses.
// * One pattern and one engine are assigned to each output.
// * "times" arguments are four LP5814 timing CODES (0..15), not milliseconds.
//   LP5814_TIME_MS[code] gives the length in ms.
//   Stages: rise, hold high, fall, hold low.
// * Pattern repeat_times: 0 skips slopes, 1 plays once, 2 twice, 15 forever.
// * Physical wiring: OUT0=W, OUT1=B, OUT2=G, OUT3=R.
//   Colours passed to this driver are always in {R, G, B, W} order.
//
// Example:
//     lp5814_init_auto(&led, 255, true);
//     lp5814_led_all_breathing(&led, (uint8_t[4]){0, 128, 0, 0},
//                              (uint8_t[4]){13, 0, 13, 0}, LP5814_REPEAT_FOREVER);
//     lp5814_start_cmd(&led);   // 4 second rise, 4 second fall, forever
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#define LP5814_DEFAULT_ADDR      0x2C
#define LP5814_REPEAT_FOREVER    15
#define LP5814_PEAK_CURRENT_MAX  255   // Scales the 25.5 mA full-scale current.

// Timing code -> milliseconds (LP5814 table).
extern const uint16_t LP5814_TIME_MS[16];

typedef struct {
    i2c_master_dev_handle_t dev;
    uint8_t current_pwm[4];   // Last manual PWM written, physical OUT0..3 (W,B,G,R).
    bool breathing;           // lp5814_breath() is what is loaded.
} lp5814_t;

// Add the chip to an I2C bus. Does not talk to it yet.
esp_err_t lp5814_create(lp5814_t *led, i2c_master_bus_handle_t bus, uint8_t addr);

// ---- Registers and commands ----
esp_err_t lp5814_write_reg(lp5814_t *led, uint8_t reg, uint8_t value);
esp_err_t lp5814_read_reg(lp5814_t *led, uint8_t reg, uint8_t *value);
bool      lp5814_ping(lp5814_t *led);        // Communication check, not chip identity.
esp_err_t lp5814_update_cmd(lp5814_t *led);
esp_err_t lp5814_start_cmd(lp5814_t *led);
esp_err_t lp5814_stop_cmd(lp5814_t *led);    // Waits (max 100 ms) for the engines to stop.
esp_err_t lp5814_shutdown(lp5814_t *led);    // Stop and disable until initialized again.
esp_err_t lp5814_pause_cmd(lp5814_t *led);
esp_err_t lp5814_continue_cmd(lp5814_t *led);
esp_err_t lp5814_reset(lp5814_t *led);

// ---- Initialization ----
// Initialize stopped, with blank animations. peak_current scales 25.5 mA.
esp_err_t lp5814_init_auto(lp5814_t *led, uint8_t peak_current, bool exponential);
// Manual mode: the outputs show the manual PWM values (lp5814_set_rgbw).
// fade_code (a timing code, 0 = none) makes every PWM change fade over that
// time in hardware, e.g. 12 = 2 s.
esp_err_t lp5814_init_manual(lp5814_t *led, uint8_t peak_current, uint8_t initial_pwm,
                             bool exponential, uint8_t fade_code);

// ---- Manual mode ----
esp_err_t lp5814_set_pwm(lp5814_t *led, uint8_t led_num, uint8_t value);
esp_err_t lp5814_set_rgbw(lp5814_t *led, const uint8_t rgbw[4]);

// ---- Animation engine ----
esp_err_t lp5814_aeu_pause_time_set(lp5814_t *led, uint8_t led_num, uint8_t pause_time_start,
                                    uint8_t pause_time_end, uint8_t playback_times);
esp_err_t lp5814_aeu_set(lp5814_t *led, uint8_t led_num, const uint8_t pwm[5],
                         const uint8_t times[4], uint8_t pt);
// Configure one output; call lp5814_start_cmd() afterwards.
esp_err_t lp5814_led_dot_breathing(lp5814_t *led, uint8_t led_num, uint8_t gs_start,
                                   uint8_t gs_end, const uint8_t times[4],
                                   uint8_t repeat_times);
// Configure all outputs from {R, G, B, W}; call lp5814_start_cmd() afterwards.
// Each channel breathes between 0 and its value.
esp_err_t lp5814_led_all_breathing(lp5814_t *led, const uint8_t rgbw[4],
                                   const uint8_t times[4], uint8_t repeat_times);

// Same, but each channel breathes between floor_percent of its value and its
// value, so it never fades fully out. With only 256 PWM levels the last few
// steps before off are large jumps (1 -> 2 doubles the light), which shows as
// stepping/flicker in a slow fade; a small floor skips them.
esp_err_t lp5814_led_all_breathing_floor(lp5814_t *led, const uint8_t rgbw[4],
                                         const uint8_t times[4], uint8_t repeat_times,
                                         uint8_t floor_percent);

// Any four-segment shape: the pattern moves through five levels, given in
// percent (0..100) between floor_percent and each channel's value, taking
// times[i] (timing codes) from level i to level i+1. For example 4-7-8
// breathing is levels {0, 100, 100, 100, 0} with codes {13, 14, 11, 15}:
// rise 4 s, hold 6 s + 1 s, fall 8 s.
esp_err_t lp5814_led_all_shape(lp5814_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                               const uint8_t times[4], uint8_t repeat_times,
                               uint8_t floor_percent);

// A breath repeated forever, shaped like a real one (see led_curve.h): up to
// 16 slopes chained on engine 0, colour from DC current (peak_current x
// rgbw / 255). Call after lp5814_init_auto(.., exponential = false), then start.
esp_err_t lp5814_breath(lp5814_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                        const uint16_t times_ms[4], uint8_t peak_current, uint8_t floor_percent);

// Start the loaded breath again from its beginning (the START command; not
// measured on the LP5814: if it ignores START while playing, the breath just
// carries on). Does nothing unless a breath is what the chip is playing.
esp_err_t lp5814_breath_restart(lp5814_t *led);

// How long each of the four steps of lp5814_breath() really takes.
void lp5814_breath_step_ms(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                           uint32_t step_ms[4]);

// ---- Ready-made animations (each starts the engine) ----
esp_err_t lp5814_success_animation(lp5814_t *led);
esp_err_t lp5814_connected_animation(lp5814_t *led);
esp_err_t lp5814_blink_animation(lp5814_t *led, const uint8_t rgbw[4]);
esp_err_t lp5814_fail_animation(lp5814_t *led);
esp_err_t lp5814_loading_animation(lp5814_t *led);
esp_err_t lp5814_broken_animation(lp5814_t *led);
