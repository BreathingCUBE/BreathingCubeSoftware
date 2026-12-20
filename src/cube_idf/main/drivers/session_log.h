// session_log.h - finished sessions kept in flash until the phone app has them.
//
// Every session of at least SESSION_LOG_MIN_SECONDS is stored with its start
// time, duration and task name, one NVS entry per session, in its own flash
// area ("slog" in partitions.csv, 256 KB). The app reads them (BLE Sessions
// characteristic), saves them, then sends "ack" with the highest seq it saved;
// only then are they deleted here. Survives reboots and a flat battery.
//
// Sessions are numbered without gaps: the log is always seq head..next-1.
// "ack" deletes from the head; when full, the oldest is dropped.
//
// Start time: Unix seconds once the app has set the clock. Before that (the
// ESP32 has no battery-backed clock, so a reboot forgets the time) only the
// boot number and seconds since boot are known; session_log_fix_times() fills
// in the Unix time when the clock is set, for sessions of the same boot.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define SESSION_LOG_MAX          1000  // About a year at 3 sessions a day without syncing.
#define SESSION_LOG_MIN_SECONDS  120   // The 2-minute habit: shorter sessions are not logged.
#define SESSION_TASK_MAX_LEN     48    // Same as SETTINGS_TASK_MAX_LEN, so names match the app's.

typedef struct {
    uint32_t seq;            // Increasing, never reused (also across reboots).
    uint32_t start_epoch;    // Unix seconds; 0 = clock was not set.
    uint32_t start_uptime_s; // Seconds since boot at the start.
    uint16_t boot;           // Boot number the session ran in.
    uint32_t duration_s;
    char task[SESSION_TASK_MAX_LEN];
} logged_session_t;

// Open the log area and count this boot. Call once after nvs_flash_init().
void session_log_init(void);
uint16_t session_log_boot(void);

// Append a finished session; ignored when shorter than the minimum.
// Returns true if it was stored.
bool session_log_add(uint32_t start_epoch, uint32_t start_uptime_s, uint32_t duration_s,
                     const char *task);

size_t session_log_count(void);
// Read the index-th oldest session (0 = oldest). false if there is none.
bool session_log_get(size_t index, logged_session_t *out);

// Delete every session with seq <= upto. Returns how many were deleted.
size_t session_log_ack(uint32_t upto);

// The clock was just set: give this boot's sessions their Unix start time.
void session_log_fix_times(uint32_t now_epoch, uint32_t now_uptime_s);
