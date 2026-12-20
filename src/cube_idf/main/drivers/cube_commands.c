// cube_commands.c - port of drivers/cubeCommands.py.
#include "cube_commands.h"

#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "cJSON.h"
#include "device_settings.h"   // device_settings_copy_text()

typedef struct {
    const char *keyword;
    cube_op_t op;
} simple_op_t;

// Commands that take no value.
static const simple_op_t SIMPLE_OPS[] = {
    {"start", CMD_START},
    {"reset", CMD_RESET},
    {"stop", CMD_STOP},
    {"toggle", CMD_TOGGLE},
    {"status", CMD_STATUS},
    {"perf", CMD_PERF},
    {"disconnect", CMD_DISCONNECT},
};

typedef enum { KEY_TASK_COLOR, KEY_TASK_TIME, KEY_TASK_NAME } setting_key_t;

typedef struct {
    const char *keyword;
    setting_key_t key;
} setting_keyword_t;

// Text commands that set one setting.
static const setting_keyword_t SETTING_KEYS[] = {
    {"color", KEY_TASK_COLOR},
    {"colour", KEY_TASK_COLOR},
    {"time", KEY_TASK_TIME},
    {"task", KEY_TASK_NAME},
};

#define COUNT_OF(array) (sizeof(array) / sizeof((array)[0]))

static bool fail(char *error, size_t error_size, const char *message)
{
    snprintf(error, error_size, "%s", message);
    return false;
}

// ---------- Small text helpers ----------

// True if data is valid UTF-8 with no NUL bytes (what bytes.decode() accepts,
// minus NUL, which a C string cannot hold).
static bool is_utf8_text(const uint8_t *data, size_t len)
{
    size_t i = 0;
    while (i < len) {
        const uint8_t c = data[i];
        size_t extra;
        uint32_t code;
        if (c == 0) {
            return false;
        } else if (c < 0x80) {
            i++;
            continue;
        } else if ((c & 0xE0) == 0xC0) {
            extra = 1;
            code = c & 0x1F;
        } else if ((c & 0xF0) == 0xE0) {
            extra = 2;
            code = c & 0x0F;
        } else if ((c & 0xF8) == 0xF0) {
            extra = 3;
            code = c & 0x07;
        } else {
            return false;
        }
        if (i + extra >= len) {
            return false;  // Character cut off at the end.
        }
        for (size_t k = 1; k <= extra; k++) {
            if ((data[i + k] & 0xC0) != 0x80) {
                return false;
            }
            code = (code << 6) | (data[i + k] & 0x3F);
        }
        // Reject overlong forms, UTF-16 surrogates and values past U+10FFFF.
        static const uint32_t min_code[4] = {0, 0x80, 0x800, 0x10000};
        if (code < min_code[extra] || (code >= 0xD800 && code <= 0xDFFF) || code > 0x10FFFF) {
            return false;
        }
        i += extra + 1;
    }
    return true;
}

// Python str.strip(): remove ASCII whitespace from both ends, in place.
static char *strip(char *text)
{
    while (isspace((unsigned char)*text)) {
        text++;
    }
    char *end = text + strlen(text);
    while (end > text && isspace((unsigned char)end[-1])) {
        end--;
    }
    *end = '\0';
    return text;
}

static void to_lower(char *text)
{
    for (; *text; text++) {
        *text = (char)tolower((unsigned char)*text);
    }
}

// Python int(text): optional sign and digits, nothing else. false if invalid.
static bool parse_int(const char *text, int64_t *value)
{
    if (*text == '\0') {
        return false;
    }
    char *end;
    errno = 0;
    const long long parsed = strtoll(text, &end, 10);
    if (errno != 0 || *end != '\0' || isspace((unsigned char)*text)) {
        return false;
    }
    *value = parsed;
    return true;
}

// ---------- Commands ----------

