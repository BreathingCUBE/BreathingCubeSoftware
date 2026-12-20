// lsm6dsl.c - port of drivers/lsm6dsl.py.
#include "lsm6dsl.h"

#include "cube_time.h"
#include "esp_check.h"
#include "esp_log.h"

static const char *TAG = "lsm6dsl";

// ---- Registers ----
#define WHO_AM_I            0x0F
#define CTRL1_XL            0x10
#define CTRL2_G             0x11
#define CTRL3_C             0x12
#define CTRL6_C             0x15
#define FIFO_CTRL1          0x06
#define FIFO_CTRL2          0x07
#define FIFO_CTRL3          0x08
#define FIFO_CTRL4          0x09
#define FIFO_CTRL5          0x0A
#define FIFO_STATUS1        0x3A
#define FIFO_DATA_OUT_L     0x3E
#define TAP_SRC             0x1C
#define OUTX_L_XL           0x28
#define TAP_CFG             0x58
#define TAP_THS_6D          0x59
#define INT_DUR2            0x5A
#define WAKE_UP_THS         0x5B
#define MD1_CFG             0x5E

#define WHO_AM_I_VALUE      0x6A
#define CTRL3_C_BDU_IF_INC  0x44   // BDU = bit 6, IF_INC = bit 2.
#define CTRL3_C_H_LACTIVE_PP_OD 0x30  // Bits cleared = INT active-high, push-pull.
#define CTRL6_C_XL_HM_MODE  0x10   // Bit cleared = accelerometer high-performance.
#define INT1_SINGLE_TAP     0x40
#define FIFO_CTRL4_STOP_ON_FTH 0x80   // FIFO depth limited to the threshold level.
#define FIFO_CTRL3_XL_ONLY  0x01   // Accelerometer in the FIFO, no decimation; no gyro.
#define FIFO_CTRL5_416HZ_CONTINUOUS ((0x6 << 3) | 0x6)   // Oldest reading dropped when full.
#define FIFO_CTRL5_416HZ_FIFO       ((0x6 << 3) | 0x1)   // Stops when full: nothing overwritten.

#define XL_ODR_OFF          0x00
#define XL_ODR_104HZ        0x40
#define XL_FS_2G            0x00
#define G_ODR_OFF           0x00
#define G_ODR_104HZ         0x40
#define G_FS_245DPS         0x00

#define I2C_TIMEOUT_MS      50

static esp_err_t write_reg(lsm6dsl_t *imu, uint8_t reg, uint8_t value)
{
    const uint8_t buf[2] = {reg, value};
    return i2c_master_transmit(imu->dev, buf, sizeof(buf), I2C_TIMEOUT_MS);
}

static esp_err_t read_regs(lsm6dsl_t *imu, uint8_t reg, uint8_t *out, size_t length)
{
    return i2c_master_transmit_receive(imu->dev, &reg, 1, out, length, I2C_TIMEOUT_MS);
}

static esp_err_t read_reg(lsm6dsl_t *imu, uint8_t reg, uint8_t *value)
{
    return read_regs(imu, reg, value, 1);
}

esp_err_t lsm6dsl_create(lsm6dsl_t *imu, i2c_master_bus_handle_t bus, uint8_t addr)
{
    const i2c_device_config_t config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = 400000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bus, &config, &imu->dev), TAG, "add device");

    uint8_t who = 0;
    ESP_RETURN_ON_ERROR(read_reg(imu, WHO_AM_I, &who), TAG, "WHO_AM_I read failed");
    ESP_LOGI(TAG, "WHO_AM_I = 0x%02X", who);
    if (who != WHO_AM_I_VALUE) {
        ESP_LOGE(TAG, "LSM6DSL not found. WHO_AM_I = 0x%02X, expected 0x6A", who);
        return ESP_ERR_NOT_FOUND;
    }
    return ESP_OK;
}

esp_err_t lsm6dsl_init(lsm6dsl_t *imu)
{
    // Enable BDU and auto-increment.
    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL3_C, CTRL3_C_BDU_IF_INC), TAG, "CTRL3_C");
    // Default setup: accel 104 Hz +/-2 g, gyro 104 Hz 245 dps.
    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL1_XL, XL_ODR_104HZ | XL_FS_2G), TAG, "CTRL1_XL");
    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL2_G, G_ODR_104HZ | G_FS_245DPS), TAG, "CTRL2_G");

    ESP_RETURN_ON_ERROR(lsm6dsl_enable_single_tap_int1(imu), TAG, "tap setup");
    sleep_ms(100);
    return ESP_OK;
}

