// ble_manager.c - port of drivers/bleManager.py using the ESP-IDF NimBLE stack.
#include "ble_manager.h"

#include <stdio.h>
#include <string.h>

#include "cube_time.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

static const char *TAG = "ble";

// Radio start-up retries (start-up right after a stop can fail).
#define RADIO_UP_ATTEMPTS    4
#define RADIO_UP_RETRY_MS    300
#define PREFERRED_MTU        185
#define NO_CONNECTION        BLE_HS_CONN_HANDLE_NONE
// Advertising interval units are 0.625 ms.
#define ADV_INTERVAL_UNITS(ms)  ((ms) * 1000 / 625)

// UUIDs are written least-significant byte first, i.e. the text form reversed.
// 6e2a0001-8f3b-4c1a-9b4e-2f1c0b5e7a10
static const ble_uuid128_t SERVICE_UUID = BLE_UUID128_INIT(
    0x10, 0x7a, 0x5e, 0x0b, 0x1c, 0x2f, 0x4e, 0x9b,
    0x1a, 0x4c, 0x3b, 0x8f, 0x01, 0x00, 0x2a, 0x6e);
// 6e2a0002-8f3b-4c1a-9b4e-2f1c0b5e7a10
static const ble_uuid128_t COMMAND_UUID = BLE_UUID128_INIT(
    0x10, 0x7a, 0x5e, 0x0b, 0x1c, 0x2f, 0x4e, 0x9b,
    0x1a, 0x4c, 0x3b, 0x8f, 0x02, 0x00, 0x2a, 0x6e);
// 6e2a0003-8f3b-4c1a-9b4e-2f1c0b5e7a10
static const ble_uuid128_t STATUS_UUID = BLE_UUID128_INIT(
    0x10, 0x7a, 0x5e, 0x0b, 0x1c, 0x2f, 0x4e, 0x9b,
    0x1a, 0x4c, 0x3b, 0x8f, 0x03, 0x00, 0x2a, 0x6e);
// 6e2a0004-8f3b-4c1a-9b4e-2f1c0b5e7a10 (read: logged sessions waiting for the app)
static const ble_uuid128_t SESSIONS_UUID = BLE_UUID128_INIT(
    0x10, 0x7a, 0x5e, 0x0b, 0x1c, 0x2f, 0x4e, 0x9b,
    0x1a, 0x4c, 0x3b, 0x8f, 0x04, 0x00, 0x2a, 0x6e);

// ---- Settings from ble_manager_init() ----
static char s_name[32];
static uint32_t s_adv_interval_ms;
static uint32_t s_idle_disconnect_ms;
static bool (*s_submit_command)(const cube_command_t *cmd);

// ---- Main-loop state (only touched by the main task) ----
static bool s_wanted;            // Radio requested (USB present or a window is open).
static int64_t s_window_ms;      // Window length; 0 = no timeout (USB power).
static bool s_radio_on;
static int s_up_attempts;
static int64_t s_next_attempt_ms;

// ---- Shared with the NimBLE task (always under s_lock) ----
static SemaphoreHandle_t s_lock;
static char s_status_json[BLE_STATUS_MAX_LEN] = "{}";
static size_t s_status_len = 2;
static char s_sessions_json[BLE_SESSIONS_MAX_LEN] = "{}";
static size_t s_sessions_len = 2;
static uint16_t s_conn_handle = NO_CONNECTION;
static bool s_subscribed;        // Phone enabled Status notifications.
static bool s_status_requested;
static char s_pending_result[BLE_RESULT_MAX_LEN];
static int64_t s_last_activity_ms;   // Window request, connect, disconnect or command.

// ---- NimBLE task only ----
static uint8_t s_own_addr_type;
static uint16_t s_status_val_handle;   // Filled in when the GATT table is registered.

static void start_advertising(void);

// ---------- Helpers shared by both tasks ----------

