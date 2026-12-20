// ble_manager.h - BLE link for the Breathing Cube (port of bleManager.py, NimBLE).
//
// BLE is a secondary interface. These rules keep it out of the way of taps
// and LEDs (same rules as the MicroPython version):
// - BLE callbacks only parse bytes and queue a command. The main loop
//   executes it (LEDs, timer, flash) when no tap is pending.
// - The radio runs while USB power is present. On battery it is fully off
//   (NimBLE and the controller are shut down), so the chip can light-sleep,
//   except during a short advertising window (after a double tap or when a
//   session ends) so the phone can sync.
// - Bringing the radio up blocks for a moment, so it waits until the cube is
//   quiet (no tap pending).
//
// Threads: NimBLE runs its own FreeRTOS task. Everything in this header except
// the submit_command callback is called from the main loop only.
//
// GATT layout (128-bit UUIDs, unchanged so the phone and desktop apps work):
//   Service  6e2a0001-8f3b-4c1a-9b4e-2f1c0b5e7a10
//   Command  6e2a0002-...  write / write-without-response. UTF-8 text or JSON,
//                          see cube_commands.h.
//   Status   6e2a0003-...  read / notify. Compact JSON with the cube state and
//                          the result of the last command.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cube_commands.h"

#define BLE_STATUS_MAX_LEN   400
#define BLE_SESSIONS_MAX_LEN 512   // Sessions characteristic: a page of logged sessions.
#define BLE_RESULT_MAX_LEN   (COMMAND_ERROR_MAX_LEN + 16)

typedef struct {
    const char *name;                 // Advertised name, e.g. "BreathingCube-1A2B".
    uint32_t adv_interval_ms;         // Longer = less power, slower discovery.
    // During a timed window, drop a connection that has sent nothing for
    // this long (0 = never). Ignored on USB power.
    uint32_t idle_disconnect_ms;
    // Queue a parsed command for the main loop. Called from the NimBLE task;
    // must not block. Returns false if the queue is full.
    bool (*submit_command)(const cube_command_t *cmd);
} ble_manager_config_t;

void ble_manager_init(const ble_manager_config_t *config);

// Ask for the radio to be on. window_ms = 0: until ble_manager_stop_radio()
// (USB power). Otherwise it powers down once window_ms pass with no
// connection; connecting, disconnecting or a command restarts the window.
// A timed request never shortens an unlimited one.
// ble_manager_stop_radio() turns it off now. Changes happen in ble_manager_process().
void ble_manager_request_window(const char *reason, uint32_t window_ms);
void ble_manager_stop_radio(const char *reason);

// Call every main-loop pass. Starts the radio once `quiet` (no tap pending),
// or stops it.
void ble_manager_process(bool quiet);

// True while the radio is on or about to be, so no light sleep.
bool ble_manager_busy(void);
bool ble_manager_is_connected(void);

// Store a new Status value (JSON text) and, if notify, send it to a
// subscribed phone. Notifications are cut to MTU - 3 bytes; a read returns
// the whole value.
void ble_manager_set_status(const char *json, bool notify);

// Store the Sessions value (read-only characteristic 6e2a0004-...): JSON with
// the oldest logged sessions, read by the app before it sends "ack".
void ble_manager_set_sessions(const char *json);

// True once after a phone connected/subscribed or sent "status": the main
// loop should publish a fresh status.
bool ble_manager_take_status_request(void);

// A result produced inside the BLE task (parse error, "error: busy").
// Returns true once and copies it into out.
bool ble_manager_take_result(char *out, size_t out_size);
