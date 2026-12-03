#include "cube_time.h"

#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

int64_t ticks_ms(void)
{
    return esp_timer_get_time() / 1000;
}

void sleep_ms(int64_t ms)
{
    if (ms <= 0) {
        return;
    }
    const int64_t end_us = esp_timer_get_time() + ms * 1000;

    // vTaskDelay() can return up to one tick early, so sleep one tick less
    // and finish with a short busy wait. Other tasks run during the delay.
    TickType_t ticks = pdMS_TO_TICKS(ms);
    if (ticks > 1) {
        vTaskDelay(ticks - 1);
    }
    int64_t left_us = end_us - esp_timer_get_time();
    while (left_us > 0) {
        if (left_us > 2000) {
            vTaskDelay(1);
        } else {
            esp_rom_delay_us((uint32_t)left_us);
        }
        left_us = end_us - esp_timer_get_time();
    }
}
