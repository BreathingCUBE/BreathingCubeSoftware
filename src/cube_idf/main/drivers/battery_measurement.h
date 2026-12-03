// battery_measurement.h - battery voltage through the board's resistor divider
// (port of drivers/batteryMeasurement.py).
#pragma once

#include <stdbool.h>

#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_err.h"

#define BATTERY_DIVIDER_TOP_OHMS     10000
#define BATTERY_DIVIDER_BOTTOM_OHMS  12000

typedef struct {
    adc_oneshot_unit_handle_t unit;
    adc_channel_t channel;
    adc_cali_handle_t cali;       // NULL if this chip has no calibration data.
    int samples;
    int sample_interval_ms;
} battery_measurement_t;

// adc_pin must be an ADC1 pin (GPIO0-4 on the ESP32-C3).
esp_err_t battery_measurement_init(battery_measurement_t *battery, int adc_pin,
                                   int samples, int sample_interval_ms);

// Average of `samples` raw 12-bit readings.
esp_err_t battery_read_adc_average(battery_measurement_t *battery, int *raw);

// Calibrated battery voltage in volts (blocks for (samples - 1) * interval ms).
esp_err_t battery_measure(battery_measurement_t *battery, float *volts);
