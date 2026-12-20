// led_curve.c - see led_curve.h.
#include "led_curve.h"

#include <math.h>
#include <string.h>

#define PI_F         3.14159265f
#define DISPLAY_GAMMA 2.2f

// n timing codes (1..LED_CURVE_RAMP_MAX), sorted, that add up to about `ms`:
// the nearest sum, then the most even lengths. Returns the cost
// (8 x error + spread) and fills codes[].
static uint32_t split_time(const uint16_t *table, uint32_t ms, int n, uint8_t *codes)
{
    uint32_t best = UINT32_MAX;
    uint8_t c[LED_CURVE_RAMP_MAX];
    for (int i = 0; i < n; i++) {
        c[i] = 1;
    }
    while (true) {
        uint32_t sum = 0;
        for (int i = 0; i < n; i++) {
            sum += table[c[i]];
        }
        const uint32_t err = sum > ms ? sum - ms : ms - sum;
        const uint32_t cost = 8 * err + (table[c[n - 1]] - table[c[0]]);
        if (cost < best) {
            best = cost;
            memcpy(codes, c, (size_t)n);
        }
        // Next non-decreasing combination of codes 1..15.
        int i = n - 1;
        while (i >= 0 && c[i] == 15) {
            i--;
        }
        if (i < 0) {
            break;
        }
        c[i]++;
        for (int j = i + 1; j < n; j++) {
            c[j] = c[i];
        }
    }
    return best;
}

// Next distinct ordering of c[0..n-1] (false after the last).
static bool next_order(uint8_t *c, int n)
{
    int i = n - 2;
    while (i >= 0 && c[i] >= c[i + 1]) {
        i--;
    }
    if (i < 0) {
        return false;
    }
    int j = n - 1;
    while (c[j] <= c[i]) {
        j--;
    }
    uint8_t t = c[i];
    c[i] = c[j];
    c[j] = t;
    for (int a = i + 1, b = n - 1; a < b; a++, b--) {
        t = c[a];
        c[a] = c[b];
        c[b] = t;
    }
    return true;
}

// Brightness (0..1) at fraction u of a ramp between breath levels va and vb.
static float breath_light(float va, float vb, float u, float floor_p)
{
    const float v = va + (vb - va) * 0.5f * (1.0f - cosf(PI_F * u));
    return powf(floor_p + (1.0f - floor_p) * v, DISPLAY_GAMMA);
}

// How far straight slopes of these lengths stray from the curve, in
// perceived lightness: the worst slope's middle.
static float ramp_error(const uint16_t *table, const uint8_t *c, int n, uint32_t total, float va,
                        float vb, float floor_p)
{
    float worst = 0.0f;
    uint32_t t0 = 0;
    for (int k = 0; k < n; k++) {
        const uint32_t t1 = t0 + table[c[k]];
        const float u0 = (float)t0 / total, u1 = (float)t1 / total;
        const float chord = 0.5f * (breath_light(va, vb, u0, floor_p) + breath_light(va, vb, u1, floor_p));
        const float exact = breath_light(va, vb, 0.5f * (u0 + u1), floor_p);
        const float err = fabsf(powf(chord, 1.0f / DISPLAY_GAMMA) - powf(exact, 1.0f / DISPLAY_GAMMA));
        if (err > worst) {
            worst = err;
        }
        t0 = t1;
    }
    return worst;
}

void led_curve_plan(const uint8_t levels[5], const uint16_t times_ms[4], uint8_t floor_percent,
                    const uint16_t table[16], int max_segments, bool timing_only, led_curve_t *plan)
{
    // The breathing sounds ask for the timing every breath, and a plan takes
    // about 18 ms: keep the last timing.
    static struct {
        bool valid;
        uint8_t levels[5], floor_percent;
        uint16_t times_ms[4];
        const uint16_t *table;
        int max_segments;
        uint32_t step_ms[4];
    } last;
    const bool same = last.valid && last.table == table && last.max_segments == max_segments &&
                      last.floor_percent == floor_percent && memcmp(last.levels, levels, 5) == 0 &&
                      memcmp(last.times_ms, times_ms, sizeof(last.times_ms)) == 0;
    if (timing_only && same) {
        memcpy(plan->step_ms, last.step_ms, sizeof(last.step_ms));
        return;
    }
    const float floor_p = powf(floor_percent / 100.0f, 1.0f / DISPLAY_GAMMA);

    // Holds take 1 or 2 slopes (whichever is closer in time); rises and falls
    // share what is left, up to LED_CURVE_RAMP_MAX each, about 1 per 150 ms.
    int n[4] = {0};
    int used = 0, ramps = 0;
    for (int i = 0; i < 4; i++) {
        if (times_ms[i] == 0) {
            continue;
        }
        if (levels[i + 1] == levels[i]) {
            uint8_t one[1], two[2];
            n[i] = split_time(table, times_ms[i], 2, two) < split_time(table, times_ms[i], 1, one) ? 2 : 1;
            used += n[i];
        } else {
            ramps++;
        }
    }
    int share = ramps ? (max_segments - used) / ramps : 0;
    if (share > LED_CURVE_RAMP_MAX) {
        share = LED_CURVE_RAMP_MAX;
    }
    if (share < 1) {
        share = 1;
    }
    for (int i = 0; i < 4; i++) {
        if (times_ms[i] != 0 && levels[i + 1] != levels[i]) {
            const int by_time = (int)(times_ms[i] / 150);
            n[i] = by_time < 1 ? 1 : by_time < share ? by_time : share;
        }
    }

    plan->count = 0;
    plan->level[0] = breath_light(levels[0] / 100.0f, levels[0] / 100.0f, 0.0f, floor_p);
    for (int i = 0; i < 4; i++) {
        plan->step_ms[i] = 0;
        if (n[i] == 0) {
            continue;
        }
        uint8_t codes[LED_CURVE_RAMP_MAX];
        split_time(table, times_ms[i], n[i], codes);
        uint32_t step = 0;
        for (int k = 0; k < n[i]; k++) {
            step += table[codes[k]];
        }
        plan->step_ms[i] = step;
        if (timing_only) {
            continue;
        }
        const float va = levels[i] / 100.0f, vb = levels[i + 1] / 100.0f;
        if (va != vb && n[i] > 1) {
            // The same lengths in the order that follows the curve best
            // (short slopes where it bends most).
            uint8_t order[LED_CURVE_RAMP_MAX];
            memcpy(order, codes, (size_t)n[i]);
            float best = ramp_error(table, order, n[i], step, va, vb, floor_p);
            while (next_order(order, n[i])) {
                const float err = ramp_error(table, order, n[i], step, va, vb, floor_p);
                if (err < best) {
                    best = err;
                    memcpy(codes, order, (size_t)n[i]);
                }
            }
        }
        uint32_t elapsed = 0;
        for (int k = 0; k < n[i]; k++) {
            elapsed += table[codes[k]];
            plan->code[plan->count] = codes[k];
            plan->level[++plan->count] = breath_light(va, vb, (float)elapsed / step, floor_p);
        }
    }
    last.valid = true;
    memcpy(last.levels, levels, 5);
    memcpy(last.times_ms, times_ms, sizeof(last.times_ms));
    last.floor_percent = floor_percent;
    last.table = table;
    last.max_segments = max_segments;
    memcpy(last.step_ms, plan->step_ms, sizeof(last.step_ms));
}
