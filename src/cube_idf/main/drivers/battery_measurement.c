// battery_measurement.c - port of drivers/batteryMeasurement.py.
#include "battery_measurement.h"

#include "cube_time.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_check.h"
#include "esp_log.h"

static const char *TAG = "battery";

// 12 dB attenuation (was ADC.ATTN_11DB): about 0-2.5 V at the pin.
#define BATTERY_ADC_ATTEN  ADC_ATTEN_DB_12

esp_err_t battery_measurement_init(battery_measurement_t *battery, int adc_pin,
                                   int samples, int sample_interval_ms)
{
    if (samples <= 0 || sample_interval_ms < 0) {
        return ESP_ERR_INVALID_ARG;
    }
    battery->samples = samples;
    battery->sample_interval_ms = sample_interval_ms;
    battery->cali = NULL;

    adc_unit_t unit_id;
    ESP_RETURN_ON_ERROR(adc_oneshot_io_to_channel(adc_pin, &unit_id, &battery->channel),
                        TAG, "GPIO%d is not an ADC pin", adc_pin);

    const adc_oneshot_unit_init_cfg_t unit_config = {.unit_id = unit_id};
    ESP_RETURN_ON_ERROR(adc_oneshot_new_unit(&unit_config, &battery->unit), TAG, "ADC unit");

    const adc_oneshot_chan_cfg_t channel_config = {
        .atten = BATTERY_ADC_ATTEN,
        .bitwidth = ADC_BITWIDTH_12,
    };
    ESP_RETURN_ON_ERROR(adc_oneshot_config_channel(battery->unit, battery->channel, &channel_config),
                        TAG, "ADC channel");

    // Factory calibration, the C equivalent of MicroPython's ADC.read_uv().
    const adc_cali_curve_fitting_config_t cali_config = {
        .unit_id = unit_id,
        .chan = battery->channel,
        .atten = BATTERY_ADC_ATTEN,
        .bitwidth = ADC_BITWIDTH_12,
    };
    if (adc_cali_create_scheme_curve_fitting(&cali_config, &battery->cali) != ESP_OK) {
        ESP_LOGW(TAG, "No ADC calibration; voltages are estimates");
        battery->cali = NULL;
    }
    return ESP_OK;
}

esp_err_t battery_read_adc_average(battery_measurement_t *battery, int *raw)
{
    int total = 0;
    for (int sample = 0; sample < battery->samples; sample++) {
        int value;
        ESP_RETURN_ON_ERROR(adc_oneshot_read(battery->unit, battery->channel, &value), TAG, "read");
        total += value;
        if (sample + 1 < battery->samples) {
            sleep_ms(battery->sample_interval_ms);
        }
    }
    *raw = total / battery->samples;
    return ESP_OK;
}

esp_err_t battery_measure(battery_measurement_t *battery, float *volts)
{
    int total_mv = 0;
    for (int sample = 0; sample < battery->samples; sample++) {
        int raw;
        int mv;
        ESP_RETURN_ON_ERROR(adc_oneshot_read(battery->unit, battery->channel, &raw), TAG, "read");
        if (battery->cali != NULL) {
            ESP_RETURN_ON_ERROR(adc_cali_raw_to_voltage(battery->cali, raw, &mv), TAG, "cali");
        } else {
            mv = raw * 2500 / 4095;  // Nominal 12 dB full scale.
        }
        total_mv += mv;
        if (sample + 1 < battery->samples) {
            sleep_ms(battery->sample_interval_ms);
        }
    }

    const float adc_volts = (float)total_mv / battery->samples / 1000.0f;
    const float divider_ratio = (float)(BATTERY_DIVIDER_TOP_OHMS + BATTERY_DIVIDER_BOTTOM_OHMS) /
                                BATTERY_DIVIDER_BOTTOM_OHMS;
    *volts = adc_volts * divider_ratio;
    return ESP_OK;
}