static void lock(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void unlock(void)
{
    xSemaphoreGive(s_lock);
}

static void note_activity(void)
{
    lock();
    s_last_activity_ms = ticks_ms();
    unlock();
}

static void request_status(void)
{
    lock();
    s_status_requested = true;
    unlock();
}

static void set_pending_result(const char *result)
{
    lock();
    snprintf(s_pending_result, sizeof(s_pending_result), "%s", result);
    unlock();
}

// ---------- Command handling (NimBLE task; short, no I2C / flash / LEDs) ----------

static void handle_write(uint16_t conn_handle, const uint8_t *data, size_t len)
{
    note_activity();
    cube_command_t cmd;
    char error[COMMAND_ERROR_MAX_LEN];
    if (!parse_command(data, len, &cmd, error, sizeof(error))) {
        char result[BLE_RESULT_MAX_LEN];
        snprintf(result, sizeof(result), "error: %s", error);
        set_pending_result(result);
        return;
    }

    switch (cmd.op) {
    case CMD_STATUS:
        request_status();
        break;
    case CMD_PERF:
    case CMD_PERF_RESET:
        set_pending_result("perf: not available in the C firmware");
        break;
    case CMD_DISCONNECT:
        ble_gap_terminate(conn_handle, BLE_ERR_REM_USER_CONN_TERM);
        break;
    default:
        if (!s_submit_command(&cmd)) {
            set_pending_result("error: busy");
        }
        break;
    }
}

// ---------- GATT ----------

static int command_access(uint16_t conn_handle, uint16_t attr_handle,
                          struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    const uint16_t len = OS_MBUF_PKTLEN(ctxt->om);
    if (len > MAX_COMMAND_BYTES) {
        set_pending_result("error: command too long");
        return 0;
    }
    uint8_t data[MAX_COMMAND_BYTES];
    uint16_t copied = 0;
    if (ble_hs_mbuf_to_flat(ctxt->om, data, sizeof(data), &copied) != 0) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    handle_write(conn_handle, data, copied);
    return 0;
}

static int status_access(uint16_t conn_handle, uint16_t attr_handle,
                         struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    if (ctxt->op != BLE_GATT_ACCESS_OP_READ_CHR) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    // Append the whole value; NimBLE handles the offset of long reads.
    lock();
    const int rc = os_mbuf_append(ctxt->om, s_status_json, s_status_len);
    unlock();
    return rc == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int sessions_access(uint16_t conn_handle, uint16_t attr_handle,
                           struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    if (ctxt->op != BLE_GATT_ACCESS_OP_READ_CHR) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    note_activity();
    lock();
    const int rc = os_mbuf_append(ctxt->om, s_sessions_json, s_sessions_len);
    unlock();
    return rc == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static const struct ble_gatt_svc_def GATT_SERVICES[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &SERVICE_UUID.u,
        .characteristics = (struct ble_gatt_chr_def[]){
            {
                .uuid = &COMMAND_UUID.u,
                .access_cb = command_access,
                .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP,
            },
            {
                .uuid = &STATUS_UUID.u,
                .access_cb = status_access,
                .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY,
                .val_handle = &s_status_val_handle,
            },
            {
                .uuid = &SESSIONS_UUID.u,
                .access_cb = sessions_access,
                .flags = BLE_GATT_CHR_F_READ,
            },
            {0},  // End of characteristics.
        },
    },
    {0},  // End of services.
};

// ---------- GAP (NimBLE task) ----------

static int gap_event(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status == 0) {
            ESP_LOGI(TAG, "BLE connected");
            lock();
            s_conn_handle = event->connect.conn_handle;
            s_subscribed = false;
            s_status_requested = true;  // Fresh status for the new client.
            s_last_activity_ms = ticks_ms();
            unlock();
        } else {
            start_advertising();        // Connection failed; advertise again.
        }
        break;

    case BLE_GAP_EVENT_DISCONNECT:
        ESP_LOGI(TAG, "BLE disconnected (reason 0x%02x)", event->disconnect.reason);
        lock();
        s_conn_handle = NO_CONNECTION;
        s_subscribed = false;
        s_last_activity_ms = ticks_ms();  // A full window to reconnect.
        unlock();
        start_advertising();            // Let the phone reconnect.
        break;

    case BLE_GAP_EVENT_ADV_COMPLETE:
        start_advertising();
        break;

    case BLE_GAP_EVENT_SUBSCRIBE:
        if (event->subscribe.attr_handle == s_status_val_handle) {
            lock();
            s_subscribed = event->subscribe.cur_notify;
            s_status_requested = s_status_requested || s_subscribed;
            unlock();
        }
        break;

    case BLE_GAP_EVENT_MTU:
        ESP_LOGI(TAG, "MTU = %d", event->mtu.value);
        break;

    default:
        break;
    }
    return 0;
}

