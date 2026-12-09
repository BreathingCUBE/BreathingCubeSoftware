// mode_select.c - see mode_select.h.
#include "mode_select.h"

#include <math.h>
#include <stddef.h>

#include "cube_config.h"

// ---- Finger taps (lift-and-place, measured there) ----
// One tap gives 1-3 reports up to 30 ms apart; shaking or rattling gives a
// stream 31-150 ms apart; deliberate taps came 320 ms or more apart. A tap
// counts once nothing else came for TAP_CONFIRM_MS, and only if the cube was
// calm just before it (lift-and-place: taps 39-64 mg, jolts while shaking
// 290-1165 mg; 2026-12-09: taps in a wobbling hand 57-221 mg).
#define TAP_ECHO_MS          30
#define TAP_CONFIRM_MS       50
#define TAP_STREAM_MS        150
#define TAP_QUIET_MS         250
#define TAP_CALM_MG          250.0f
#define PRE_TAP_FROM         12     // The tilt before a tap: readings 12..3 back.

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static float vec_len(const float v[3])
{
    return sqrtf(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

// Tilt from upright (IMU_UP_AXIS_SIGN along Z), degrees.
static float tilt_from_up_deg(const float a[3])
{
    const float len = vec_len(a);
    if (len <= 0.0f) {
        return 180.0f;
    }
    float c = a[2] * IMU_UP_AXIS_SIGN / len;
    c = c > 1.0f ? 1.0f : (c < -1.0f ? -1.0f : c);
    return acosf(c) * 180.0f / (float)M_PI;
}

// The k-th reading in the window, 0 = oldest.
static const float *window_at(const mode_select_t *m, int k)
{
    return m->window[(m->head - m->count + k + 2 * MODE_SELECT_WINDOW) % MODE_SELECT_WINDOW];
}

static void window_push(mode_select_t *m, const float a[3])
{
    for (int i = 0; i < 3; i++) {
        m->window[m->head][i] = a[i];
    }
    m->head = (m->head + 1) % MODE_SELECT_WINDOW;
    if (m->count < MODE_SELECT_WINDOW) {
        m->count++;
    }
}

// Mean of window readings first..last-1 (0 = oldest).
static void window_mean(const mode_select_t *m, int first, int last, float out[3])
{
    out[0] = out[1] = out[2] = 0.0f;
    const int n = last - first;
    if (n <= 0) {
        return;
    }
    for (int k = first; k < last; k++) {
        const float *s = window_at(m, k);
        for (int i = 0; i < 3; i++) {
            out[i] += s[i] / n;
        }
    }
}

// Largest per-axis standard deviation over the window (mg); large while the
// window is too short to tell.
static float window_shake(const mode_select_t *m)
{
    if (m->count < MODE_SELECT_WINDOW / 2) {
        return 999.0f;
    }
    float mean[3];
    window_mean(m, 0, m->count, mean);
    float worst = 0.0f;
    for (int i = 0; i < 3; i++) {
        float sum = 0.0f;
        for (int k = 0; k < m->count; k++) {
            const float d = window_at(m, k)[i] - mean[i];
            sum += d * d;
        }
        const float sd = sqrtf(sum / m->count);
        worst = sd > worst ? sd : worst;
    }
    return worst;
}

void mode_select_init(mode_select_t *m)
{
    *m = (mode_select_t){.state = MODE_SELECT_OFF};
}

void mode_select_arm(mode_select_t *m, int64_t now)
{
    m->state = MODE_SELECT_ARMED;
    m->since_ms = now;
    m->count = 0;
    m->head = 0;
    m->last_report_ms = now;
    m->pending_tap_ms = -1;
    m->stream_until_ms = -1;
    m->last_activity_ms = now;
    m->shake_mg = 999.0f;
    m->tilt_deg = 0.0f;
}

void mode_select_end(mode_select_t *m)
{
    m->state = MODE_SELECT_OFF;
}

mode_select_event_t mode_select_update(mode_select_t *m, int64_t now, const float a[3], bool report,
                                       bool finger_tap)
{
    if (m->state == MODE_SELECT_OFF) {
        return MODE_SELECT_NONE;
    }

    // The cube's tilt just before this reading (for a tap: before the tap;
    // the loop waits for the tap's readings, so the window holds none of it).
    bool have_pre = false;
    float pre[3];
    if (m->count >= 4) {
        const int first = m->count > PRE_TAP_FROM ? m->count - PRE_TAP_FROM : 0;
        window_mean(m, first, m->count - 2, pre);
        have_pre = true;
    }
    const float shake_before = m->shake_mg;
    window_push(m, a);
    m->shake_mg = window_shake(m);
    float mean[3];
    window_mean(m, 0, m->count, mean);
    m->tilt_deg = tilt_from_up_deg(mean);

    const int64_t since_report = now - m->last_report_ms;
    if (report) {
        m->last_report_ms = now;
        if (since_report <= TAP_ECHO_MS) {
            // The same tap (or knock), reported twice.
        } else if (since_report <= TAP_STREAM_MS || m->pending_tap_ms >= 0 || now < m->stream_until_ms) {
            m->pending_tap_ms = -1;   // Another report too soon: shaking or rattling.
            m->stream_until_ms = now + TAP_QUIET_MS;
        } else if (finger_tap) {
            m->pending_tap_ms = now;
            m->tap_tilt_deg = have_pre ? tilt_from_up_deg(pre) : 99.0f;
            m->tap_shake_mg = shake_before;
        }
    }

    if (m->pending_tap_ms >= 0 && now - m->pending_tap_ms >= TAP_CONFIRM_MS) {
        m->pending_tap_ms = -1;
        // Only on a cube standing upright on the table, not jolted around.
        if (m->tap_tilt_deg > MODE_TAP_UPRIGHT_MAX_DEG || m->tap_shake_mg >= TAP_CALM_MG) {
            return MODE_SELECT_TAP_IGNORED;
        }
        m->last_activity_ms = now;
        if (m->state == MODE_SELECT_ARMED) {
            m->state = MODE_SELECT_SELECTING;
            m->since_ms = now;
            return MODE_SELECT_OPENED;
        }
        return MODE_SELECT_NEXT;
    }

    if (m->pending_tap_ms < 0 && now - m->last_activity_ms >= MODE_SELECT_IDLE_MS) {
        const bool was_selecting = m->state == MODE_SELECT_SELECTING;
        m->state = MODE_SELECT_OFF;
        return was_selecting ? MODE_SELECT_ENDED : MODE_SELECT_DISARMED;
    }
    return MODE_SELECT_NONE;
}

const char *mode_select_event_name(mode_select_event_t event)
{
    switch (event) {
    case MODE_SELECT_NONE:        return "none";
    case MODE_SELECT_OPENED:      return "finger tap, selection open";
    case MODE_SELECT_NEXT:        return "next mode";
    case MODE_SELECT_ENDED:       return "no tap, mode selected";
    case MODE_SELECT_DISARMED:    return "no finger tap after the drop";
    case MODE_SELECT_TAP_IGNORED: return "finger tap ignored";
    }
    return "?";
}
