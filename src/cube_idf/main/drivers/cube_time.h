// cube_time.h - MicroPython's time.ticks_ms() and time.sleep_ms() for C.
//
// ticks_ms() is 64-bit milliseconds since boot. It never wraps (in practice)
// and keeps counting through light sleep, so plain subtraction replaces
// MicroPython's ticks_diff() / ticks_add().
#pragma once

#include <stdint.h>

int64_t ticks_ms(void);

// Block for exactly ms milliseconds (lets other tasks run meanwhile).
void sleep_ms(int64_t ms);
