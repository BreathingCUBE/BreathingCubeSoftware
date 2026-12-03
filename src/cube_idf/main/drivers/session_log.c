// session_log.c - see session_log.h.
//
// Storage: the "slog" partition (partitions.csv) is an NVS area of its own,
// namespace "log". Each session is one small blob under the key "s<seq in hex>",
// so adding or deleting a session writes only that entry; NVS spreads the
// writes over the whole 256 KB (wear levelling). Counters:
//   head  = seq of the oldest session still kept
//   next  = seq the next session gets
//   boots = boot counter
// The kept sessions are exactly head..next-1.
#include "session_log.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"

#include "device_settings.h"   // device_settings_copy_text()

static const char *TAG = "slog";

#define LOG_PARTITION  "slog"
#define LOG_NAMESPACE  "log"
#define ENTRY_FORMAT   1

typedef struct {
    uint8_t format;
    logged_session_t s;
} stored_entry_t;

static bool s_ready;
static uint32_t s_head = 1;
static uint32_t s_next = 1;
static uint32_t s_first_this_boot = 1;   // Sessions from here on ran in this boot.
static uint16_t s_boot;

static void entry_key(uint32_t seq, char key[16])
{
    snprintf(key, 16, "s%08lx", (unsigned long)seq);
}

static bool open_log(nvs_open_mode_t mode, nvs_handle_t *nvs)
{
    if (!s_ready) {
        return false;
    }
    const esp_err_t err = nvs_open_from_partition(LOG_PARTITION, LOG_NAMESPACE, mode, nvs);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "open failed: %s", esp_err_to_name(err));
        return false;
    }
    return true;
}

static esp_err_t save_counters(nvs_handle_t nvs)
{
    esp_err_t err = nvs_set_u32(nvs, "head", s_head);
    if (err == ESP_OK) err = nvs_set_u32(nvs, "next", s_next);
    return err;
}

void session_log_init(void)
{
    esp_err_t err = nvs_flash_init_partition(LOG_PARTITION);
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_LOGW(TAG, "Log area unreadable (%s): erasing it", esp_err_to_name(err));
        nvs_flash_erase_partition(LOG_PARTITION);
        err = nvs_flash_init_partition(LOG_PARTITION);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "No log area (%s): sessions will not be kept. Flash the new "
                 "partition table (idf.py flash).", esp_err_to_name(err));
        return;
    }
    s_ready = true;

    nvs_handle_t nvs;
    if (!open_log(NVS_READWRITE, &nvs)) {
        s_ready = false;
        return;
    }
    uint32_t boots = 0;
    nvs_get_u32(nvs, "head", &s_head);
    nvs_get_u32(nvs, "next", &s_next);
    nvs_get_u32(nvs, "boots", &boots);
    if (s_next == 0) s_next = 1;
    if (s_head == 0 || s_head > s_next) s_head = s_next;
    // Never keep more than the maximum (e.g. after SESSION_LOG_MAX was lowered).
    if (s_next - s_head > SESSION_LOG_MAX) s_head = s_next - SESSION_LOG_MAX;
    s_first_this_boot = s_next;

    s_boot = (uint16_t)(boots + 1);
    nvs_set_u32(nvs, "boots", s_boot);
    save_counters(nvs);
    nvs_commit(nvs);

    nvs_stats_t stats;
    if (nvs_get_stats(LOG_PARTITION, &stats) == ESP_OK) {
        ESP_LOGI(TAG, "Boot %u, %lu session(s) waiting for the app (seq %lu..%lu); "
                 "log area %u of %u entries used", s_boot, (unsigned long)(s_next - s_head),
                 (unsigned long)s_head, (unsigned long)(s_next - 1),
                 (unsigned)stats.used_entries, (unsigned)stats.total_entries);
    }
    nvs_close(nvs);
}

uint16_t session_log_boot(void)
{
    return s_boot;
}

