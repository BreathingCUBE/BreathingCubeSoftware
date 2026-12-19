// mode_select.c - see mode_select.h.
#include "mode_select.h"

#include <math.h>
#include <stddef.h>

#include "cube_config.h"

// ---- Finger taps (lift-and-place, measured there) ----
// One tap gives 1-3 reports up to 30 ms apart; shaking or rattling gives a
// stream 31-150 ms apart; deliberate taps came 320 ms or more apart. On the R4
// board (2026-12-17) the grip shifting while putting the cube down gave
// reports 175-200 ms apart, and deliberate taps came 430 ms or more apart. A tap
// counts once nothing else came for TAP_CONFIRM_MS, and only if the cube was
// calm just before it (lift-and-place: taps 39-64 mg, jolts while shaking
// 290-1165 mg; 2026-12-09: taps in a wobbling hand 57-221 mg).
#define TAP_ECHO_MS          30
#define TAP_CONFIRM_MS       50
#define TAP_STREAM_MS        250
#define TAP_QUIET_MS         250
#define TAP_CALM_MG          250.0f
#define PRE_TAP_FROM         12     // The tilt before a tap: readings 12..3 back.
// Watching for a lift: a finger tap on a cube already tilted this far is in
// the hand, so it is the lift and the first tap at once (R4, 2026-12-17: taps
// in the hand came 37-47 deg from upright; on the table it reads under 1).
#define TAP_IN_HAND_TILT_DEG 15.0f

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

static void start_state(mode_select_t *m, mode_select_state_t state, int64_t now)
{
    m->state = state;
    m->since_ms = now;
    m->in_hand = false;
    m->changed = false;
    m->watch_started_ms = now;
    m->moving_since_ms = -1;
    m->landed_ms = -1;
    m->calm_since_ms = -1;
    m->settle_until_ms = now;
    m->count = 0;
    m->head = 0;
    m->last_report_ms = now;
    m->pending_tap_ms = -1;
    m->stream_until_ms = -1;
    m->last_activity_ms = now;
    m->shake_mg = 999.0f;
    m->tilt_deg = 0.0f;
}

void mode_select_arm(mode_select_t *m, int64_t now)
{
    start_state(m, MODE_SELECT_ARMED, now);
}

void mode_select_watch_lift(mode_select_t *m, int64_t now, int64_t landing_ms)
{
    start_state(m, MODE_SELECT_WATCHING, now);
    // The start's landing rings for LIFT_SETTLE_MS after it landed; watching
    // starts after the start blink, usually well past that.
    m->settle_until_ms = landing_ms + LIFT_SETTLE_MS;
}

void mode_select_landed(mode_select_t *m, int64_t now)
{
    if (mode_select_in_hand(m)) {
        m->landed_ms = now;
    }
}

void mode_select_put_back(mode_select_t *m, int64_t now)
{
    m->state = MODE_SELECT_WATCHING;
    m->in_hand = false;
    m->since_ms = now;
    m->settle_until_ms = now + LIFT_SETTLE_MS;
    m->moving_since_ms = -1;
    m->calm_since_ms = -1;
    m->pending_tap_ms = -1;
}

// Watching: lifted once the cube is off the table: not standing still and
// upright (shaky over LIFT_REST_MG, or tilted LIFT_TILT_DEG from upright) for
// LIFT_MIN_MS without landing again. It stood upright on the table when the
// start's landing came, so no still moment is needed first: a cube picked
// straight back up (2026-12-13: it never got one, so the lift was missed)
// counts once the landing has stopped ringing (LIFT_SETTLE_MS; that jolt
// looked like a lift in the first double-drop try).
static mode_select_event_t lifted(mode_select_t *m, int64_t now)
{
    m->state = MODE_SELECT_SELECTING;
    m->in_hand = true;
    m->since_ms = now;
    m->last_activity_ms = now;
    m->pending_tap_ms = -1;
    // Picking it up jolts: no taps within LIFT_TAP_DELAY_MS of leaving the table.
    const int64_t left = m->moving_since_ms >= 0 ? m->moving_since_ms : now;
    m->stream_until_ms = left + LIFT_TAP_DELAY_MS;
    return MODE_SELECT_LIFTED;
}

static mode_select_event_t watch_lift(mode_select_t *m, int64_t now, bool report, bool finger_tap,
                                      float tilt_before, float shake_before)
{
    if (now - m->watch_started_ms >= LIFT_WATCH_MS) {
        m->state = MODE_SELECT_OFF;
        return MODE_SELECT_WATCH_OVER;
    }
    if (report && finger_tap && now >= m->settle_until_ms && tilt_before >= TAP_IN_HAND_TILT_DEG &&
        shake_before < TAP_CALM_MG) {
        // Tapped while clearly held: lifted, and this tap counts (confirmed
        // like any other, TAP_CONFIRM_MS on).
        lifted(m, now);
        m->stream_until_ms = -1;
        m->pending_tap_ms = now;
        m->tap_tilt_deg = tilt_before;
        m->tap_shake_mg = shake_before;
        return MODE_SELECT_LIFTED;
    }
    if (report) {
        m->moving_since_ms = -1;   // A landing or a knock on the table, not a lift.
        return MODE_SELECT_NONE;
    }
    if (now < m->settle_until_ms || m->count < MODE_SELECT_WINDOW) {
        return MODE_SELECT_NONE;   // Still ringing, or too few readings to tell.
    }
    const bool on_table = m->shake_mg < LIFT_REST_MG && m->tilt_deg < LIFT_TILT_DEG;
    if (on_table) {
        m->moving_since_ms = -1;
        return MODE_SELECT_NONE;
    }
    if (m->moving_since_ms < 0) {
        m->moving_since_ms = now;
    }
    if (now - m->moving_since_ms < LIFT_MIN_MS) {
        return MODE_SELECT_NONE;
    }
    return lifted(m, now);
}