static void payload_clear(settings_payload_t *payload)
{
    memset(payload, 0, sizeof(*payload));
    payload->task_name_state = FIELD_ABSENT;
    payload->task_color_state = FIELD_ABSENT;
    payload->task_time_state = FIELD_ABSENT;
    payload->breathe_time_state = FIELD_ABSENT;
    payload->pattern_state = FIELD_ABSENT;
    payload->continue_state = FIELD_ABSENT;
    payload->stopwatch_state = FIELD_ABSENT;
    payload->color_every_state = FIELD_ABSENT;
    payload->sound_state = FIELD_ABSENT;
}

static bool make_focus(cube_command_t *cmd, char *error, size_t error_size)
{
    if (cmd->payload.task_time_state != FIELD_VALID || cmd->payload.task_time <= 0) {
        return fail(error, error_size, "focus time must be a positive whole number of seconds");
    }
    cmd->op = CMD_FOCUS;
    return true;
}

// text is modified (lower-cased in place).
static bool parse_text(char *text, cube_command_t *cmd, char *error, size_t error_size)
{
    // keyword, _, rest = text.partition(" ")
    char *keyword = text;
    const char *rest = "";
    char *space = strchr(text, ' ');
    if (space != NULL) {
        *space = '\0';
        rest = strip(space + 1);
    }
    to_lower(keyword);

    payload_clear(&cmd->payload);

    if (strcmp(keyword, "perf") == 0 && strcasecmp(rest, "reset") == 0) {
        cmd->op = CMD_PERF_RESET;
        return true;
    }

    if (strcmp(keyword, "focus") == 0) {
        int64_t seconds;
        if (!parse_int(rest, &seconds)) {
            return fail(error, error_size, "focus needs whole seconds, e.g. focus 1500");
        }
        cmd->payload.task_time_state = FIELD_VALID;
        cmd->payload.task_time = seconds;
        return make_focus(cmd, error, error_size);
    }

    for (size_t i = 0; i < COUNT_OF(SIMPLE_OPS); i++) {
        if (strcmp(keyword, SIMPLE_OPS[i].keyword) == 0 && rest[0] == '\0') {
            cmd->op = SIMPLE_OPS[i].op;
            return true;
        }
    }

    for (size_t i = 0; i < COUNT_OF(SETTING_KEYS); i++) {
        if (strcmp(keyword, SETTING_KEYS[i].keyword) != 0) {
            continue;
        }
        if (rest[0] == '\0') {
            snprintf(error, error_size, "%s needs a value", keyword);
            return false;
        }
        settings_payload_t *payload = &cmd->payload;
        switch (SETTING_KEYS[i].key) {
        case KEY_TASK_TIME:
            if (!parse_int(rest, &payload->task_time)) {
                return fail(error, error_size, "time must be whole seconds");
            }
            payload->task_time_state = FIELD_VALID;
            break;
        case KEY_TASK_COLOR:
            device_settings_copy_text(payload->task_color, sizeof(payload->task_color), rest);
            payload->task_color_state = FIELD_VALID;
            break;
        case KEY_TASK_NAME:
            device_settings_copy_text(payload->task_name, sizeof(payload->task_name), rest);
            payload->task_name_state = FIELD_VALID;
            break;
        }
        cmd->op = CMD_SETTINGS;
        return true;
    }

    char shown[61];  // Keep the message short, cut at a whole UTF-8 character.
    device_settings_copy_text(shown, sizeof(shown), keyword);
    snprintf(error, error_size, "unknown command: %s", shown);
    return false;
}