esp_err_t lsm6dsl_enable_single_tap_int1(lsm6dsl_t *imu)
{
    uint8_t value;

    ESP_RETURN_ON_ERROR(write_reg(imu, MD1_CFG, 0x00), TAG, "MD1_CFG off");  // No routing while configuring.

    // Active-high, push-pull; keep BDU and auto-increment.
    ESP_RETURN_ON_ERROR(read_reg(imu, CTRL3_C, &value), TAG, "CTRL3_C read");
    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL3_C, value & ~CTRL3_C_H_LACTIVE_PP_OD), TAG, "CTRL3_C");

    // Accelerometer high-performance mode.
    ESP_RETURN_ON_ERROR(read_reg(imu, CTRL6_C, &value), TAG, "CTRL6_C read");
    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL6_C, value & ~CTRL6_C_XL_HM_MODE), TAG, "CTRL6_C");

    ESP_RETURN_ON_ERROR(write_reg(imu, CTRL1_XL, 0x60), TAG, "CTRL1_XL");  // 416 Hz, +/-2 g
    // Tap interrupt enabled on X, Y and Z (bits 3-1), LIR set, so taps on
    // the top and on the sides are both caught (which face it was comes
    // from the FIFO, see lsm6dsl_fifo_read).
    // Measured with Z only: INT1 is still only an ~11 ms pulse per tap; the
    // axis bit in TAP_SRC is what stays set until read (LSM6DSL_TAP_SRC_AXES).
    ESP_RETURN_ON_ERROR(write_reg(imu, TAP_CFG, 0x8F), TAG, "TAP_CFG");
    ESP_RETURN_ON_ERROR(lsm6dsl_set_tap_threshold(imu, 0x09), TAG, "TAP_THS_6D");  // Tap threshold.
    ESP_RETURN_ON_ERROR(write_reg(imu, INT_DUR2, 0x06), TAG, "INT_DUR2");      // Shock and quiet timing.
    ESP_RETURN_ON_ERROR(write_reg(imu, WAKE_UP_THS, 0x00), TAG, "WAKE_UP_THS"); // Single-tap mode.

    return write_reg(imu, MD1_CFG, INT1_SINGLE_TAP);
}

esp_err_t lsm6dsl_read_tap_source(lsm6dsl_t *imu, uint8_t *tap_source)
{
    return read_reg(imu, TAP_SRC, tap_source);
}

esp_err_t lsm6dsl_set_tap_threshold(lsm6dsl_t *imu, uint8_t threshold)
{
    if (threshold < 1 || threshold > 31) {
        return ESP_ERR_INVALID_ARG;
    }
    // TAP_THS_6D bits 4:0 = tap threshold; bits 7:5 (6D/4D settings) stay 0.
    return write_reg(imu, TAP_THS_6D, threshold);
}

esp_err_t lsm6dsl_fifo_start(lsm6dsl_t *imu, uint16_t samples)
{
    const uint16_t words = samples * 3;   // X, Y, Z per reading.
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL5, 0x00), TAG, "FIFO bypass");  // Also empties it.
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL1, words & 0xFF), TAG, "FIFO_CTRL1");
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL2, (words >> 8) & 0x07), TAG, "FIFO_CTRL2");
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL3, FIFO_CTRL3_XL_ONLY), TAG, "FIFO_CTRL3");
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL4, FIFO_CTRL4_STOP_ON_FTH), TAG, "FIFO_CTRL4");
    return write_reg(imu, FIFO_CTRL5, FIFO_CTRL5_416HZ_CONTINUOUS);
}

static esp_err_t read_fifo_words(lsm6dsl_t *imu, int16_t (*xyz)[3], size_t max_samples, size_t *count);

