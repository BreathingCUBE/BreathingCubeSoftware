// alarm.h - speaker sounds (port of drivers/alarm.py).
//
// Generates every sound with PWM on the piezo speaker. No timing logic: the
// controller decides WHEN to play. Every sound blocks until it has finished.
//
// Loudness uses MicroPython's duty_u16 scale: 0 = silent, 32768 = 50 % duty
// (loudest), 65535 = always on.
#pragma once

#include <stdbool.h>
#include <stdint.h>

// Notes in the piezo's loud 2-4 kHz range (Hz).
#define NOTE_C7  2093
#define NOTE_E7  2637
#define NOTE_G7  3136
#define NOTE_C8  4186

// Called between notes; return true to stop the sound early (e.g. a tap).
typedef bool (*alarm_stop_check_t)(void);

typedef struct {
    int pin;
    uint32_t freq_hz;   // Current PWM frequency (MicroPython speaker.freq()).
} alarm_t;

// Set up the speaker PWM, silent.
void alarm_init(alarm_t *alarm, int speaker_pin, uint32_t freq_hz);

// Immediately silence the speaker.
void alarm_stop(alarm_t *alarm);

// ---- Sounds. Python default arguments are given in the comments. ----

// Single beep at the current frequency. (duration_ms=200, duty=30000)
void alarm_beep(alarm_t *alarm, int duration_ms, uint16_t duty);

// Soft mechanical clock tick. (ticks=6)
void alarm_tick_tock(alarm_t *alarm, int ticks);

// Short, quiet alternating clicks for a wooden clock-like sound.
// (ticks=2, tick_frequency=400, tock_frequency=320, pulse_ms=25, pause_ms=220, duty=3000)
void alarm_wooden_tick_tock(alarm_t *alarm, int ticks, uint32_t tick_frequency,
                            uint32_t tock_frequency, int pulse_ms, int pause_ms, uint16_t duty);

// Bursts at the piezo's tested 4 kHz resonance.
// (frequency=4000, duration_ms=1000, repeats=20, pause_ms=150, duty=32768)
void alarm_bell(alarm_t *alarm, uint32_t frequency, int duration_ms, int repeats,
                int pause_ms, uint16_t duty);

// One short woodblock-like strike, about 58 ms. (body_hz=1100, attack_duty=16000)
void alarm_wooden_clack(alarm_t *alarm, uint32_t body_hz, uint16_t attack_duty);

// End of focus: a rising C-E-G-C phrase, played once (~0.9 s).
// Returns true if stop_check stopped it early. stop_check may be NULL.
bool alarm_rising_phrase(alarm_t *alarm, alarm_stop_check_t stop_check);

// One singing-bowl strike: a 4 kHz tone fading out over 1.8 s with a shimmer.
// Returns true if stop_check stopped it early. stop_check may be NULL.
bool alarm_singing_bowl(alarm_t *alarm, alarm_stop_check_t stop_check);

// Quick pitch slide from start_hz to end_hz. (duration_ms=160, duty=16000, step_ms=4)
void alarm_chirp(alarm_t *alarm, uint32_t start_hz, uint32_t end_hz, int duration_ms,
                 uint16_t duty, int step_ms);
void alarm_chirp_up(alarm_t *alarm);     // "Session started": 1500 -> 4000 Hz.
void alarm_chirp_down(alarm_t *alarm);   // "Session stopped": 4000 -> 1500 Hz.

// Very soft swell that rises and falls. (duration_ms=400, peak_duty=1200, step_ms=10)
void alarm_breath_tone(alarm_t *alarm, uint32_t hz, int duration_ms, uint16_t peak_duty,
                       int step_ms);
void alarm_inhale_cue(alarm_t *alarm);   // 1200 Hz swell.
void alarm_exhale_cue(alarm_t *alarm);   // 900 Hz swell.
