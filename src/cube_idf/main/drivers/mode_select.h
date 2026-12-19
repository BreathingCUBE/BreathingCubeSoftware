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
// Lift to choose (LIFT_SELECT_ENABLED): a session starts at once with the
// double drop. For LIFT_WATCH_MS after that, lifting the cube off the table
// lets finger taps count: the first one pauses the session and shows the
// next mode, each further one moves on again, and tapping the cube on the
// table twice (cube_app.c) confirms the mode and starts the session in it.
// Left standing on the table without that for LIFT_CHOSEN_IDLE_MS, the mode
// shown stays selected and nothing starts. Put down with no finger tap,
// nothing was chosen: watching goes on, and a tap on the table counts as
// usual (holding the cube to double tap it, to stop, looks like a lift).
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
    MODE_SELECT_WATCHING,  // A session just started: lifting the cube opens selection in the hand.
} mode_select_state_t;

typedef enum {
    MODE_SELECT_NONE,
    MODE_SELECT_OPENED,      // Armed: a finger tap -> selection opens on the next mode.
    MODE_SELECT_NEXT,        // Selecting: a finger tap -> the next mode.
    MODE_SELECT_ENDED,       // Selecting: no tap for a while (lift to choose: left on the table) -> the mode shown is selected.
    MODE_SELECT_DISARMED,    // Armed: no finger tap in time.
    MODE_SELECT_TAP_IGNORED, // A finger tap, but the cube was not upright or not calm.
    MODE_SELECT_LIFTED,      // Watching: the cube was lifted -> selection opens in the hand.
    MODE_SELECT_WATCH_OVER,  // Watching, or lifted with no tap: nothing chosen in time (the session just goes on).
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

    // Lift to choose.
    bool in_hand;                // Selecting with the cube lifted (no upright rule; put down = confirm).
    bool changed;                // In the hand: a finger tap has moved to another mode.
    int64_t watch_started_ms;    // When watching began (the session start).
    int64_t settle_until_ms;     // Watching: the start's own landing still rings until then.
    int64_t moving_since_ms;     // Watching: off the table since (-1 = on it).
    int64_t landed_ms;           // In the hand: the last landing on the table (-1 = none).
    int64_t calm_since_ms;       // In the hand: upright and still since (-1 = not).
} mode_select_t;

void mode_select_init(mode_select_t *m);
// A first drop between sessions: a finger tap may follow.
void mode_select_arm(mode_select_t *m, int64_t now_ms);
void mode_select_end(mode_select_t *m);
// A session just started: watch for the cube being lifted.
void mode_select_watch_lift(mode_select_t *m, int64_t now_ms, int64_t landing_ms);
// In the hand, after a finger tap: the cube landed on the table (a drop).
void mode_select_landed(mode_select_t *m, int64_t now_ms);
// In the hand, no finger tap yet: the cube is back on the table; watch again.
void mode_select_put_back(mode_select_t *m, int64_t now_ms);

static inline bool mode_select_active(const mode_select_t *m)
{
    return m->state != MODE_SELECT_OFF;
}

static inline bool mode_select_selecting(const mode_select_t *m)
{
    return m->state == MODE_SELECT_SELECTING;
}

static inline bool mode_select_in_hand(const mode_select_t *m)
{
    return m->state == MODE_SELECT_SELECTING && m->in_hand;
}

// Taps (or the hand) are being used for selection: not just watching.
static inline bool mode_select_busy(const mode_select_t *m)
{
    return m->state == MODE_SELECT_ARMED || m->state == MODE_SELECT_SELECTING;
}

// One reading per loop pass, in mg. report: a tap report came since the last
// pass (any kind). finger_tap: it may be a finger tap (not a drop, not a
// landing's ringing).
mode_select_event_t mode_select_update(mode_select_t *m, int64_t now_ms, const float a_mg[3], bool report,
                                       bool finger_tap);

const char *mode_select_event_name(mode_select_event_t event);