// Name in the advertisement, service UUID in the scan response: the same
// layout aioble produced (both do not fit in one 31-byte packet).
static void start_advertising(void)
{
    struct ble_hs_adv_fields fields = {0};
    fields.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    fields.name = (uint8_t *)s_name;
    fields.name_len = strlen(s_name);
    fields.name_is_complete = 1;
    int rc = ble_gap_adv_set_fields(&fields);
    if (rc != 0) {
        ESP_LOGE(TAG, "advertising data failed: %d", rc);
        return;
    }

    struct ble_hs_adv_fields response = {0};
    response.uuids128 = &SERVICE_UUID;
    response.num_uuids128 = 1;
    response.uuids128_is_complete = 1;
    rc = ble_gap_adv_rsp_set_fields(&response);
    if (rc != 0) {
        ESP_LOGE(TAG, "scan response failed: %d", rc);
        return;
    }

    struct ble_gap_adv_params params = {0};
    params.conn_mode = BLE_GAP_CONN_MODE_UND;
    params.disc_mode = BLE_GAP_DISC_MODE_GEN;
    params.itvl_min = ADV_INTERVAL_UNITS(s_adv_interval_ms);
    params.itvl_max = ADV_INTERVAL_UNITS(s_adv_interval_ms);
    rc = ble_gap_adv_start(s_own_addr_type, NULL, BLE_HS_FOREVER, &params, gap_event, NULL);
    if (rc != 0 && rc != BLE_HS_EALREADY) {
        ESP_LOGW(TAG, "advertising start failed: %d", rc);
    }
}

static void on_sync(void)
{
    ble_hs_util_ensure_addr(0);
    ble_hs_id_infer_auto(0, &s_own_addr_type);
    ESP_LOGI(TAG, "Advertising as %s", s_name);
    start_advertising();
}

static void on_reset(int reason)
{
    ESP_LOGW(TAG, "NimBLE reset, reason %d", reason);
}

static void host_task(void *param)
{
    nimble_port_run();            // Returns after nimble_port_stop().
    nimble_port_freertos_deinit();
}

// ---------- Radio power (main task) ----------

static esp_err_t radio_up(void)
{
    esp_err_t err = nimble_port_init();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "BLE start failed: %s", esp_err_to_name(err));
        return err;
    }

    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;

    ble_svc_gap_init();
    ble_svc_gatt_init();
    int rc = ble_gatts_count_cfg(GATT_SERVICES);
    if (rc == 0) {
        rc = ble_gatts_add_svcs(GATT_SERVICES);
    }
    if (rc == 0) {
        rc = ble_svc_gap_device_name_set(s_name);
    }
    if (rc != 0) {
        ESP_LOGE(TAG, "GATT setup failed: %d", rc);
        nimble_port_deinit();
        return ESP_FAIL;
    }
    ble_att_set_preferred_mtu(PREFERRED_MTU);

    lock();
    s_conn_handle = NO_CONNECTION;
    s_subscribed = false;
    s_status_requested = true;    // Publish the current status once up.
    unlock();

    nimble_port_freertos_init(host_task);
    s_radio_on = true;
    return ESP_OK;
}

static void radio_down(void)
{
    // Stops advertising, drops any connection and ends the host task.
    if (nimble_port_stop() == 0) {
        nimble_port_deinit();     // Also powers the controller down.
    } else {
        ESP_LOGE(TAG, "BLE stop failed");
    }
    lock();
    s_conn_handle = NO_CONNECTION;
    s_subscribed = false;
    unlock();
    s_radio_on = false;
    ESP_LOGI(TAG, "BLE radio off");
}

// ---------- Public API (main task) ----------

void ble_manager_init(const ble_manager_config_t *config)
{
    snprintf(s_name, sizeof(s_name), "%s", config->name);
    s_adv_interval_ms = config->adv_interval_ms;
    s_idle_disconnect_ms = config->idle_disconnect_ms;
    s_submit_command = config->submit_command;
    s_lock = xSemaphoreCreateMutex();
    configASSERT(s_lock != NULL);
}

void ble_manager_request_window(const char *reason, uint32_t window_ms)
{
    if (!s_radio_on && !s_wanted && reason != NULL) {
        ESP_LOGI(TAG, "BLE advertising requested: %s", reason);
    }
    // A window never shortens "no timeout" (USB power).
    const bool unlimited_now = s_wanted && s_window_ms == 0;
    if (!unlimited_now) {
        s_window_ms = window_ms;
    }
    if (!s_wanted) {
        s_up_attempts = 0;
        s_next_attempt_ms = 0;
    }
    s_wanted = true;
    note_activity();
}

