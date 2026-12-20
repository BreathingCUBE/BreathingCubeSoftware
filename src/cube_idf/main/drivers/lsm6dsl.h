// lsm6dsl.h - ST LSM6DSL accelerometer/gyro, tap detection (port of lsm6dsl.py).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#define LSM6DSL_ADDR_LOW         0x6A
#define LSM6DSL_ADDR_HIGH        0x6B

// TAP_SRC bits.
#define LSM6DSL_TAP_SRC_SINGLE_TAP  0x20
// X/Y/Z tap bits. Measured: INT1 and SINGLE_TAP are only an ~11 ms pulse
// (the LIR latch does not hold them), but the axis bit stays set until
// TAP_SRC is read, so it still shows a tap the pin pulse was missed for.
#define LSM6DSL_TAP_SRC_AXES        0x07
// Which axis crossed the threshold first. Not which face was tapped:
// measured, top taps mostly report X (the cube rocks), so the firmware uses
// the shake in the FIFO for that (cube_app.c, tap_was_on_side).
#define LSM6DSL_TAP_SRC_Z           0x01
#define LSM6DSL_TAP_SRC_SIDES       0x06   // Y (0x02) or X (0x04).

typedef struct {
    i2c_master_dev_handle_t dev;
} lsm6dsl_t;

// Add the chip to the bus and check WHO_AM_I (0x6A).
esp_err_t lsm6dsl_create(lsm6dsl_t *imu, i2c_master_bus_handle_t bus, uint8_t addr);

// BDU + auto-increment, accel and gyro on at 104 Hz, then single taps on INT1.
esp_err_t lsm6dsl_init(lsm6dsl_t *imu);

// Enable Z-axis single taps and route each tap to INT1. The application
// combines two single taps into a double tap with a software time window.
esp_err_t lsm6dsl_enable_single_tap_int1(lsm6dsl_t *imu);

// TAP_SRC flags of the most recent tap. Reading clears the axis bits.
esp_err_t lsm6dsl_read_tap_source(lsm6dsl_t *imu, uint8_t *tap_source);

esp_err_t lsm6dsl_gyro_deinit(lsm6dsl_t *imu);   // Gyro off; taps only need the accelerometer.

// Keep the latest `samples` accelerometer readings (416 Hz) in the chip's
// FIFO, oldest dropped first, so a tap's whole shake can be looked at after
// the tap interrupt. At most 341 (the FIFO holds 1024 words).
esp_err_t lsm6dsl_fifo_start(lsm6dsl_t *imu, uint16_t samples);
// Read the FIFO, oldest first, as raw X, Y, Z (same units as
// lsm6dsl_read_accel_raw). ESP_ERR_INVALID_STATE: the readings lost their
// X, Y, Z order; don't use them.
esp_err_t lsm6dsl_fifo_read(lsm6dsl_t *imu, int16_t (*xyz)[3], size_t max_samples, size_t *count);

// Tap threshold, 1..31. One step = full scale / 32 = 62.5 mg at +/-2 g.
// Lower = lighter taps register. lsm6dsl_init() sets 9 (about 0.56 g).
esp_err_t lsm6dsl_set_tap_threshold(lsm6dsl_t *imu, uint8_t threshold);
esp_err_t lsm6dsl_accel_deinit(lsm6dsl_t *imu);
esp_err_t lsm6dsl_read_accel_raw(lsm6dsl_t *imu, int16_t *x, int16_t *y, int16_t *z);
