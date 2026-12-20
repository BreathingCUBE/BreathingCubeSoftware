// lp5811_led_driver.h - TI LP5811 4-channel RGBW LED driver with boost (PCB R4).
//
// Sources: TI LP5811 datasheet SNVSCC4D and register map SNVU925; Parry's
// MicroPython driver src/cube/drivers/lp5811_ledDriver.py.
//
// * I2C: the first address byte carries the 5-bit chip address and register
//   bits 9..8, so the 7-bit bus address is (chip << 2) | (reg >> 8). The
//   LP5811C (chip 0x16) answers at 0x58 for registers 0x000-0x0FF and at
//   0x5B for the status registers 0x300-0x3FF.
// * Every output runs from its own animation engine (autonomous mode) all
//   the time. Unlike the LP5814, the chip cannot fade in manual mode, so a
//   steady light is a ramp (AEU1, played once) followed by a hold (AEU2,
//   forever): lp5811_glow().
// * Times are in milliseconds. The chip has 16 steps (LP5811_TIME_MS, 0.09 s
//   to 8.05 s); the nearest one is used, and lp5811_step_ms() says which.
// * Physical wiring: OUT0=W, OUT1=B, OUT2=G, OUT3=R. Colours passed to this
//   driver are always in {R, G, B, W} order.
// * Exponential curve: the chip then steps through a 64-level table (measured
//   on R4, LP5811_EXP_STEPS). Colours and levels given to this driver always
//   mean linear brightness; with the curve on, the driver picks the PWM code
//   whose output is nearest, so a colour looks the same on either curve.
//
// Example (4 s in, 4 s out, forever):
//     lp5811_init(&led, LP5811_PEAK_CURRENT_MAX, false);
//     lp5811_shape(&led, (uint8_t[4]){0, 128, 0, 0}, (uint8_t[5]){0, 100, 0, 0, 0},
//                  (uint16_t[4]){4000, 4000, 0, 0}, LP5811_REPEAT_FOREVER, 0);
//     lp5811_start_cmd(&led);
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#define LP5811_CHIP_ADDR_A       0x14   // LP5811A: chip address 1 0 1 0 0 (I2C 0x50..0x53).
#define LP5811_CHIP_ADDR_C       0x16   // LP5811C: chip address 1 0 1 1 0 (I2C 0x58..0x5B).
#define LP5811_REPEAT_FOREVER    15
#define LP5811_PEAK_CURRENT_MAX  255    // Scales the 25.5 mA full-scale current.

// Timing step -> milliseconds (datasheet Table 7-3).
extern const uint16_t LP5811_TIME_MS[16];
// Exponential curve: output for PWM codes 4k..4k+3 (measured 2026-12-16).
extern const uint8_t LP5811_EXP_STEPS[64];

// The step nearest to `ms` (0 only for 0 ms), and that step's real length.
uint8_t  lp5811_time_code(uint32_t ms);
uint32_t lp5811_step_ms(uint32_t ms);

typedef struct {
    i2c_master_dev_handle_t page[4];  // One bus address per register page (bits 9..8).
    uint8_t boost_code;               // Dev_Config_0 boost_vout (3.0 V + 0.1 V per step).
    bool range_51ma;                  // Dev_Config_0 max_current: 51 mA (else 25.5 mA) full scale.
    uint8_t dc_full;                  // DC code for the chosen LED current.
    bool ready;                       // Enabled and configured; cleared by stop/shutdown.
    bool exponential;                 // Curve the chip was last configured with.
    uint8_t peak_current;
    bool glowing;                     // A steady light (lp5811_glow) is showing.
    uint8_t level[4];                 // Its PWM codes, physical OUT0..3 (W, B, G, R).
    uint32_t fade_ms;                 // How long lp5811_glow() fades.
    bool breathing;                   // lp5811_breath() is what is loaded.
    int en_pin;                       // GPIO on the chip's EN pin (-1 = none): low = powered off.
    bool powered;                     // EN is high.
    int64_t dark_at_ms;               // When the outputs are (or will be) dark; -1 = lit for now.
} lp5811_t;

// Which LP5811 version (A..D, chip address 0x14..0x17) answers on the bus.
// Sets *chip_addr and returns ESP_OK, or ESP_ERR_NOT_FOUND (EN low, unpowered).
esp_err_t lp5811_find(i2c_master_bus_handle_t bus, uint8_t *chip_addr);