// Timed window: power down once nothing happened for s_window_ms, and drop
// a connection that has been silent for s_idle_disconnect_ms.
static void check_window(void)
{
    if (!s_wanted || s_window_ms == 0) {
        return;
    }
    lock();
    const uint16_t conn_handle = s_conn_handle;
    const int64_t idle_ms = ticks_ms() - s_last_activity_ms;
    unlock();

    if (conn_handle == NO_CONNECTION) {
        if (idle_ms >= s_window_ms) {
            ESP_LOGI(TAG, "BLE window over");
            s_wanted = false;
        }
    } else if (s_idle_disconnect_ms > 0 && idle_ms >= s_idle_disconnect_ms) {
        ESP_LOGI(TAG, "BLE link idle; disconnecting");
        note_activity();   // Do not ask twice while the link closes.
        ble_gap_terminate(conn_handle, BLE_ERR_REM_USER_CONN_TERM);
    }
}

void ble_manager_stop_radio(const char *reason)
{
    if (s_radio_on && reason != NULL) {
        ESP_LOGI(TAG, "BLE stopping: %s", reason);
    }
    s_wanted = false;
}

void ble_manager_process(bool quiet)
{
    if (s_radio_on) {
        check_window();
    }
    if (!s_wanted && s_radio_on) {
        radio_down();
        return;
    }
    if (!s_wanted || s_radio_on) {
        return;
    }

    // Radio start-up blocks the CPU, so let a tap finish first.
    if (!quiet || ticks_ms() < s_next_attempt_ms) {
        return;
    }
    if (radio_up() == ESP_OK) {
        s_up_attempts = 0;
        return;
    }
    s_up_attempts++;
    if (s_up_attempts >= RADIO_UP_ATTEMPTS) {
        // Never let BLE take the cube down: give up until the next request.
        ESP_LOGE(TAG, "BLE could not start; staying off until USB is plugged in again");
        s_wanted = false;
        s_up_attempts = 0;
    } else {
        s_next_attempt_ms = ticks_ms() + RADIO_UP_RETRY_MS;
    }
}

bool ble_manager_busy(void)
{
    return s_radio_on || s_wanted;
}

bool ble_manager_is_connected(void)
{
    if (s_lock == NULL) {
        return false;  // ble_manager_init() not called (BLE disabled).
    }
    lock();
    const bool connected = s_conn_handle != NO_CONNECTION;
    unlock();
    return connected;
}

void ble_manager_set_sessions(const char *json)
{
    if (s_lock == NULL) {
        return;
    }
    size_t len = strlen(json);
    if (len >= sizeof(s_sessions_json)) {
        ESP_LOGW(TAG, "sessions JSON too long (%u bytes); cut", (unsigned)len);
        len = sizeof(s_sessions_json) - 1;
    }
    lock();
    memcpy(s_sessions_json, json, len);
    s_sessions_json[len] = '\0';
    s_sessions_len = len;
    unlock();
}

void ble_manager_set_status(const char *json, bool notify)
{
    if (s_lock == NULL) {
        return;
    }
    size_t len = strlen(json);
    if (len >= sizeof(s_status_json)) {
        ESP_LOGW(TAG, "status too long (%u bytes); cut", (unsigned)len);
        len = sizeof(s_status_json) - 1;
    }

    lock();
    memcpy(s_status_json, json, len);
    s_status_json[len] = '\0';
    s_status_len = len;
    const uint16_t conn_handle = s_conn_handle;
    const bool subscribed = s_subscribed;
    unlock();

    if (!notify || !s_radio_on || conn_handle == NO_CONNECTION || !subscribed) {
        return;
    }
    const uint16_t mtu = ble_att_mtu(conn_handle);
    if (mtu > 3 && len > (size_t)(mtu - 3)) {
        len = mtu - 3;
    }
    struct os_mbuf *om = ble_hs_mbuf_from_flat(json, len);
    if (om == NULL) {
        ESP_LOGW(TAG, "no memory for status notification");
        return;
    }
    const int rc = ble_gatts_notify_custom(conn_handle, s_status_val_handle, om);
    if (rc != 0) {
        ESP_LOGW(TAG, "status notify failed: %d", rc);
    }
}

bool ble_manager_take_status_request(void)
{
    if (s_lock == NULL) {
        return false;
    }
    lock();
    const bool requested = s_status_requested;
    s_status_requested = false;
    unlock();
    return requested;
}

bool ble_manager_take_result(char *out, size_t out_size)
{
    if (s_lock == NULL) {
        return false;
    }
    lock();
    const bool have_result = s_pending_result[0] != '\0';
    if (have_result) {
        snprintf(out, out_size, "%s", s_pending_result);
        s_pending_result[0] = '\0';
    }
    unlock();
    return have_result;
}
