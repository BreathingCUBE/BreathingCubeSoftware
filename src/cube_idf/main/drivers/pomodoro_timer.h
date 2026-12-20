// pomodoro_timer.h - session timer (port of drivers/pomodoroTimer.py).
//
// Driven by ticks_ms(), which keeps counting through light sleep, so the
// timer stays accurate when the main loop light-sleeps between passes.
//
// Features:
// - Set session time (counts UP)
// - Start / pause / reset
// - Add time dynamically
// - Session complete callback
// - Reminder timer (programmable, repeating or one-shot)
#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef void (*pomodoro_callback_t)(void);

typedef struct {
    // ---- Callbacks (run from pomodoro_process(), in main-loop context) ----
    pomodoro_callback_t on_session_complete;
    pomodoro_callback_t on_reminder;

    // ---- Session timer state ----
    int64_t set_time_ms;
    int64_t session_elapsed_ms;
    bool session_running;
    bool session_done;
    int64_t session_base_ms;      // Elapsed time banked before the current run.
    int64_t session_started_ms;   // ticks_ms() when the current run started.

    // ---- Reminder timer state ----
    int64_t reminder_interval_ms; // 0 = no reminder.
    int64_t reminder_elapsed_ms;
    bool reminder_enabled;
    bool reminder_repeat;
    int64_t reminder_started_ms;
} pomodoro_timer_t;

void pomodoro_init(pomodoro_timer_t *timer, pomodoro_callback_t on_session_complete,
                   pomodoro_callback_t on_reminder);

// ---- Session control ----
void pomodoro_set_time(pomodoro_timer_t *timer, int64_t seconds);  // Session length.
bool pomodoro_start(pomodoro_timer_t *timer);   // Start or resume. false if no time set.
void pomodoro_pause(pomodoro_timer_t *timer);
void pomodoro_reset(pomodoro_timer_t *timer);
void pomodoro_add_time(pomodoro_timer_t *timer, int64_t seconds);
// After the session completed: keep counting elapsed time (session_done stays
// true, so the completion callback does not fire again). For "continue after timer".
void pomodoro_keep_counting(pomodoro_timer_t *timer);

// Elapsed session time right now, including the current run.
int64_t pomodoro_elapsed_ms(const pomodoro_timer_t *timer);

// ---- Reminder control ----
void pomodoro_set_reminder(pomodoro_timer_t *timer, int64_t interval_seconds, bool repeat);
void pomodoro_disable_reminder(pomodoro_timer_t *timer);

// ---- Main processing (call from the main loop) ----
void pomodoro_process(pomodoro_timer_t *timer);  // Fires any due callbacks.

// Milliseconds until the next session end or reminder (>= 0), or -1 if idle.
// The main loop uses this so light sleep never oversleeps a deadline.
int64_t pomodoro_ms_until_next_event(const pomodoro_timer_t *timer);
