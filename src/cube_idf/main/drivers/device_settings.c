// device_settings.c - port of drivers/dataTransfer.py (DeviceSettings), using NVS.
#include "device_settings.h"

#include <stdbool.h>
#include <string.h>

#include "esp_check.h"
#include "esp_log.h"
#include "nvs.h"

static const char *TAG = "settings";

#define NVS_NAMESPACE  "cube"

// Defaults (the SETTINGS dict in dataTransfer.py).
static const device_settings_t DEFAULT_SETTINGS = {
    .task = "Nothing",
    .mode = "RUNNING",
    .stopWatchPresetTime = 20 * 60,
    .RGBW = {255, 213, 128, 0},
    // LP5814 stages: rise, high hold, fall, low hold; code 13 = 4 seconds.
    // This is the 4-4-4-4 breathing pattern.
    .animation_pattern = {0x0D, 0x0D, 0x0D, 0x0D},
    .alarm_type = "nothing",
    // Until the phone app sends a routine, behave exactly as before:
    // box breathing for the whole session, stop at the goal.
    .breathe_time = BREATHE_WHOLE_SESSION,
    .breath_pattern = BREATH_BOX,
    .continue_after = false,
    .breath_sound = false,
};

void device_settings_copy_text(char *dest, size_t dest_size, const char *src)
{
    if (dest_size == 0) {
        return;
    }
    size_t len = strlen(src);
    if (len >= dest_size) {
        len = dest_size - 1;
        // Do not cut a multi-byte UTF-8 character in half: step back over
        // continuation bytes (10xxxxxx) to the start of the character.
        while (len > 0 && ((unsigned char)src[len] & 0xC0) == 0x80) {
            len--;
        }
    }
    memcpy(dest, src, len);
    dest[len] = '\0';
}

// Read one string; returns false (and leaves dest alone) if missing.
static bool load_str(nvs_handle_t nvs, const char *key, char *dest, size_t dest_size)
{
    char buf[SETTINGS_TASK_MAX_LEN];
    size_t len = sizeof(buf);
    if (nvs_get_str(nvs, key, buf, &len) != ESP_OK) {
        return false;
    }
    device_settings_copy_text(dest, dest_size, buf);
    return true;
}

// Read a 4-byte array; returns false (and leaves dest alone) if missing.
static bool load_four(nvs_handle_t nvs, const char *key, uint8_t dest[4])
{
    uint8_t buf[4];
    size_t len = sizeof(buf);
    if (nvs_get_blob(nvs, key, buf, &len) != ESP_OK || len != sizeof(buf)) {
        return false;
    }
    memcpy(dest, buf, sizeof(buf));
    return true;
}

void device_settings_load(device_settings_t *settings)
{
    *settings = DEFAULT_SETTINGS;

    nvs_handle_t nvs;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &nvs) != ESP_OK) {
        ESP_LOGW(TAG, "No saved settings. Writing defaults.");
        device_settings_save(settings);
        return;
    }

    bool complete = true;
    complete &= load_str(nvs, "task", settings->task, sizeof(settings->task));
    complete &= load_str(nvs, "mode", settings->mode, sizeof(settings->mode));
    complete &= load_str(nvs, "alarm_type", settings->alarm_type, sizeof(settings->alarm_type));
    complete &= load_four(nvs, "rgbw", settings->RGBW);

    if (nvs_get_u32(nvs, "preset", &settings->stopWatchPresetTime) != ESP_OK ||
        settings->stopWatchPresetTime == 0) {
        settings->stopWatchPresetTime = DEFAULT_SETTINGS.stopWatchPresetTime;
        complete = false;
    }

    uint8_t pattern[4];
    if (load_four(nvs, "pattern", pattern) &&
        pattern[0] <= 15 && pattern[1] <= 15 && pattern[2] <= 15 && pattern[3] <= 15) {
        memcpy(settings->animation_pattern, pattern, sizeof(pattern));
    } else {
        complete = false;
    }

    // Routine settings from the phone app (missing on cubes flashed before them).
    if (nvs_get_u32(nvs, "breathe", &settings->breathe_time) != ESP_OK) {
        settings->breathe_time = DEFAULT_SETTINGS.breathe_time;
        complete = false;
    }
    uint8_t value;
    if (nvs_get_u8(nvs, "bpattern", &value) == ESP_OK && value < BREATH_PATTERN_COUNT) {
        settings->breath_pattern = value;
    } else {
        complete = false;
    }
    if (nvs_get_u8(nvs, "continue", &value) == ESP_OK && value <= 1) {
        settings->continue_after = value == 1;
    } else {
        complete = false;
    }
    if (nvs_get_u8(nvs, "stopwatch", &value) == ESP_OK && value <= 1) {
        settings->stopwatch = value == 1;
    } else {
        complete = false;
    }
    if (nvs_get_u32(nvs, "colevery", &settings->color_every) != ESP_OK) {
        settings->color_every = 0;
        complete = false;
    }
    if (nvs_get_u8(nvs, "bsound", &value) == ESP_OK && value <= 1) {
        settings->breath_sound = value == 1;
    } else {
        settings->breath_sound = false;
        complete = false;
    }
    nvs_close(nvs);

    if (complete) {
        ESP_LOGI(TAG, "Settings loaded successfully.");
    } else {
        ESP_LOGW(TAG, "Some settings were missing; saving defaults for them.");
        device_settings_save(settings);
    }
}

