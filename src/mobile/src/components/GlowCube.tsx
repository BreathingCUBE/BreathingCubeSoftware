/**
 * The cube preview: a glowing rounded square in the routine's colour that
 * breathes at its pattern's pace. It can also flash (the cube answered) and
 * play a ring of light (done today).
 */

import { useEffect, useRef } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';

import { PATTERNS, type BreathPattern } from '@/lib/routines';

const SMALL = 0.86;

export function GlowCube({ color, pattern, still = false, size = 184, flashKey = 0, flashes = 2, ringKey = 0, onBreath }: {
  color: string; // #rrggbb
  pattern: BreathPattern;
  /** A steady light (a still-light stopwatch): no breathing. */
  still?: boolean;
  size?: number;
  /** Change this number to flash the cube `flashes` times. */
  flashKey?: number;
  flashes?: number;
  /** Change this number to play one ring of light. */
  ringKey?: number;
  /** Called as each breath begins (breathing sounds keep in step with it). */
  onBreath?: () => void;
}) {
  const scale = useRef(new Animated.Value(SMALL)).current;
  const onBreathRef = useRef(onBreath);
  useEffect(() => {
    onBreathRef.current = onBreath;
  });
  const flash = useRef(new Animated.Value(0)).current;
  const ring = useRef(new Animated.Value(0)).current;

  // Breathing: the same steps the cube's light takes (level 0..1 over seconds).
  useEffect(() => {
    if (still) {
      scale.setValue(1);
      return;
    }
    const ease = Easing.inOut(Easing.sin);
    const breath = () => {
      const steps: Animated.CompositeAnimation[] = [];
      let level = 0;
      for (const [target, seconds] of PATTERNS[pattern].segments) {
        if (seconds <= 0) continue;
        if (target === level) {
          steps.push(Animated.delay(seconds * 1000)); // A hold.
        } else {
          steps.push(Animated.timing(scale, {
            toValue: SMALL + (1 - SMALL) * target, duration: seconds * 1000, easing: ease, useNativeDriver: true,
          }));
        }
        level = target;
      }
      return Animated.sequence(steps);
    };
    // One breath after another (not Animated.loop), so each start is known.
    let current: Animated.CompositeAnimation | null = null;
    let stopped = false;
    const next = () => {
      if (stopped) return;
      scale.setValue(SMALL);
      onBreathRef.current?.();
      current = breath();
      current.start(({ finished }) => {
        if (finished) next();
      });
    };
    next();
    return () => {
      stopped = true;
      current?.stop();
    };
  }, [pattern, still, scale]);

  useEffect(() => {
    if (!flashKey) return;
    const one = [
      Animated.timing(flash, { toValue: 0.6, duration: 160, useNativeDriver: true }),
      Animated.timing(flash, { toValue: 0, duration: 420, easing: Easing.out(Easing.quad), useNativeDriver: true }),
    ];
    const anim = Animated.sequence(Array.from({ length: Math.max(1, flashes) }, () => one).flat());
    anim.start();
    return () => anim.stop();
  }, [flashKey, flashes, flash]);

  useEffect(() => {
    if (!ringKey) return;
    ring.setValue(0);
    const anim = Animated.timing(ring, { toValue: 1, duration: 1800, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    anim.start();
    return () => anim.stop();
  }, [ringKey, ring]);

  const radius = size * 0.24;
  const face = size * 0.62;

  return (
    <View style={{ width: size, height: size }} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          {
            borderRadius: radius,
            borderWidth: 1.5,
            borderColor: color,
            opacity: ring.interpolate({ inputRange: [0, 0.05, 1], outputRange: [0, 0.85, 0] }),
            transform: [{ scale: ring.interpolate({ inputRange: [0, 1], outputRange: [1, 1.75] }) }],
          },
        ]}
      />
      <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scale }] }]}>
        {/* Soft glow: larger, fainter copies behind the cube (works on Android too). */}
        <View style={[StyleSheet.absoluteFill, { borderRadius: radius * 1.3, backgroundColor: color, opacity: 0.08, transform: [{ scale: 1.45 }] }]} />
        <View style={[StyleSheet.absoluteFill, { borderRadius: radius * 1.15, backgroundColor: color, opacity: 0.16, transform: [{ scale: 1.2 }] }]} />
        <View
          style={[
            StyleSheet.absoluteFill,
            styles.center,
            { borderRadius: radius, backgroundColor: color, shadowColor: color, shadowOpacity: 0.9, shadowRadius: 28, shadowOffset: { width: 0, height: 0 } },
          ]}
        >
          <View
            style={{
              width: face, height: face, borderRadius: radius * 0.64,
              backgroundColor: 'rgba(255,255,255,0.2)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.35)',
            }}
          />
          <Animated.View style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: '#FFFFFF', opacity: flash }]} />
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center' },
});
