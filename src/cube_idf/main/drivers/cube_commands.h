// cube_commands.h - transport-independent command parsing (port of cubeCommands.py).
//
// BLE (and any future link) hands raw bytes to parse_command(). The result is
// a small struct that cube_app executes on the main loop, so every wireless
// interface goes through the same application logic.
//
// Accepted formats (UTF-8, case-insensitive keywords):
//
//   Text (fits in a default 20-byte BLE write):
//     start                 start a session (same as a double tap from RESET)
//     reset                 reset the session (same as a double tap from START)
//     toggle                exactly what a double tap does
//     focus <seconds>       (re)start a session that rings after <seconds>,
//                           breathing meanwhile (desktop app "Switch to Focus")
//     stop                  stop the timer and lights (app "End Focus")
//     status                refresh the status characteristic
//     perf                  performance counters (not in the C firmware)
//     perf reset            clear the performance counters
//     disconnect            drop the BLE connection
//     color #RRGGBB[XX]     same as the server's task_color
//     time <seconds>        same as the server's task_time
//     task <name>           same as the server's task_name
//
//   JSON (needs a larger MTU, which phones normally negotiate):
//     {"cmd": "start"}
//     {"cmd": "focus", "task_time": 1500, "task_name": "Piano"}
//     {"task_name": "Read", "task_color": "#00ff0000", "task_time": 1500}
//     The last form is the server's settings payload. The phone app adds
//     three routine settings to it (no "cmd", so nothing starts):
//     {"task_name":"Morning","task_time":120,"task_color":"#ffaa00ff",
//      "breathe_time":120,"pattern":"box","continue":true}
//       breathe_time  seconds of breathing guide, then still light
//       pattern       "box" (4-4-4-4), "478" (4-7-8), "coherent" (resonant, 5-5),
//                     "sigh" (2+1 in, 6 out), "exhale" (4-8), "triangle" (4-4-4),
//                     "energize" (2-1)
//       continue      true = keep glowing and counting after task_time
//       stopwatch     true = count up with no goal (task_time and continue
//                     are not used): breathe throughout, or still light
//                     with breathe_time 0, until a double tap
//       color_every   stopwatch: seconds between colour changes (the next
//                     palette colour each time); 0 = keep one colour
//       sound         true = a soft tone on each breath in and out
//
//   Modes and sessions (JSON only; any JSON command may carry "id":<int>,
//   which the result echoes as " #<id>", e.g. "mode: ok #17"):
//     {"cmd":"mode","slot":0..4, <the routine fields above>}   store a mode slot
//     {"cmd":"mode","slot":3,"clear":true}                      empty a slot
//     {"cmd":"select","slot":2}         make a slot the active mode (not during a session)
//     {"cmd":"clock","epoch":1796200000}  set the clock (Unix seconds, UTC)
//     {"cmd":"ack","upto":42}           delete logged sessions with seq <= 42
//
// parse_command() never touches I2C, flash or LEDs, so it is safe to call
// from a BLE callback.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define MAX_COMMAND_BYTES      320   // A stopwatch mode with a 30-character name in 3-byte characters is ~280.
#define COMMAND_ERROR_MAX_LEN  96
#define COMMAND_TEXT_MAX_LEN   48   // task_name / task_color text kept from a command.

typedef enum {
    CMD_START,
    CMD_RESET,
    CMD_STOP,
    CMD_TOGGLE,
    CMD_STATUS,
    CMD_PERF,
    CMD_PERF_RESET,
    CMD_DISCONNECT,
    CMD_FOCUS,
    CMD_SETTINGS,
    CMD_MODE,
    CMD_SELECT,
    CMD_CLOCK,
    CMD_ACK,
} cube_op_t;

// One field of a settings payload. A JSON value of the wrong type is kept
// as "present but invalid" so the app can report that it ignored it.
typedef enum {
    FIELD_ABSENT,
    FIELD_VALID,
    FIELD_WRONG_TYPE,
} field_state_t;

typedef struct {
    field_state_t task_name_state;
    char task_name[COMMAND_TEXT_MAX_LEN];
    field_state_t task_color_state;
    char task_color[COMMAND_TEXT_MAX_LEN];
    field_state_t task_time_state;
    int64_t task_time;              // Seconds. Checked (> 0) when applied.
    // Routine settings from the phone app (JSON only).
    field_state_t breathe_time_state;
    int64_t breathe_time;           // Seconds of breathing guide. Checked (>= 0) when applied.
    field_state_t pattern_state;
    char pattern[16];               // "box", "478" or "coherent". Checked when applied.
    field_state_t continue_state;
    bool continue_after;            // Keep glowing/counting after the goal time.
    field_state_t stopwatch_state;
    bool stopwatch;                 // Count up with no goal.
    field_state_t color_every_state;
    int64_t color_every;            // Seconds between colour changes (stopwatch). Checked (>= 0) when applied.
    field_state_t sound_state;
    bool breath_sound;              // A tone on each breath in and out.
} settings_payload_t;

typedef struct {
    cube_op_t op;
    settings_payload_t payload;     // Used by CMD_FOCUS, CMD_SETTINGS and CMD_MODE.
    int64_t slot;                   // CMD_MODE / CMD_SELECT (checked when applied).
    bool clear;                     // CMD_MODE: empty the slot.
    int64_t number;                 // CMD_CLOCK: Unix seconds. CMD_ACK: last seq to delete.
    bool has_id;                    // JSON "id" given: echoed in the result.
    int64_t id;
} cube_command_t;

// Parse raw bytes. Returns true and fills *cmd, or returns false and writes
// a message like "unknown command: foo" into error.
bool parse_command(const uint8_t *data, size_t len, cube_command_t *cmd,
                   char *error, size_t error_size);

// Lower-case name used in result strings, e.g. "start" in "start: ok".
const char *cube_op_name(cube_op_t op);