// Add the chip to an I2C bus. Does not talk to it yet. boost_mv: the boost
// setpoint, 3000..5500 mV; above it the input passes straight through.
// current_ua: each LED's current at full brightness, up to 51000 uA.
esp_err_t lp5811_create(lp5811_t *led, i2c_master_bus_handle_t bus, uint8_t chip_addr,
                        uint32_t boost_mv, uint32_t current_ua);

// ---- Registers and commands ----
esp_err_t lp5811_write_reg(lp5811_t *led, uint16_t reg, uint8_t value);
// Consecutive registers in one transfer (the chip auto-increments).
esp_err_t lp5811_write_regs(lp5811_t *led, uint16_t reg, const uint8_t *values, size_t count);
esp_err_t lp5811_read_regs(lp5811_t *led, uint16_t reg, uint8_t *values, size_t count);
bool      lp5811_ping(lp5811_t *led);         // Communication check, not chip identity.
esp_err_t lp5811_start_cmd(lp5811_t *led);    // Start (or restart) the animations as set.
esp_err_t lp5811_stop_cmd(lp5811_t *led);     // All outputs off at once.
esp_err_t lp5811_shutdown(lp5811_t *led);     // Stop and disable (lowest power) until used again.

// ---- Power (EN pin) ----
// The GPIO driving EN (already configured as an output and high). With it,
// lp5811_init() powers the chip up when needed and lp5811_power_off() cuts it.
void      lp5811_set_enable_pin(lp5811_t *led, int gpio);
// Stop and pull EN low: the chip draws next to nothing; settings are lost.
esp_err_t lp5811_power_off(lp5811_t *led);
// Call often: powers the chip off once its outputs have been dark a moment
// (after a stop, a blink or a fade to black). Returns true if it did.
bool      lp5811_power_save(lp5811_t *led);

// ---- Animations ----
// Enable and configure the chip: stopped, every output in autonomous mode.
// peak_current scales the LED current set in lp5811_create (255 = all of it);
// exponential picks the dimming curve.
esp_err_t lp5811_init(lp5811_t *led, uint8_t peak_current, bool exponential);

// Any four-step shape on every output: the light moves through five levels,
// in percent (0..100) between floor_percent and each channel's value, taking
// times_ms[i] from level i to level i+1 (0 = skip the step). Repeats
// repeat_times (1..14, LP5811_REPEAT_FOREVER). Call lp5811_start_cmd() after.
esp_err_t lp5811_shape(lp5811_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                       const uint16_t times_ms[4], uint8_t repeat_times, uint8_t floor_percent);

// A breath shaped like a real one (see led_curve.h), played `repeat_times`
// (LP5811_REPEAT_FOREVER = forever): up to 12 slopes, colour from each
// output's current. Call after lp5811_init(.., exponential = false), then
// start. Played once, it holds its last level when it ends.
esp_err_t lp5811_breath(lp5811_t *led, const uint8_t rgbw[4], const uint8_t levels[5],
                        const uint16_t times_ms[4], uint8_t floor_percent, uint8_t repeat_times);

// Start the loaded breath again from its beginning, now (measured: a start
// while it plays restarts it cleanly, no gap). Does nothing unless a breath is
// what the chip is playing, so it never replays a blink.
esp_err_t lp5811_breath_restart(lp5811_t *led);

// How long each of the four steps of lp5811_breath() really takes.
void lp5811_breath_step_ms(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                           uint32_t step_ms[4]);

// A steady light: lp5811_glow_begin() starts from dark (configuring the chip),
// then each lp5811_glow() fades from what is showing to `rgbw` over fade_ms
// and holds it.
esp_err_t lp5811_glow_begin(lp5811_t *led, uint8_t peak_current, bool exponential,
                            uint32_t fade_ms);
esp_err_t lp5811_glow(lp5811_t *led, const uint8_t rgbw[4]);

// One quick pulse in `rgbw` (about 0.6 s), starting at once.
esp_err_t lp5811_blink(lp5811_t *led, const uint8_t rgbw[4]);

// Log the chip's state (mode, faults, PWM now): for bring-up.
void lp5811_log_state(lp5811_t *led, const char *what);
