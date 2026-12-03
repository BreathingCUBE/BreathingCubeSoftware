// event_log.c - see event_log.h.
#include "event_log.h"

#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#include "cube_time.h"
#include "esp_app_desc.h"
#include "esp_attr.h"

#define EVENT_LOG_SIZE   96
#define EVENT_LOG_MAGIC  0xC0BE1095u

typedef struct {
    int64_t ms;          // ticks_ms() of the first occurrence.
    const char *what;
    int32_t value;
    uint32_t repeats;    // Extra identical events after the first.
} event_t;

typedef struct {
    uint32_t magic;
    uint8_t firmware_id[8];  // Start of the ELF SHA-256: event names point into this firmware.
    uint32_t total;      // Events ever added (index of the next one).
    uint32_t boots;
    event_t events[EVENT_LOG_SIZE];
} event_log_t;

static RTC_NOINIT_ATTR event_log_t s_log;

// The event names are pointers into the firmware's flash. After a different
// firmware is flashed they point at random data, so such a log is dropped.
static bool log_matches_firmware(void)
{
    const esp_app_desc_t *app = esp_app_get_description();
    return s_log.magic == EVENT_LOG_MAGIC &&
           memcmp(s_log.firmware_id, app->app_elf_sha256, sizeof(s_log.firmware_id)) == 0 &&
           s_log.total <= 100000000u;
}

void event_log_init(void)
{
    if (!log_matches_firmware()) {
        event_log_clear();
    }
    s_log.boots++;
}

void event_log_clear(void)
{
    const esp_app_desc_t *app = esp_app_get_description();
    s_log.magic = EVENT_LOG_MAGIC;
    memcpy(s_log.firmware_id, app->app_elf_sha256, sizeof(s_log.firmware_id));
    s_log.total = 0;
    s_log.boots = 0;
}

void event_log_add(const char *what, int32_t value)
{
    if (s_log.total > 0) {
        event_t *last = &s_log.events[(s_log.total - 1) % EVENT_LOG_SIZE];
        if (last->what == what && last->value == value) {
            last->repeats++;
            return;
        }
    }
    event_t *e = &s_log.events[s_log.total % EVENT_LOG_SIZE];
    e->ms = ticks_ms();
    e->what = what;
    e->value = value;
    e->repeats = 0;
    s_log.total++;
}

void event_log_dump(void)
{
    const uint32_t first = s_log.total > EVENT_LOG_SIZE ? s_log.total - EVENT_LOG_SIZE : 0;
    printf("\n==== EVENT LOG (%lu events, boot #%lu) ====\n",
           (unsigned long)s_log.total, (unsigned long)s_log.boots);
    for (uint32_t i = first; i < s_log.total; i++) {
        const event_t *e = &s_log.events[i % EVENT_LOG_SIZE];
        printf("%8lld ms  %-18s %6ld", (long long)e->ms, e->what, (long)e->value);
        if (e->repeats) {
            printf("   x%lu more", (unsigned long)e->repeats);
        }
        printf("\n");
    }
    printf("==== END EVENT LOG ====\n");
    fflush(stdout);
}
