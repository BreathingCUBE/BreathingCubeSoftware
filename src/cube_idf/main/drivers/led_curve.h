// led_curve.h - breath-shaped light from straight LED-chip slopes.
//
// Both LED chips (LP5811 on R4, LP5814 on R3) fade between PWM levels with
// straight slopes whose lengths come from a 16-entry timing table, and can
// chain several. A breath's rise or fall is split into up to 6 such slopes
// (lengths that add up as close as possible to the step's time) whose end
// points lie on the breath curve:
//   - Lung volume follows a smooth wave: slow at both ends, fastest in the
//     middle (v = (1 - cos(pi t)) / 2), so a rise eases into the hold at the
//     top instead of rushing into it, and a fall settles gently.
//   - The light shows that volume evenly to the eye: perceived lightness
//     P = floor_P + (1 - floor_P) v, brightness (PWM) = P^2.2.
//   - The bottom is a soft glow (floor_percent of full brightness), not dark:
//     the dimmest PWM levels (1, 2, 3: +100 %, +50 %, ...) are what flicker.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define LED_CURVE_MAX_SEGMENTS 16
#define LED_CURVE_RAMP_MAX     6       // Slopes per rise or fall.

typedef struct {
    uint8_t count;                                 // Slopes used.
    uint8_t code[LED_CURVE_MAX_SEGMENTS];          // Each slope's timing code.
    float level[LED_CURVE_MAX_SEGMENTS + 1];       // Brightness 0..1 of full at each point.
    uint32_t step_ms[4];                           // How long each step really takes.
} led_curve_t;

// levels: 5 points in percent of the breath (0 = empty, 100 = full);
// times_ms: the 4 steps; floor_percent: brightness at empty, percent of full;
// table: the chip's 16 slope times in ms (code 0 = none); max_segments: the
// slopes the chip can chain. timing_only: just fill step_ms (cheap).
void led_curve_plan(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                    const uint16_t table[16], int max_segments, bool timing_only, led_curve_t *plan);