// In the hand. No mode chosen: put back down (standing upright and still
// again, soon after a landing, PLACE_AFTER_LANDING_MS, or for PLACE_REST_MS
// without one) means watching goes on, and no finger tap for
// LIFT_HAND_IDLE_MS means nothing is being chosen. A mode chosen: the double
// tap that confirms it is cube_app.c's; standing on the table without one
// for LIFT_CHOSEN_IDLE_MS ends choosing (the mode stays selected).
static mode_select_event_t watch_place(mode_select_t *m, int64_t now)
{
    if (!m->changed && now - m->last_activity_ms >= LIFT_HAND_IDLE_MS) {
        m->state = MODE_SELECT_OFF;
        m->in_hand = false;
        return MODE_SELECT_WATCH_OVER;
    }
    const bool calm = m->shake_mg <= LIFT_REST_MG && m->tilt_deg <= PLACE_UPRIGHT_MAX_DEG;
    if (!calm) {
        m->calm_since_ms = -1;
        return MODE_SELECT_NONE;
    }
    if (m->calm_since_ms < 0) {
        m->calm_since_ms = now;
    }
    if (m->changed) {
        if (now - m->calm_since_ms < LIFT_CHOSEN_IDLE_MS || now - m->last_activity_ms < LIFT_CHOSEN_IDLE_MS) {
            return MODE_SELECT_NONE;
        }
        m->state = MODE_SELECT_OFF;
        m->in_hand = false;
        return MODE_SELECT_ENDED;
    }
    const bool landed = m->landed_ms >= 0 && now - m->landed_ms <= PLACE_LANDING_VALID_MS;
    const int64_t need = landed ? PLACE_AFTER_LANDING_MS : PLACE_REST_MS;
    if (now - m->calm_since_ms < need) {
        return MODE_SELECT_NONE;
    }
    mode_select_put_back(m, now);   // Set down without choosing: keep watching.
    return MODE_SELECT_NONE;
}

void mode_select_end(mode_select_t *m)
{
    m->state = MODE_SELECT_OFF;
    m->in_hand = false;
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

    if (m->state == MODE_SELECT_WATCHING) {
        if (report) {
            m->last_report_ms = now;
        }
        return watch_lift(m, now, report, finger_tap, have_pre ? tilt_from_up_deg(pre) : 0.0f, shake_before);
    }

    const int64_t since_report = now - m->last_report_ms;
    if (report) {
        m->last_report_ms = now;
        if (since_report <= TAP_ECHO_MS) {
            // The same tap (or knock), reported twice.
        } else if (since_report <= TAP_STREAM_MS || m->pending_tap_ms >= 0 || now < m->stream_until_ms) {
            m->pending_tap_ms = -1;   // Another report too soon: shaking or rattling.
            m->stream_until_ms = now + TAP_QUIET_MS;
        } else if (m->in_hand && m->landed_ms >= 0 && now - m->landed_ms <= DROP_WINDOW_MS) {
            // Set down to confirm (the first of the double drop): a knock on
            // the table now is not a finger tap (R4, 2026-12-17: one changed
            // the mode just before the confirming drop).
        } else if (finger_tap) {
            m->pending_tap_ms = now;
            m->tap_tilt_deg = have_pre ? tilt_from_up_deg(pre) : 99.0f;
            m->tap_shake_mg = shake_before;
        }
    }

    if (m->pending_tap_ms >= 0 && now - m->pending_tap_ms >= TAP_CONFIRM_MS) {
        m->pending_tap_ms = -1;
        // Only on a cube standing upright on the table (in the hand: any
        // way up), not jolted around.
        if ((!m->in_hand && m->tap_tilt_deg > MODE_TAP_UPRIGHT_MAX_DEG) || m->tap_shake_mg >= TAP_CALM_MG) {
            return MODE_SELECT_TAP_IGNORED;
        }
        m->last_activity_ms = now;
        m->calm_since_ms = -1;
        if (m->in_hand) {
            m->changed = true;
        }
        if (m->state == MODE_SELECT_ARMED) {
            m->state = MODE_SELECT_SELECTING;
            m->since_ms = now;
            return MODE_SELECT_OPENED;
        }
        return MODE_SELECT_NEXT;
    }

    if (m->in_hand) {
        return m->pending_tap_ms < 0 ? watch_place(m, now) : MODE_SELECT_NONE;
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
    case MODE_SELECT_LIFTED:      return "lifted, selection open in the hand";
    case MODE_SELECT_WATCH_OVER:  return "not lifted, session goes on";
    }
    return "?";
}
