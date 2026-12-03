// alarm.c - port of drivers/alarm.py, using the ESP32 LEDC PWM peripheral.
#include "alarm.h"

#include <math.h>

#include "cube_time.h"
#include "driver/ledc.h"
#include "esp_log.h"

static const char *TAG = "alarm";

#define SPEAKER_MODE        LEDC_LOW_SPEED_MODE
#define SPEAKER_TIMER       LEDC_TIMER_0
#define SPEAKER_CHANNEL     LEDC_CHANNEL_0
// 13-bit duty covers every frequency used here (up to ~9.7 kHz).
#define SPEAKER_RESOLUTION  LEDC_TIMER_13_BIT
#define DUTY_U16_TO_LEDC_SHIFT  (16 - 13)

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

// ============================================
// Low-level control
// ============================================

static void set_freq(alarm_t *alarm, uint32_t hz)
{
    if (hz == 0) {
        return;
    }
    if (ledc_set_freq(SPEAKER_MODE, SPEAKER_TIMER, hz) == ESP_OK) {
        alarm->freq_hz = hz;
    } else {
        ESP_LOGW(TAG, "cannot set %lu Hz", (unsigned long)hz);
    }
}

// duty is on MicroPython's duty_u16 scale (0..65535).
static void set_duty_u16(uint16_t duty)
{
    ledc_set_duty(SPEAKER_MODE, SPEAKER_CHANNEL, (uint32_t)duty >> DUTY_U16_TO_LEDC_SHIFT);
    ledc_update_duty(SPEAKER_MODE, SPEAKER_CHANNEL);
}

static void speaker_on(uint16_t duty)
{
    set_duty_u16(duty);
}

static void speaker_off(void)
{
    set_duty_u16(0);
}

