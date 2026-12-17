set(requires
    bt              # NimBLE
    nvs_flash       # Saved settings (was settings.json)
    esp_driver_i2c  # LED driver (LP5814 or LP5811) + LSM6DSL
    esp_driver_gpio
    esp_driver_ledc # Speaker PWM
    esp_adc         # Battery voltage
    esp_timer
    esp_app_format  # Firmware hash (event_log.c)
)

# cJSON is built into ESP-IDF 5.x as "json". From ESP-IDF 6.0 it comes from
# the component registry instead (see idf_component.yml).
if(IDF_VERSION_MAJOR LESS 6)
    list(APPEND requires json)
endif()

idf_component_register(
    SRCS
        "main.c"
        "cube_app.c"
        "drivers/cube_time.c"
        "drivers/lp5814_led_driver.c"   # R3
        "drivers/lp5811_led_driver.c"   # R4
        "drivers/led_curve.c"
        "drivers/lsm6dsl.c"
        "drivers/alarm.c"
        "drivers/battery_measurement.c"
        "drivers/pomodoro_timer.c"
        "drivers/device_settings.c"
        "drivers/cube_commands.c"
        "drivers/ble_manager.c"
        "drivers/event_log.c"
        "drivers/session_log.c"
        "drivers/mode_select.c"
    INCLUDE_DIRS "." "drivers"
    REQUIRES ${requires}
)
