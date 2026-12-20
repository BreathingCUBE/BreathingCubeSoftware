// event_log.h - small event recorder for debugging on battery.
//
// On battery there is no USB console, so the main loop records what happens
// (taps, sleeps, wake-ups) here. The log is printed when USB is plugged in
// again. It lives in RTC memory, so it also survives a reset (not power loss).
// Repeats of the same event are counted instead of stored again.
#pragma once

#include <stdint.h>

void event_log_init(void);                         // Call once at boot.
void event_log_add(const char *what, int32_t value);  // `what` must be a string literal.
void event_log_dump(void);                         // Print and keep the log.
void event_log_clear(void);