// Copy task_name / task_color / task_time out of a JSON object.
static void read_payload(const cJSON *obj, settings_payload_t *payload)
{
    payload_clear(payload);

    const cJSON *name = cJSON_GetObjectItemCaseSensitive(obj, "task_name");
    if (name != NULL) {
        if (cJSON_IsString(name)) {
            device_settings_copy_text(payload->task_name, sizeof(payload->task_name),
                                      name->valuestring);
            payload->task_name_state = FIELD_VALID;
        } else {
            payload->task_name_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *color = cJSON_GetObjectItemCaseSensitive(obj, "task_color");
    if (color != NULL) {
        if (cJSON_IsString(color)) {
            device_settings_copy_text(payload->task_color, sizeof(payload->task_color),
                                      color->valuestring);
            payload->task_color_state = FIELD_VALID;
        } else {
            payload->task_color_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *time = cJSON_GetObjectItemCaseSensitive(obj, "task_time");
    if (time != NULL) {
        // Whole numbers only (Python checked isinstance(task_time, int)).
        const double value = cJSON_IsNumber(time) ? time->valuedouble : NAN;
        if (isfinite(value) && value == floor(value) && fabs(value) < 9.0e15) {
            payload->task_time = (int64_t)value;
            payload->task_time_state = FIELD_VALID;
        } else {
            payload->task_time_state = FIELD_WRONG_TYPE;
        }
    }

    // ---- Routine settings from the phone app ----

    const cJSON *breathe = cJSON_GetObjectItemCaseSensitive(obj, "breathe_time");
    if (breathe != NULL) {
        const double value = cJSON_IsNumber(breathe) ? breathe->valuedouble : NAN;
        if (isfinite(value) && value == floor(value) && fabs(value) < 9.0e15) {
            payload->breathe_time = (int64_t)value;
            payload->breathe_time_state = FIELD_VALID;
        } else {
            payload->breathe_time_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *pattern = cJSON_GetObjectItemCaseSensitive(obj, "pattern");
    if (pattern != NULL) {
        if (cJSON_IsString(pattern)) {
            device_settings_copy_text(payload->pattern, sizeof(payload->pattern), pattern->valuestring);
            payload->pattern_state = FIELD_VALID;
        } else {
            payload->pattern_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *keep_going = cJSON_GetObjectItemCaseSensitive(obj, "continue");
    if (keep_going != NULL) {
        if (cJSON_IsBool(keep_going)) {
            payload->continue_after = cJSON_IsTrue(keep_going);
            payload->continue_state = FIELD_VALID;
        } else {
            payload->continue_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *sound = cJSON_GetObjectItemCaseSensitive(obj, "sound");
    if (sound != NULL) {
        if (cJSON_IsBool(sound)) {
            payload->breath_sound = cJSON_IsTrue(sound);
            payload->sound_state = FIELD_VALID;
        } else {
            payload->sound_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *stopwatch = cJSON_GetObjectItemCaseSensitive(obj, "stopwatch");
    if (stopwatch != NULL) {
        if (cJSON_IsBool(stopwatch)) {
            payload->stopwatch = cJSON_IsTrue(stopwatch);
            payload->stopwatch_state = FIELD_VALID;
        } else {
            payload->stopwatch_state = FIELD_WRONG_TYPE;
        }
    }

    const cJSON *every = cJSON_GetObjectItemCaseSensitive(obj, "color_every");
    if (every != NULL) {
        const double value = cJSON_IsNumber(every) ? every->valuedouble : NAN;
        if (isfinite(value) && value == floor(value) && fabs(value) < 9.0e15) {
            payload->color_every = (int64_t)value;
            payload->color_every_state = FIELD_VALID;
        } else {
            payload->color_every_state = FIELD_WRONG_TYPE;
        }
    }
}

// A whole number from a JSON field. false if missing or not a whole number.
static bool json_int(const cJSON *obj, const char *key, int64_t *value)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(obj, key);
    const double v = cJSON_IsNumber(item) ? item->valuedouble : NAN;
    if (!isfinite(v) || v != floor(v) || fabs(v) >= 9.0e15) {
        return false;
    }
    *value = (int64_t)v;
    return true;
}

static bool parse_json(const char *text, cube_command_t *cmd, char *error, size_t error_size)
{
    cJSON *obj = cJSON_Parse(text);
    if (obj == NULL) {
        return fail(error, error_size, "invalid JSON");
    }
    bool ok;
    const cJSON *op = cJSON_GetObjectItemCaseSensitive(obj, "cmd");

    cmd->slot = -1;
    cmd->clear = false;
    cmd->number = 0;
    cmd->has_id = json_int(obj, "id", &cmd->id);

    if (!cJSON_IsObject(obj)) {
        ok = fail(error, error_size, "JSON command must be an object");
    } else if (op != NULL && !cJSON_IsNull(op)) {
        if (!cJSON_IsString(op)) {
            ok = fail(error, error_size, "cmd must be a string");
        } else if (strcasecmp(op->valuestring, "focus") == 0) {
            read_payload(obj, &cmd->payload);
            ok = make_focus(cmd, error, error_size);
        } else if (strcasecmp(op->valuestring, "mode") == 0) {
            read_payload(obj, &cmd->payload);
            cmd->op = CMD_MODE;
            cmd->clear = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(obj, "clear"));
            ok = json_int(obj, "slot", &cmd->slot) || fail(error, error_size, "mode needs a whole-number slot");
        } else if (strcasecmp(op->valuestring, "select") == 0) {
            payload_clear(&cmd->payload);
            cmd->op = CMD_SELECT;
            ok = json_int(obj, "slot", &cmd->slot) || fail(error, error_size, "select needs a whole-number slot");
        } else if (strcasecmp(op->valuestring, "clock") == 0) {
            payload_clear(&cmd->payload);
            cmd->op = CMD_CLOCK;
            ok = json_int(obj, "epoch", &cmd->number) || fail(error, error_size, "clock needs epoch seconds");
        } else if (strcasecmp(op->valuestring, "ack") == 0) {
            payload_clear(&cmd->payload);
            cmd->op = CMD_ACK;
            ok = json_int(obj, "upto", &cmd->number) || fail(error, error_size, "ack needs upto");
        } else {
            // {"cmd": "<text command>"}: same as sending the text itself.
            char op_text[MAX_COMMAND_BYTES + 1];
            snprintf(op_text, sizeof(op_text), "%s", op->valuestring);
            ok = parse_text(op_text, cmd, error, error_size);
        }
    } else {
        // No "cmd": a settings payload in the server's format.
        read_payload(obj, &cmd->payload);
        cmd->op = CMD_SETTINGS;
        ok = true;
    }

    cJSON_Delete(obj);
    return ok;
}

bool parse_command(const uint8_t *data, size_t len, cube_command_t *cmd,
                   char *error, size_t error_size)
{
    if (len == 0) {
        return fail(error, error_size, "empty command");
    }
    if (len > MAX_COMMAND_BYTES) {
        return fail(error, error_size, "command too long");
    }
    if (!is_utf8_text(data, len)) {
        return fail(error, error_size, "command is not UTF-8");
    }

    char buf[MAX_COMMAND_BYTES + 1];
    memcpy(buf, data, len);
    buf[len] = '\0';
    char *text = strip(buf);
    if (text[0] == '\0') {
        return fail(error, error_size, "empty command");
    }

    memset(cmd, 0, sizeof(*cmd));
    cmd->slot = -1;
    if (text[0] == '{') {
        return parse_json(text, cmd, error, error_size);
    }
    return parse_text(text, cmd, error, error_size);
}

const char *cube_op_name(cube_op_t op)
{
    switch (op) {
    case CMD_START:      return "start";
    case CMD_RESET:      return "reset";
    case CMD_STOP:       return "stop";
    case CMD_TOGGLE:     return "toggle";
    case CMD_STATUS:     return "status";
    case CMD_PERF:       return "perf";
    case CMD_PERF_RESET: return "perf_reset";
    case CMD_DISCONNECT: return "disconnect";
    case CMD_FOCUS:      return "focus";
    case CMD_SETTINGS:   return "settings";
    case CMD_MODE:       return "mode";
    case CMD_SELECT:     return "select";
    case CMD_CLOCK:      return "clock";
    case CMD_ACK:        return "ack";
    }
    return "?";
}
