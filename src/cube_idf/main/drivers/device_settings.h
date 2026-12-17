// device_settings.h - settings that survive a reboot (port of drivers/dataTransfer.py).
//
// MicroPython kept these in settings.json; here they live in NVS (the ESP32's
// key-value flash storage). Missing or broken values fall back to the defaults
// below, and the defaults are written back so the next boot finds them.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#define SETTINGS_TASK_MAX_LEN   48   // Bytes, including the terminating NUL.
#define SETTINGS_TEXT_MAX_LEN   16

// breathe_time value meaning "breathe for the whole session" (the old behaviour).
#define BREATHE_WHOLE_SESSION   UINT32_MAX

// Breathing patterns the phone app offers (JSON "pattern"). The numbers are
// saved in NVS: only ever add new ones at the end.
typedef enum {
    BREATH_BOX = 0,        // "box":      in 4, hold 4, out 4, hold 4
    BREATH_478 = 1,        // "478":      in 4, hold 7, out 8
    BREATH_COHERENT = 2,   // "coherent": resonant, in 5, out 5 (4 s + 1 s steps on the LP5814)
    BREATH_SIGH = 3,       // "sigh":     in 2 + top-up in 1, out 6 (cyclic sighing)
    BREATH_EXHALE = 4,     // "exhale":   in 4, out 8
    BREATH_TRIANGLE = 5,   // "triangle": in 4, hold 4, out 4
    BREATH_ENERGIZE = 6,   // "energize": in 2, out 1
    BREATH_PATTERN_COUNT,
} breath_pattern_t;

typedef struct {
    char task[SETTINGS_TASK_MAX_LEN];
    char mode[SETTINGS_TEXT_MAX_LEN];
    uint32_t stopWatchPresetTime;      // Goal time in seconds: the session-end sound plays here.
    uint8_t RGBW[4];                   // {R, G, B, W}
    uint8_t animation_pattern[4];      // Legacy LP5814 codes (kept in NVS; breath_pattern is used now).
    char alarm_type[SETTINGS_TEXT_MAX_LEN];
    uint32_t breathe_time;             // Seconds of breathing guide, then still light.
                                       // BREATHE_WHOLE_SESSION (or >= the goal) = breathe throughout.
    uint8_t breath_pattern;            // breath_pattern_t
    bool continue_after;               // At the goal: true = chime and keep glowing/counting,
                                       // false = chime and stop (the old behaviour).
    bool stopwatch;                    // Count up with no goal until a double tap (timer when false).
                                       // breathe_time 0 = still light, else breathe throughout.
    uint32_t color_every;              // Stopwatch: seconds between colour changes; 0 = never.
    bool breath_sound;                 // A soft tone on each breath in and out (the app's "Breathing sounds").
} device_settings_t;

// ---- Mode slots: up to MODE_SLOTS routines stored on the cube ----
// The active slot is copied into device_settings_t (what a session uses).
// Side taps cycle the active slot; the phone app fills the slots.
#define MODE_SLOTS  5

typedef struct {
    bool used;
    char task[SETTINGS_TASK_MAX_LEN];
    uint32_t goal;                     // Seconds (stopWatchPresetTime).
    uint32_t breathe_time;
    uint8_t rgbw[4];
    uint8_t breath_pattern;            // breath_pattern_t
    bool continue_after;
    bool stopwatch;
    uint32_t color_every;
    bool breath_sound;
} mode_slot_t;

typedef struct {
    uint8_t active;                    // 0..MODE_SLOTS-1
    uint32_t version;                  // +1 on every slot change; the app compares it to know the cube is in sync.
    mode_slot_t slots[MODE_SLOTS];
} mode_slots_t;

// Load the saved slots. A cube without any gets slot 0 = `current`.
void mode_slots_load(mode_slots_t *modes, const device_settings_t *current);
esp_err_t mode_slots_save(const mode_slots_t *modes);

// Load the defaults, then whatever is saved. Call after nvs_flash_init().
void device_settings_load(device_settings_t *settings);

// Save every field.
esp_err_t device_settings_save(const device_settings_t *settings);

// Copy text into a settings string, cutting it at a whole UTF-8 character.
void device_settings_copy_text(char *dest, size_t dest_size, const char *src);