bool session_log_add(uint32_t start_epoch, uint32_t start_uptime_s, uint32_t duration_s,
                     const char *task)
{
    if (duration_s < SESSION_LOG_MIN_SECONDS) {
        ESP_LOGI(TAG, "Session of %lu s not logged (under %d s)", (unsigned long)duration_s,
                 SESSION_LOG_MIN_SECONDS);
        return false;
    }
    nvs_handle_t nvs;
    if (!open_log(NVS_READWRITE, &nvs)) {
        return false;
    }
    char key[16];
    if (s_next - s_head >= SESSION_LOG_MAX) {
        ESP_LOGW(TAG, "Log full: dropping the oldest session (seq %lu)", (unsigned long)s_head);
        entry_key(s_head, key);
        nvs_erase_key(nvs, key);
        s_head++;
    }

    stored_entry_t entry;
    memset(&entry, 0, sizeof(entry));
    entry.format = ENTRY_FORMAT;
    entry.s.seq = s_next;
    entry.s.start_epoch = start_epoch;
    entry.s.start_uptime_s = start_uptime_s;
    entry.s.boot = s_boot;
    entry.s.duration_s = duration_s;
    device_settings_copy_text(entry.s.task, sizeof(entry.s.task), task);

    entry_key(entry.s.seq, key);
    esp_err_t err = nvs_set_blob(nvs, key, &entry, sizeof(entry));
    if (err == ESP_OK) {
        s_next++;
        err = save_counters(nvs);
    }
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Session not saved: %s", esp_err_to_name(err));
        return false;
    }
    ESP_LOGI(TAG, "Logged session %lu: %s, %lu s, start %lu", (unsigned long)entry.s.seq,
             entry.s.task, (unsigned long)duration_s, (unsigned long)start_epoch);
    return true;
}

size_t session_log_count(void)
{
    return s_ready ? (size_t)(s_next - s_head) : 0;
}

static bool read_entry(nvs_handle_t nvs, uint32_t seq, stored_entry_t *entry)
{
    char key[16];
    entry_key(seq, key);
    size_t len = sizeof(*entry);
    return nvs_get_blob(nvs, key, entry, &len) == ESP_OK && len == sizeof(*entry) &&
           entry->format == ENTRY_FORMAT && entry->s.seq == seq;
}

bool session_log_get(size_t index, logged_session_t *out)
{
    if (index >= session_log_count()) {
        return false;
    }
    nvs_handle_t nvs;
    if (!open_log(NVS_READONLY, &nvs)) {
        return false;
    }
    stored_entry_t entry;
    const bool ok = read_entry(nvs, s_head + (uint32_t)index, &entry);
    nvs_close(nvs);
    if (ok) {
        entry.s.task[sizeof(entry.s.task) - 1] = '\0';
        *out = entry.s;
    }
    return ok;
}

size_t session_log_ack(uint32_t upto)
{
    if (!s_ready || upto < s_head) {
        return 0;
    }
    const uint32_t last = upto < s_next ? upto : s_next - 1;
    nvs_handle_t nvs;
    if (!open_log(NVS_READWRITE, &nvs)) {
        return 0;
    }
    size_t deleted = 0;
    char key[16];
    for (uint32_t seq = s_head; seq <= last; seq++) {
        entry_key(seq, key);
        nvs_erase_key(nvs, key);
        deleted++;
    }
    s_head = last + 1;
    save_counters(nvs);
    nvs_commit(nvs);
    nvs_close(nvs);
    ESP_LOGI(TAG, "App saved sessions up to %lu: %u deleted, %u left", (unsigned long)upto,
             (unsigned)deleted, (unsigned)session_log_count());
    return deleted;
}

void session_log_fix_times(uint32_t now_epoch, uint32_t now_uptime_s)
{
    nvs_handle_t nvs;
    if (!open_log(NVS_READWRITE, &nvs)) {
        return;
    }
    size_t fixed = 0;
    const uint32_t from = s_first_this_boot > s_head ? s_first_this_boot : s_head;
    for (uint32_t seq = from; seq < s_next; seq++) {
        stored_entry_t entry;
        if (!read_entry(nvs, seq, &entry)) {
            continue;
        }
        logged_session_t *e = &entry.s;
        if (e->start_epoch == 0 && e->boot == s_boot && e->start_uptime_s <= now_uptime_s) {
            e->start_epoch = now_epoch - (now_uptime_s - e->start_uptime_s);
            char key[16];
            entry_key(seq, key);
            if (nvs_set_blob(nvs, key, &entry, sizeof(entry)) == ESP_OK) {
                fixed++;
            }
        }
    }
    if (fixed > 0) {
        nvs_commit(nvs);
        ESP_LOGI(TAG, "Clock set: start time filled in for %u session(s)", (unsigned)fixed);
    }
    nvs_close(nvs);
}