void alarm_init(alarm_t *alarm, int speaker_pin, uint32_t freq_hz)
{
    alarm->pin = speaker_pin;
    alarm->freq_hz = freq_hz;

    const ledc_timer_config_t timer = {
        .speed_mode = SPEAKER_MODE,
        .duty_resolution = SPEAKER_RESOLUTION,
        .timer_num = SPEAKER_TIMER,
        .freq_hz = freq_hz,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    ESP_ERROR_CHECK(ledc_timer_config(&timer));

    const ledc_channel_config_t channel = {
        .gpio_num = speaker_pin,
        .speed_mode = SPEAKER_MODE,
        .channel = SPEAKER_CHANNEL,
        .timer_sel = SPEAKER_TIMER,
        .duty = 0,   // Silent by default.
        .hpoint = 0,
    };
    ESP_ERROR_CHECK(ledc_channel_config(&channel));
}

void alarm_stop(alarm_t *alarm)
{
    (void)alarm;
    speaker_off();
}

// ============================================
// Alarm patterns
// ============================================

void alarm_beep(alarm_t *alarm, int duration_ms, uint16_t duty)
{
    (void)alarm;
    speaker_on(duty);
    sleep_ms(duration_ms);
    speaker_off();
}

void alarm_tick_tock(alarm_t *alarm, int ticks)
{
    for (int i = 0; i < ticks; i++) {
        set_freq(alarm, 800);
        speaker_on(18000);
        sleep_ms(40);
        speaker_off();
        sleep_ms(600);
    }
}

void alarm_wooden_tick_tock(alarm_t *alarm, int ticks, uint32_t tick_frequency,
                            uint32_t tock_frequency, int pulse_ms, int pause_ms, uint16_t duty)
{
    if (ticks < 1 || tick_frequency == 0 || tock_frequency == 0 || pulse_ms <= 0 ||
        pause_ms < 0 || duty == 0) {
        ESP_LOGE(TAG, "wooden_tick_tock: invalid arguments");
        return;
    }
    for (int index = 0; index < ticks; index++) {
        set_freq(alarm, (index % 2 == 0) ? tick_frequency : tock_frequency);
        speaker_on(duty);
        sleep_ms(pulse_ms);
        speaker_off();
        if (index < ticks - 1) {
            sleep_ms(pause_ms);
        }
    }
    speaker_off();
}

void alarm_bell(alarm_t *alarm, uint32_t frequency, int duration_ms, int repeats,
                int pause_ms, uint16_t duty)
{
    if (frequency == 0 || duration_ms <= 0 || repeats < 1 || pause_ms < 0 || duty == 0) {
        ESP_LOGE(TAG, "bell: invalid timing or frequency");
        return;
    }
    set_freq(alarm, frequency);
    for (int burst = 0; burst < repeats; burst++) {
        speaker_on(duty);
        sleep_ms(duration_ms);
        speaker_off();
        if (burst < repeats - 1) {
            sleep_ms(pause_ms);
        }
    }
    speaker_off();
}

void alarm_wooden_clack(alarm_t *alarm, uint32_t body_hz, uint16_t attack_duty)
{
    if (body_hz == 0 || attack_duty < 1 || attack_duty > 32768) {
        ESP_LOGE(TAG, "wooden_clack: body_hz must be positive and attack_duty 1..32768");
        return;
    }
    const uint32_t previous_hz = alarm->freq_hz;

    // Stick hitting the block: a brief, bright attack.
    set_freq(alarm, 4000);
    speaker_on(attack_duty);
    sleep_ms(2);

    // Hollow body: hold one pitch while its strength decays.
    static const struct { uint16_t divisor; int duration_ms; } decay[] = {
        {2, 5}, {4, 8}, {8, 13}, {16, 30},
    };
    set_freq(alarm, body_hz);
    for (size_t i = 0; i < sizeof(decay) / sizeof(decay[0]); i++) {
        speaker_on(attack_duty / decay[i].divisor);
        sleep_ms(decay[i].duration_ms);
    }

    speaker_off();
    set_freq(alarm, previous_hz);
}

bool alarm_rising_phrase(alarm_t *alarm, alarm_stop_check_t stop_check)
{
    static const uint32_t notes[] = {NOTE_C7, NOTE_E7, NOTE_G7, NOTE_C8};
    const int note_count = sizeof(notes) / sizeof(notes[0]);
    const int note_ms = 140;
    const int last_note_ms = 400;
    const int gap_ms = 30;
    const uint16_t duty = 32768;

    const uint32_t previous_hz = alarm->freq_hz;
    bool stopped = false;
    for (int i = 0; i < note_count; i++) {
        if (stop_check != NULL && stop_check()) {
            stopped = true;
            break;
        }
        set_freq(alarm, notes[i]);
        speaker_on(duty);
        sleep_ms(i == note_count - 1 ? last_note_ms : note_ms);
        speaker_off();
        sleep_ms(gap_ms);
    }
    speaker_off();
    set_freq(alarm, previous_hz);
    return stopped;
}

bool alarm_singing_bowl(alarm_t *alarm, alarm_stop_check_t stop_check)
{
    const double hz = 4000;
    const int duration_ms = 1800;
    const double duty = 32768;
    const double wobble_hz = 5;
    const double wobble_depth_hz = 12;
    const int step_ms = 10;

    const uint32_t previous_hz = alarm->freq_hz;
    int steps = duration_ms / step_ms;
    if (steps < 1) {
        steps = 1;
    }
    const double decay = pow(0.01, 1.0 / steps);  // Down to 1 % of the start level at the end.
    double level = duty;
    bool stopped = false;

    for (int i = 0; i < steps; i++) {
        if (stop_check != NULL && i % 4 == 0 && stop_check()) {
            stopped = true;
            break;
        }
        const double t = i * step_ms / 1000.0;
        set_freq(alarm, (uint32_t)(hz + wobble_depth_hz * sin(2 * M_PI * wobble_hz * t)));
        speaker_on((uint16_t)level);
        sleep_ms(step_ms);
        level *= decay;
    }
    speaker_off();
    set_freq(alarm, previous_hz);
    return stopped;
}

void alarm_chirp(alarm_t *alarm, uint32_t start_hz, uint32_t end_hz, int duration_ms,
                 uint16_t duty, int step_ms)
{
    const uint32_t previous_hz = alarm->freq_hz;
    int steps = duration_ms / step_ms;
    if (steps < 1) {
        steps = 1;
    }
    const double ratio = (double)end_hz / (double)start_hz;
    for (int i = 0; i <= steps; i++) {
        // Exponential slide: even steps in pitch, sounds smoother.
        set_freq(alarm, (uint32_t)(start_hz * pow(ratio, (double)i / steps)));
        speaker_on(duty);
        sleep_ms(step_ms);
    }
    speaker_off();
    set_freq(alarm, previous_hz);
}

void alarm_chirp_up(alarm_t *alarm)
{
    alarm_chirp(alarm, 1500, 4000, 160, 16000, 4);
}

void alarm_chirp_down(alarm_t *alarm)
{
    alarm_chirp(alarm, 4000, 1500, 160, 16000, 4);
}

void alarm_breath_tone(alarm_t *alarm, uint32_t hz, int duration_ms, uint16_t peak_duty,
                       int step_ms)
{
    const uint32_t previous_hz = alarm->freq_hz;
    int steps = duration_ms / step_ms;
    if (steps < 2) {
        steps = 2;
    }
    const int half = steps / 2;
    set_freq(alarm, hz);
    for (int i = 0; i < steps; i++) {
        const double level = (i < half) ? (double)i / half
                                        : (double)(steps - i) / (steps - half);
        speaker_on((uint16_t)(peak_duty * level * level));  // Squared: smoother swell.
        sleep_ms(step_ms);
    }
    speaker_off();
    set_freq(alarm, previous_hz);
}

void alarm_inhale_cue(alarm_t *alarm)
{
    alarm_breath_tone(alarm, 1200, 400, 1200, 10);
}

void alarm_exhale_cue(alarm_t *alarm)
{
    alarm_breath_tone(alarm, 900, 400, 1200, 10);
}
