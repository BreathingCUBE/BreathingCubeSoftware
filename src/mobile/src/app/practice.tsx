/**
 * Practising without a cube: the routine's light on the phone's screen,
 * breathing like the cube would (lib/practice.ts), with a clock and an End
 * button. Sessions of 2 minutes or more are saved like the cube's. In a
 * browser the screen is kept awake while it runs.
 */

import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Animated, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { GlowCube } from '@/components/GlowCube';
import { Check } from '@/components/icons';
import { playBreath, stopBreathSounds } from '@/lib/breathSound';
import { confirmAction } from '@/lib/dialog';
import { practiceState, type PracticeState } from '@/lib/practice';
import { displayColor, formatClock } from '@/lib/protocol';
import { displayName, PATTERNS, type Routine } from '@/lib/routines';
import { useCube } from '@/state/CubeContext';
import { colors, type } from '@/theme';

const TICK_MS = 250;

export default function PracticeScreen() {
  const { r } = useLocalSearchParams<{ r?: string }>();
  const cube = useCube();
  const routine = cube.routines.find((x) => x.id === r);
  if (!routine) {
    return (
      <SafeAreaView style={[styles.screen, styles.center]}>
        <Text style={styles.sub}>This routine is gone.</Text>
        <Pressable onPress={close} style={styles.pill} accessibilityRole="button">
          <Text style={styles.pillText}>Close</Text>
        </Pressable>
      </SafeAreaView>
    );
  }
  return <Session routine={routine} onSave={cube.savePhoneSession} />;
}

function close() {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

function Session({ routine, onSave }: { routine: Routine; onSave: (id: string, seconds: number) => void }) {
  // Times come from the clock, not from counting ticks, so a phone that
  // slept or a browser tab in the background still gets them right.
  const [start] = useState(() => Date.now());
  const [state, setState] = useState<PracticeState>(() => practiceState(routine, 0));
  const [ended, setEnded] = useState<PracticeState | null>(null);
  const routineRef = useRef(routine);
  const endedRef = useRef(false);
  useEffect(() => {
    routineRef.current = routine;
  }, [routine]);

  const end = (final: PracticeState) => {
    if (endedRef.current) return;
    endedRef.current = true;
    if (final.counts) onSave(routineRef.current.id, final.seconds);
    setEnded(final);
  };
  const endRef = useRef(end);
  useEffect(() => {
    endRef.current = end;
  });

  useEffect(() => {
    const id = setInterval(() => {
      if (endedRef.current) return;
      const now = practiceState(routineRef.current, (Date.now() - start) / 1000);
      setState(now);
      if (now.finished) endRef.current(now); // The timer reached its goal.
    }, TICK_MS);
    return () => clearInterval(id);
  }, [start]);

  useKeepAwake(!ended);

  const stop = () => {
    const now = practiceState(routine, (Date.now() - start) / 1000);
    if (now.counts) end(now);
    else confirmAction('End now?', 'Sessions count once they reach 2 minutes.', 'End', () => end(now));
  };

  const shown = ended ?? state;
  const breathing = shown.light === 'breathe' && !ended;
  useEffect(() => {
    if (!breathing) stopBreathSounds();
  }, [breathing]);
  useEffect(() => stopBreathSounds, []);
  const lightOpacity = ended ? 0.12 : shown.light === 'dim' ? 0.35 : 1;
  const [fade] = useState(() => new Animated.Value(1));
  useEffect(() => {
    Animated.timing(fade, { toValue: lightOpacity, duration: 900, useNativeDriver: true }).start();
  }, [lightOpacity, fade]);

  const status = ended
    ? ended.counts
      ? 'Done'
      : 'Less than 2 minutes, so it doesn’t count'
    : shown.light === 'breathe'
      ? PATTERNS[routine.pattern].title
      : shown.light === 'still'
        ? 'Still light'
        : 'Goal reached · counting on';

  return (
    <SafeAreaView style={styles.screen}>
      <Text style={[type.label, styles.name]} numberOfLines={1}>{displayName(routine)}</Text>

      <View style={styles.middle}>
        <Animated.View style={{ opacity: fade }}>
          <GlowCube
            color={displayColor(shown.color)}
            pattern={routine.pattern}
            still={!breathing}
            size={220}
            onBreath={routine.breathSound ? () => playBreath(routine.pattern) : undefined}
          />
        </Animated.View>
        <View style={styles.readout} accessibilityLiveRegion="polite">
          <Text
            style={[styles.clock, ended && { color: colors.muted }]}
            accessibilityLabel={ended ? status : `${shown.countingDown ? 'Time left' : 'Time'} ${formatClock(shown.clock)}`}
          >
            {formatClock(ended ? ended.seconds : shown.clock)}
          </Text>
          <Text style={styles.sub}>{status}</Text>
          <View style={styles.countsRow}>
            {(ended ? ended.counts : shown.counts) ? (
              <>
                <View style={styles.badge}>
                  <Check color="#000000" size={9} weight={1.8} />
                </View>
                <Text style={styles.counts}>Counts for today</Text>
              </>
            ) : null}
          </View>
        </View>
      </View>

      {ended ? (
        <Pressable onPress={close} style={[styles.pill, styles.pillOn]} accessibilityRole="button">
          <Text style={styles.pillOnText}>Close</Text>
        </Pressable>
      ) : (
        <Pressable onPress={stop} style={styles.pill} accessibilityRole="button" accessibilityLabel="End session">
          <Text style={styles.pillText}>End</Text>
        </Pressable>
      )}
    </SafeAreaView>
  );
}

/** Browsers: keep the screen on while a session runs (Screen Wake Lock API, where there is one). */
function useKeepAwake(on: boolean) {
  useEffect(() => {
    if (!on || Platform.OS !== 'web' || typeof document === 'undefined') return;
    type Lock = { release: () => Promise<void> };
    const nav = navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<Lock> } };
    if (!nav.wakeLock) return;
    let lock: Lock | null = null;
    let stopped = false;
    const take = () => {
      nav.wakeLock?.request('screen').then(
        (l) => {
          if (stopped) l.release().catch(() => undefined);
          else lock = l;
        },
        () => undefined,
      );
    };
    take();
    // The browser drops the lock when the tab is hidden; take it again on return.
    const onVisible = () => document.visibilityState === 'visible' && take();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => undefined);
    };
  }, [on]);
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, alignItems: 'center', paddingVertical: 24 },
  center: { justifyContent: 'center', gap: 20 },
  name: { marginTop: 24, paddingHorizontal: 40 },
  middle: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 56 },
  readout: { alignItems: 'center', gap: 8 },
  clock: { color: colors.text, fontSize: 64, fontWeight: '200', fontVariant: ['tabular-nums'] },
  sub: { color: colors.muted, fontSize: 13, textAlign: 'center', paddingHorizontal: 32 },
  countsRow: { minHeight: 22, flexDirection: 'row', alignItems: 'center', gap: 8 },
  badge: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center' },
  counts: { color: colors.soft, fontSize: 13 },
  pill: {
    minHeight: 52, minWidth: 160, paddingHorizontal: 32, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
    alignItems: 'center', justifyContent: 'center', marginBottom: 24,
  },
  pillOn: { backgroundColor: colors.text, borderColor: colors.text },
  pillText: { color: colors.soft, fontSize: 15 },
  pillOnText: { color: '#000000', fontSize: 15, fontWeight: '500' },
});