// ---------- Mode slots ----------

// Stored as one NVS blob with a format number, so a future layout change can
// tell old data apart instead of misreading it.
// 1: before stopwatch mode (slots without stopwatch / color_every).
// 2: before breathing sounds (slots without breath_sound).
#define MODES_FORMAT  3

typedef struct {
    uint8_t format;
    mode_slots_t modes;
} stored_modes_t;

// Format 1, read once to keep a cube's modes when its firmware is updated.
typedef struct {
    bool used;
    char task[SETTINGS_TASK_MAX_LEN];
    uint32_t goal;
    uint32_t breathe_time;
    uint8_t rgbw[4];
    uint8_t breath_pattern;
    bool continue_after;
} mode_slot_v1_t;

typedef struct {
    uint8_t format;
    struct {
        uint8_t active;
        uint32_t version;
        mode_slot_v1_t slots[MODE_SLOTS];
    } modes;
} stored_modes_v1_t;

// Format 1 data -> current layout (timer modes). false if it isn't format 1.
static bool load_modes_v1(nvs_handle_t nvs, mode_slots_t *modes)
{
    stored_modes_v1_t old;
    size_t len = sizeof(old);
    if (nvs_get_blob(nvs, "modes", &old, &len) != ESP_OK || len != sizeof(old) || old.format != 1 ||
        old.modes.active >= MODE_SLOTS) {
        return false;
    }
    modes->active = old.modes.active;
    modes->version = old.modes.version;
    for (int i = 0; i < MODE_SLOTS; i++) {
        const mode_slot_v1_t *o = &old.modes.slots[i];
        mode_slot_t *n = &modes->slots[i];
        n->used = o->used;
        memcpy(n->task, o->task, sizeof(n->task));
        n->goal = o->goal;
        n->breathe_time = o->breathe_time;
        memcpy(n->rgbw, o->rgbw, sizeof(n->rgbw));
        n->breath_pattern = o->breath_pattern;
        n->continue_after = o->continue_after;
        n->stopwatch = false;
        n->color_every = 0;
        n->breath_sound = false;
    }
    return true;
}

// Format 2, read once to keep a cube's modes when its firmware is updated.
typedef struct {
    bool used;
    char task[SETTINGS_TASK_MAX_LEN];
    uint32_t goal;
    uint32_t breathe_time;
    uint8_t rgbw[4];
    uint8_t breath_pattern;
    bool continue_after;
    bool stopwatch;
    uint32_t color_every;
} mode_slot_v2_t;

typedef struct {
    uint8_t format;
    struct {
        uint8_t active;
        uint32_t version;
        mode_slot_v2_t slots[MODE_SLOTS];
    } modes;
} stored_modes_v2_t;

// Format 2 data -> current layout (breathing sounds off). false if it isn't format 2.
static bool load_modes_v2(nvs_handle_t nvs, mode_slots_t *modes)
{
    stored_modes_v2_t old;
    size_t len = sizeof(old);
    if (nvs_get_blob(nvs, "modes", &old, &len) != ESP_OK || len != sizeof(old) || old.format != 2 ||
        old.modes.active >= MODE_SLOTS) {
        return false;
    }
    modes->active = old.modes.active;
    modes->version = old.modes.version;
    for (int i = 0; i < MODE_SLOTS; i++) {
        const mode_slot_v2_t *o = &old.modes.slots[i];
        mode_slot_t *n = &modes->slots[i];
        n->used = o->used;
        memcpy(n->task, o->task, sizeof(n->task));
        n->goal = o->goal;
        n->breathe_time = o->breathe_time;
        memcpy(n->rgbw, o->rgbw, sizeof(n->rgbw));
        n->breath_pattern = o->breath_pattern;
        n->continue_after = o->continue_after;
        n->stopwatch = o->stopwatch;
        n->color_every = o->color_every;
        n->breath_sound = false;
    }
    return true;
}

