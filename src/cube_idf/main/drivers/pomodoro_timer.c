// pomodoro_timer.c - port of drivers/pomodoroTimer.py.
#include "pomodoro_timer.h"

#include <stddef.h>

#include "cube_time.h"
#include "esp_log.h"

static const char *TAG = "timer";

void pomodoro_init(pomodoro_timer_t *timer, pomodoro_callback_t on_session_complete,
                   pomodoro_callback_t on_reminder)
{
    *timer = (pomodoro_timer_t){
        .on_session_complete = on_session_complete,
        .on_reminder = on_reminder,
        .reminder_repeat = true,
    };
}

// ==================================================
// Session control
// ==================================================

void pomodoro_set_time(pomodoro_timer_t *timer, int64_t seconds)
{
    timer->set_time_ms = seconds * 1000;
    timer->session_elapsed_ms = 0;
    timer->session_base_ms = 0;
    timer->session_started_ms = ticks_ms();
    timer->session_done = false;
}

bool pomodoro_start(pomodoro_timer_t *timer)
{
    if (timer->set_time_ms <= 0) {
        ESP_LOGE(TAG, "Call pomodoro_set_time() before pomodoro_start()");
        return false;
    }
    if (timer->session_running) {
        return true;
    }
    timer->session_base_ms = timer->session_elapsed_ms;
    timer->session_started_ms = ticks_ms();
    timer->session_running = true;
    return true;
}

static void update_session_elapsed(pomodoro_timer_t *timer)
{
    timer->session_elapsed_ms = pomodoro_elapsed_ms(timer);
}

void pomodoro_pause(pomodoro_timer_t *timer)
{
    if (timer->session_running) {
        update_session_elapsed(timer);
    }
    timer->session_running = false;
}

void pomodoro_reset(pomodoro_timer_t *timer)
{
    pomodoro_pause(timer);
    timer->session_elapsed_ms = 0;
    timer->session_base_ms = 0;
    timer->session_done = false;
}

void pomodoro_add_time(pomodoro_timer_t *timer, int64_t seconds)
{
    timer->set_time_ms += seconds * 1000;
}

void pomodoro_keep_counting(pomodoro_timer_t *timer)
{
    if (timer->session_running) {
        return;
    }
    timer->session_base_ms = timer->session_elapsed_ms;
    timer->session_started_ms = ticks_ms();
    timer->session_running = true;
}

int64_t pomodoro_elapsed_ms(const pomodoro_timer_t *timer)
{
    if (!timer->session_running) {
        return timer->session_elapsed_ms;
    }
    return timer->session_base_ms + (ticks_ms() - timer->session_started_ms);
}

// ==================================================
// Reminder control
// ==================================================

void pomodoro_set_reminder(pomodoro_timer_t *timer, int64_t interval_seconds, bool repeat)
{
    timer->reminder_interval_ms = interval_seconds * 1000;
    timer->reminder_elapsed_ms = 0;
    timer->reminder_enabled = true;
    timer->reminder_repeat = repeat;
    timer->reminder_started_ms = ticks_ms();
}

void pomodoro_disable_reminder(pomodoro_timer_t *timer)
{
    timer->reminder_enabled = false;
}

// ==================================================
// Main processing
// ==================================================

void pomodoro_process(pomodoro_timer_t *timer)
{
    // ---- Session timer ----
    if (timer->session_running && !timer->session_done) {
        update_session_elapsed(timer);

        if (timer->session_elapsed_ms >= timer->set_time_ms) {
            timer->session_done = true;
            timer->session_running = false;

            if (timer->on_session_complete != NULL) {
                timer->on_session_complete();
            }
        }
    }

    // ---- Reminder timer ----
    if (timer->reminder_enabled && timer->reminder_interval_ms > 0) {
        timer->reminder_elapsed_ms = ticks_ms() - timer->reminder_started_ms;

        if (timer->reminder_elapsed_ms >= timer->reminder_interval_ms) {
            if (timer->on_reminder != NULL) {
                timer->on_reminder();
            }
            if (timer->reminder_repeat) {
                timer->reminder_started_ms += timer->reminder_interval_ms;
                timer->reminder_elapsed_ms = 0;
            } else {
                pomodoro_disable_reminder(timer);
            }
        }
    }
}

int64_t pomodoro_ms_until_next_event(const pomodoro_timer_t *timer)
{
    const int64_t now = ticks_ms();
    bool have_event = false;
    int64_t wait = 0;

    if (timer->session_running && !timer->session_done) {
        const int64_t elapsed = timer->session_base_ms + (now - timer->session_started_ms);
        wait = timer->set_time_ms - elapsed;
        have_event = true;
    }

    if (timer->reminder_enabled && timer->reminder_interval_ms > 0) {
        const int64_t reminder_wait =
            timer->reminder_interval_ms - (now - timer->reminder_started_ms);
        if (!have_event || reminder_wait < wait) {
            wait = reminder_wait;
        }
        have_event = true;
    }

    if (!have_event) {
        return -1;
    }
    return wait < 0 ? 0 : wait;  // Overdue events are due now.
}