esp_err_t lsm6dsl_fifo_read(lsm6dsl_t *imu, int16_t (*xyz)[3], size_t max_samples, size_t *count)
{
    *count = 0;
    // Freeze it first. While full in continuous mode each new reading
    // overwrites the oldest words, as they are being read (measured: the
    // X, Y, Z order was lost). FIFO mode keeps the content and adds nothing
    // once full.
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL5, FIFO_CTRL5_416HZ_FIFO), TAG, "FIFO freeze");
    const esp_err_t err = read_fifo_words(imu, xyz, max_samples, count);
    // Start again, empty (bypass resets it).
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL5, 0x00), TAG, "FIFO bypass");
    ESP_RETURN_ON_ERROR(write_reg(imu, FIFO_CTRL5, FIFO_CTRL5_416HZ_CONTINUOUS), TAG, "FIFO restart");
    return err;
}

static esp_err_t read_fifo_words(lsm6dsl_t *imu, int16_t (*xyz)[3], size_t max_samples, size_t *count)
{
    // FIFO_STATUS1..4: unread words, then which word comes next (0 = X, 1 = Y, 2 = Z).
    uint8_t status[4];
    ESP_RETURN_ON_ERROR(read_regs(imu, FIFO_STATUS1, status, sizeof(status)), TAG, "FIFO status");
    size_t words = status[0] | ((status[1] & 0x07) << 8);
    unsigned pattern = status[2] | ((status[3] & 0x03) << 8);
    // Start at a whole X, Y, Z reading.
    while (words > 0 && pattern % 3 != 0) {
        uint8_t skip[2];
        ESP_RETURN_ON_ERROR(read_regs(imu, FIFO_DATA_OUT_L, skip, sizeof(skip)), TAG, "FIFO skip");
        words--;
        pattern++;
    }
    // Leave the last reading: measured, a FIFO that overflowed reports one
    // word more than it holds (288 reported, the pattern showed 287 read),
    // and reading an empty FIFO gives nothing real.
    size_t samples = words / 3 > 0 ? words / 3 - 1 : 0;
    if (samples > max_samples) {
        samples = max_samples;
    }
    if (samples == 0) {
        ESP_LOGW(TAG, "FIFO empty: status %02X %02X %02X %02X", status[0], status[1], status[2], status[3]);
        return ESP_OK;
    }
    // One word per read: measured, a longer burst does not wrap back from
    // FIFO_DATA_OUT_H to _L (the X, Y, Z order was lost). About 0.2 ms per
    // word, faster than the 416 Hz the chip adds them.
    for (size_t i = 0; i < samples; i++) {
        for (int axis = 0; axis < 3; axis++) {
            uint8_t word[2];
            ESP_RETURN_ON_ERROR(read_regs(imu, FIFO_DATA_OUT_L, word, sizeof(word)), TAG, "FIFO read");
            xyz[i][axis] = (int16_t)(word[0] | (word[1] << 8));
        }
    }
    // The next word must be an X again; if the chip dropped words while
    // full, the readings no longer line up with their axes.
    uint8_t after[4];
    ESP_RETURN_ON_ERROR(read_regs(imu, FIFO_STATUS1, after, sizeof(after)), TAG, "FIFO pattern");
    if (((after[2] | ((after[3] & 0x03) << 8)) % 3) != 0) {
        ESP_LOGW(TAG, "FIFO order lost: status before %02X %02X %02X %02X, after %02X %02X %02X %02X, %u readings",
                 status[0], status[1], status[2], status[3], after[0], after[1], after[2], after[3], (unsigned)samples);
        return ESP_ERR_INVALID_STATE;
    }
    *count = samples;
    return ESP_OK;
}

esp_err_t lsm6dsl_gyro_deinit(lsm6dsl_t *imu)
{
    return write_reg(imu, CTRL2_G, G_ODR_OFF);
}

esp_err_t lsm6dsl_accel_deinit(lsm6dsl_t *imu)
{
    return write_reg(imu, CTRL1_XL, XL_ODR_OFF);
}

esp_err_t lsm6dsl_read_accel_raw(lsm6dsl_t *imu, int16_t *x, int16_t *y, int16_t *z)
{
    // The sensor sends X_L, X_H, Y_L, Y_H, Z_L, Z_H.
    uint8_t data[6];
    ESP_RETURN_ON_ERROR(read_regs(imu, OUTX_L_XL, data, sizeof(data)), TAG, "accel read");
    *x = (int16_t)(data[0] | (data[1] << 8));
    *y = (int16_t)(data[2] | (data[3] << 8));
    *z = (int16_t)(data[4] | (data[5] << 8));
    return ESP_OK;
}
