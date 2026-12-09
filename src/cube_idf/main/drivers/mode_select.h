// mode_select.h - choosing a mode with finger taps on the cube (double-drop style).
//
// Between sessions, tap the cube down on the table once (a first drop; it
// blinks in the active mode's colour) and leave it there. A finger tap on it
// within MODE_SELECT_IDLE_MS, while it stands upright (MODE_TAP_UPRIGHT_MAX_DEG),
// opens mode selection on the next mode, glowing in its colour; each further
// finger tap moves on again. MODE_SELECT_IDLE_MS without a tap, or tapping
// the cube on the table, selects the mode shown (nothing starts). Tapping it
// on the table twice (a double drop) starts or stops a session as always.
//
// Pure logic, like the drop test: cube_app.c feeds one accelerometer reading
// per loop pass, says whether a tap report came, and acts on the events.
// The finger-tap rules come from the lift-and-place gestures
// (feature/lift-and-place, drivers/gesture.c), measured on this cube.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define MODE_SELECT_WINDOW  20   // Readings in the shakiness window (~0.2 s at the loop rate).

typedef enum {
    MODE_SELECT_OFF,       // Not in use.
    MODE_SELECT_ARMED,     // After a first drop: a finger tap opens selection.
    MODE_SELECT_SELECTING, // Each finger tap moves to the next mode.
} mode_select_state_t;

typedef enum {
    MODE_SELECT_NONE,
    MODE_SELECT_OPENED,      // Armed: a finger tap -> selection opens on the next mode.
    MODE_SELECT_NEXT,        // Selecting: a finger tap -> the next mode.
    MODE_SELECT_ENDED,       // Selecting: no tap for a while -> the mode shown is selected.
    MODE_SELECT_DISARMED,    // Armed: no finger tap in time.
    MODE_SELECT_TAP_IGNORED, // A finger tap, but the cube was not upright or not calm.
} mode_select_event_t;

typedef struct {
    mode_select_state_t state;
    int64_t since_ms;            // When this state began.

    float window[MODE_SELECT_WINDOW][3];   // mg
    int head, count;

    int64_t last_report_ms;      // Any tap report (taps, landings, ringing).
    int64_t pending_tap_ms;      // A finger tap waiting to be confirmed (-1 = none).
    int64_t stream_until_ms;     // Reports in a stream: shaking, not tapping.
    int64_t last_activity_ms;

    // The last finger tap (for the log): its tilt from upright just before
    // it, and how shaky the cube was then.
    float tap_tilt_deg, tap_shake_mg;

    // For the trace: shakiness and tilt from upright over the window.
    float shake_mg, tilt_deg;
} mode_select_t;

void mode_select_init(mode_select_t *m);
// A first drop between sessions: a finger tap may follow.
void mode_select_arm(mode_select_t *m, int64_t now_ms);
void mode_select_end(mode_select_t *m);

static inline bool mode_select_active(const mode_select_t *m)
{
    return m->state != MODE_SELECT_OFF;
}

static inline bool mode_select_selecting(const mode_select_t *m)
{
    return m->state == MODE_SELECT_SELECTING;
}

// One reading per loop pass, in mg. report: a tap report came since the last
// pass (any kind). finger_tap: it may be a finger tap (not a drop, not a
// landing's ringing).
mode_select_event_t mode_select_update(mode_select_t *m, int64_t now_ms, const float a_mg[3], bool report,
                                       bool finger_tap);

const char *mode_select_event_name(mode_select_event_t event);