void mode_slots_load(mode_slots_t *modes, const device_settings_t *current)
{
    memset(modes, 0, sizeof(*modes));
    nvs_handle_t nvs;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &nvs) == ESP_OK) {
        stored_modes_t stored;
        size_t len = sizeof(stored);
        const esp_err_t err = nvs_get_blob(nvs, "modes", &stored, &len);
        bool ok = err == ESP_OK && len == sizeof(stored) && stored.format == MODES_FORMAT &&
                  stored.modes.active < MODE_SLOTS;
        bool migrated = false;
        if (ok) {
            *modes = stored.modes;
        } else if (load_modes_v2(nvs, &stored.modes) || load_modes_v1(nvs, &stored.modes)) {
            *modes = stored.modes;
            ok = migrated = true;
        }
        nvs_close(nvs);
        if (ok) {
            for (int i = 0; i < MODE_SLOTS; i++) {
                modes->slots[i].task[SETTINGS_TASK_MAX_LEN - 1] = '\0';
                if (modes->slots[i].breath_pattern >= BREATH_PATTERN_COUNT) {
                    modes->slots[i].breath_pattern = BREATH_BOX;
                }
            }
            ESP_LOGI(TAG, "Mode slots loaded (active %u, version %lu).", modes->active,
                     (unsigned long)modes->version);
            if (migrated) {
                ESP_LOGW(TAG, "Mode slots were in the old format; saved in the new one.");
                mode_slots_save(modes);
            }
            return;
        }
    }
    // First time: the cube's current settings become slot 0.
    mode_slot_t *slot = &modes->slots[0];
    slot->used = true;
    device_settings_copy_text(slot->task, sizeof(slot->task), current->task);
    slot->goal = current->stopWatchPresetTime;
    slot->breathe_time = current->breathe_time;
    memcpy(slot->rgbw, current->RGBW, sizeof(slot->rgbw));
    slot->breath_pattern = current->breath_pattern;
    slot->continue_after = current->continue_after;
    slot->stopwatch = current->stopwatch;
    slot->color_every = current->color_every;
    slot->breath_sound = current->breath_sound;
    modes->active = 0;
    modes->version = 1;
    ESP_LOGW(TAG, "No mode slots saved; slot 1 = current settings.");
    mode_slots_save(modes);
}

esp_err_t mode_slots_save(const mode_slots_t *modes)
{
    stored_modes_t stored = {.format = MODES_FORMAT, .modes = *modes};
    nvs_handle_t nvs;
    ESP_RETURN_ON_ERROR(nvs_open(NVS_NAMESPACE, NVS_READWRITE, &nvs), TAG, "open");
    esp_err_t err = nvs_set_blob(nvs, "modes", &stored, sizeof(stored));
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Saving mode slots failed: %s", esp_err_to_name(err));
    }
    return err;
}

esp_err_t device_settings_save(const device_settings_t *settings)
{
    nvs_handle_t nvs;
    ESP_RETURN_ON_ERROR(nvs_open(NVS_NAMESPACE, NVS_READWRITE, &nvs), TAG, "open");

    esp_err_t err = nvs_set_str(nvs, "task", settings->task);
    if (err == ESP_OK) err = nvs_set_str(nvs, "mode", settings->mode);
    if (err == ESP_OK) err = nvs_set_str(nvs, "alarm_type", settings->alarm_type);
    if (err == ESP_OK) err = nvs_set_u32(nvs, "preset", settings->stopWatchPresetTime);
    if (err == ESP_OK) err = nvs_set_blob(nvs, "rgbw", settings->RGBW, 4);
    if (err == ESP_OK) err = nvs_set_blob(nvs, "pattern", settings->animation_pattern, 4);
    if (err == ESP_OK) err = nvs_set_u32(nvs, "breathe", settings->breathe_time);
    if (err == ESP_OK) err = nvs_set_u8(nvs, "bpattern", settings->breath_pattern);
    if (err == ESP_OK) err = nvs_set_u8(nvs, "continue", settings->continue_after ? 1 : 0);
    if (err == ESP_OK) err = nvs_set_u8(nvs, "stopwatch", settings->stopwatch ? 1 : 0);
    if (err == ESP_OK) err = nvs_set_u32(nvs, "colevery", settings->color_every);
    if (err == ESP_OK) err = nvs_set_u8(nvs, "bsound", settings->breath_sound ? 1 : 0);
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);

    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Save failed: %s", esp_err_to_name(err));
    }
    return err;
}
