/**
 * Home: swipe left/right between routines. Tapping a routine's name makes it
 * the cube's active mode (it waits up to 60 s for the cube and its answer);
 * a routine not on the cube yet goes into a free mode slot, or, when all 5
 * are taken, the person picks one to replace. The squares top left are the
 * cube's 5 modes. The last slide creates a new routine. "Done today" shows
 * once a routine reaches 2 minutes today, with a one-time ring of light the
 * first time it is seen. Without a cube, tapping the name starts the routine
 * on the phone's screen instead (onPractice).
 */

import { useEffect, useRef, useState } from 'react';
import {
  Animated, Easing, FlatList, Platform, Pressable, StyleSheet, Text, View,
  type NativeScrollEvent, type NativeSyntheticEvent,
} from 'react-native';

import { ModeStrip, SwapSheet, slotViews } from '@/components/CubeModes';
import { Battery, Bolt, Check, Chevron, Plus } from '@/components/icons';
import { GlowCube } from '@/components/GlowCube';
import { slotOf, type CubeModes } from '@/lib/cubeModes';
import { displayColor } from '@/lib/protocol';
import { displayName, routineSubtitle, showsStillLight, type Routine } from '@/lib/routines';
import type { SendOutcome } from '@/state/CubeContext';
import { colors, type } from '@/theme';

const NEW = '__new__';

export interface HomeProps {
  width: number;
  routines: Routine[];
  doneToday: Set<string>;
  index: number;
  onIndexChange: (i: number) => void;
  battery: number | null;
  /** The cube is on USB power (its battery is charging). */
  charging: boolean;
  /** What was left when it was last on battery (null = unknown). */
  batteryUnplugged: number | null;
  statsHintSeen: boolean;
  editHintSeen: boolean;
  onOpenStats: () => void;
  onOpenEdit: () => void;
  onCreate: () => void;
  /** Open "Join a shared goal" (paste an invite link). */
  onJoin: () => void;
  sendRoutine: (id: string) => Promise<SendOutcome>;
  /** No cube: tapping a routine starts it on the phone's screen. */
  onPractice?: (id: string) => void;
  /** Routine in each cube mode slot; null when the cube has no mode slots (older firmware). */
  cubeModes: CubeModes | null;
  activeSlot: number | null;
  putOnCube: (id: string, slot?: number) => { note?: string } | null;
  /** Routine ids that already played today's ring of light. */
  celebrated: string[];
  onCelebrated: (id: string) => void;
  /** True while this page is the one on screen. */
  visible: boolean;
}

type SendPhase = { id: string; phase: 'sending' | 'sent' } | null;

/** Tapped battery text: on USB the live reading is the charger's, so say what was left instead. */
export function batteryText(percent: number, charging: boolean, unplugged: number | null): string {
  if (!charging) return `${Math.round(percent)}%`;
  return unplugged !== null ? `Charging · ${Math.round(unplugged)}% when unplugged` : 'Charging';
}

function batteryLabel(percent: number, charging: boolean, unplugged: number | null): string {
  if (!charging) return `Cube battery ${Math.round(percent)} percent`;
  return unplugged !== null
    ? `Cube charging. ${Math.round(unplugged)} percent when it was unplugged`
    : 'Cube charging';
}

export function HomePage(props: HomeProps) {
  const { width, routines, index, onIndexChange } = props;
  const list = useRef<FlatList<Routine | typeof NEW>>(null);
  const scrolledTo = useRef(index);
  const [send, setSend] = useState<SendPhase>(null);
  const [note, setNote] = useState('');
  const [showBattery, setShowBattery] = useState(false);
  const [swapFor, setSwapFor] = useState<Routine | null>(null);
  // Slides take the list's full height, so each routine sits in the middle
  // (in a browser the list's cells otherwise keep their natural height).
  const [height, setHeight] = useState(0);
  const slots = slotViews(props.cubeModes, routines, props.activeSlot);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };

  // Follow index changes made elsewhere (dots, a new routine, a deleted one).
  useEffect(() => {
    if (!width || scrolledTo.current === index) return;
    scrolledTo.current = index;
    list.current?.scrollToOffset({ offset: index * width, animated: true });
  }, [index, width]);

  const onScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!width) return;
    const i = Math.round(e.nativeEvent.contentOffset.x / width);
    scrolledTo.current = i;
    if (i !== index) onIndexChange(i);
  };

  // Browsers send no "scroll finished" event: read the slide once the scroll snaps onto one.
  const onWebScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!width) return;
    const ratio = e.nativeEvent.contentOffset.x / width;
    if (Math.abs(ratio - Math.round(ratio)) < 0.02) onScrollEnd(e);
  };

  const showNote = (text: string) => {
    setNote(text);
    later(() => setNote((n) => (n === text ? '' : n)), 6000);
  };

  const sendNow = async (routine: Routine) => {
    if (send?.phase === 'sending') return;
    setNote('');
    setSend({ id: routine.id, phase: 'sending' });
    const { result, note: extra } = await props.sendRoutine(routine.id);
    if (result === 'ok') {
      setSend({ id: routine.id, phase: 'sent' });
      later(() => setSend((s) => (s?.id === routine.id && s.phase === 'sent' ? null : s)), 2500);
      if (extra) showNote(extra);
      return;
    }
    setSend(null);
    if (result === 'full') {
      setSwapFor(routine); // Ask which mode to replace, then try again.
      return;
    }
    showNote(
      result === 'busy'
        ? 'A session is running on your cube. Double tap it to end the session first.'
        : result === 'rejected'
          ? 'Your cube did not accept that routine.'
          : 'Your cube didn’t answer. Is it plugged in?',
    );
  };

  const replace = (slot: number) => {
    const routine = swapFor;
    setSwapFor(null);
    if (!routine || !props.putOnCube(routine.id, slot)) return;
    sendNow(routine);
  };

  const jumpTo = (id: string) => {
    const i = routines.findIndex((r) => r.id === id);
    if (i >= 0) onIndexChange(i);
  };

  const items: (Routine | typeof NEW)[] = [...routines, NEW];

  return (
    <View style={styles.page}>
      <View style={styles.top}>
        <ModeStrip slots={slots} onJump={jumpTo} />
        <Pressable onPress={props.onOpenStats} style={styles.hint} accessibilityRole="button" accessibilityLabel="Stats. Swipe down">
          <FadeLabel text="Stats" hidden={props.statsHintSeen} />
          <Chevron direction="down" />
        </Pressable>
        {props.battery !== null ? (
          <Pressable
            onPress={() => setShowBattery((v) => !v)}
            style={styles.battery}
            accessibilityRole="button"
            accessibilityLabel={batteryLabel(props.battery, props.charging, props.batteryUnplugged)}
          >
            {showBattery ? (
              <Text style={styles.batteryText}>{batteryText(props.battery, props.charging, props.batteryUnplugged)}</Text>
            ) : null}
            {props.charging ? <Bolt /> : null}
            <Battery percent={props.charging && props.batteryUnplugged !== null ? props.batteryUnplugged : props.battery} />
          </Pressable>
        ) : null}
      </View>

      <FlatList
        ref={list}
        style={{ flex: 1 }}
        onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
        data={items}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        keyExtractor={(item) => (item === NEW ? NEW : item.id)}
        getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
        initialScrollIndex={Math.min(index, items.length - 1)}
        onMomentumScrollEnd={onScrollEnd}
        scrollEventThrottle={Platform.OS === 'web' ? 50 : undefined}
        onScroll={Platform.OS === 'web' ? onWebScroll : undefined}
        extraData={[send, height, props.doneToday, props.celebrated, props.visible, index, props.cubeModes, props.activeSlot]}
        renderItem={({ item, index: i }) =>
          item === NEW ? (
            <NewSlide width={width} height={height} onCreate={props.onCreate} onJoin={props.onJoin} />
          ) : (
            <RoutineSlide
              width={width}
              height={height}
              routine={item}
              phase={send?.id === item.id ? send.phase : null}
              done={props.doneToday.has(item.id)}
              cubeSlot={props.cubeModes ? slotOf(props.cubeModes, item.id) : -1}
              active={props.cubeModes ? slotOf(props.cubeModes, item.id) === props.activeSlot : false}
              celebrate={props.visible && i === index && props.doneToday.has(item.id) && !props.celebrated.includes(item.id)}
              onCelebrated={() => props.onCelebrated(item.id)}
              practice={!!props.onPractice}
              onPress={() => (props.onPractice ? props.onPractice(item.id) : sendNow(item))}
            />
          )
        }
      />

      <Text style={styles.note} accessibilityLiveRegion="polite">{note}</Text>

      <View style={styles.dots}>
        {items.map((item, i) => (
          <Pressable
            key={item === NEW ? NEW : item.id}
            onPress={() => onIndexChange(i)}
            style={styles.dotHit}
            accessibilityRole="button"
            accessibilityLabel={item === NEW ? 'New routine' : `Go to ${displayName(item)}`}
          >
            <View style={[styles.dot, { backgroundColor: i === index ? colors.text : colors.border2 }]} />
          </Pressable>
        ))}
      </View>

      <Pressable onPress={props.onOpenEdit} style={[styles.hint, styles.bottomHint]} accessibilityRole="button" accessibilityLabel="Edit this routine. Swipe up">
        <Chevron direction="up" />
        <FadeLabel text="Edit" hidden={props.editHintSeen} />
      </Pressable>

      <SwapSheet
        visible={swapFor !== null}
        name={swapFor ? displayName(swapFor) : ''}
        slots={slots}
        onPick={replace}
        onCancel={() => setSwapFor(null)}
      />
    </View>
  );
}

function FadeLabel({ text, hidden }: { text: string; hidden: boolean }) {
  const opacity = useRef(new Animated.Value(hidden ? 0 : 1)).current;
  useEffect(() => {
    Animated.timing(opacity, { toValue: hidden ? 0 : 1, duration: 800, useNativeDriver: true }).start();
  }, [hidden, opacity]);
  return <Animated.Text style={[type.label, { opacity }]}>{text}</Animated.Text>;
}

function RoutineSlide({ width, height, routine, phase, done, cubeSlot, active, celebrate, onCelebrated, practice, onPress }: {
  width: number;
  height: number;
  routine: Routine;
  phase: 'sending' | 'sent' | null;
  done: boolean;
  cubeSlot: number; // -1 = not on the cube
  active: boolean; // the cube's active mode
  celebrate: boolean;
  onCelebrated: () => void;
  /** Tapping starts it on the phone (no cube). */
  practice: boolean;
  onPress: () => void;
}) {
  const color = displayColor(routine.color);
  const [flashKey, setFlashKey] = useState(0);
  const [flashes, setFlashes] = useState(2);
  const [ringKey, setRingKey] = useState(0);
  const pulse = useRef(new Animated.Value(0)).current;
  const pop = useRef(new Animated.Value(1)).current;

  // Sending: the pill's outline pulses.
  useEffect(() => {
    if (phase !== 'sending') {
      pulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 600, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [phase, pulse]);

  // The cube answered: flash twice.
  useEffect(() => {
    if (phase === 'sent') {
      setFlashes(2);
      setFlashKey((k) => k + 1);
    }
  }, [phase]);

  // Done today, first time seen today: ring of light, one flash, the check pops in.
  const onCelebratedRef = useRef(onCelebrated);
  useEffect(() => {
    onCelebratedRef.current = onCelebrated;
  }, [onCelebrated]);
  useEffect(() => {
    if (!celebrate) return;
    setFlashes(1);
    setFlashKey((k) => k + 1);
    setRingKey((k) => k + 1);
    pop.setValue(0);
    Animated.spring(pop, { toValue: 1, friction: 4, tension: 80, useNativeDriver: true }).start();
    onCelebratedRef.current();
  }, [celebrate, pop]);

  const sent = phase === 'sent';
  const sending = phase === 'sending';
  const onCube = cubeSlot < 0 ? '' : active ? 'Active on your cube' : `On cube · mode ${cubeSlot + 1}`;
  const meta = sending
    ? 'Sending to your cube…'
    : sent
      ? 'Active on your cube'
      : practice
        ? done ? 'Done today' : `${routineSubtitle(routine)} · tap to start`
        : [done ? 'Done today' : routineSubtitle(routine), onCube].filter(Boolean).join(' · ');

  return (
    <View style={[styles.slide, { width, height: height || undefined }]}>
      <GlowCube color={color} pattern={routine.pattern} still={showsStillLight(routine)} flashKey={flashKey} flashes={flashes} ringKey={ringKey} />
      <View style={styles.under}>
        <Pressable
          onPress={onPress}
          disabled={sending}
          accessibilityRole="button"
          accessibilityLabel={practice ? `Start ${displayName(routine)}` : `Use ${displayName(routine)} on cube`}
          accessibilityState={{ busy: sending }}
          style={[styles.pill, sent && styles.pillSent]}
        >
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.pillPulse, { opacity: pulse }]} />
          {sent ? <Check color="#000000" size={14} /> : null}
          <Text numberOfLines={1} style={[styles.pillText, sent && { color: '#000000' }, sending && { color: colors.muted }]}>
            {displayName(routine)}
          </Text>
        </Pressable>
        <View style={styles.metaRow}>
          {done && !sending && !sent ? (
            <Animated.View style={[styles.doneBadge, { transform: [{ scale: pop }] }]}>
              <Check color="#000000" size={9} weight={1.8} />
            </Animated.View>
          ) : null}
          <Text style={[styles.meta, done && !sending && !sent && { color: colors.text }]}>{meta}</Text>
        </View>
      </View>
    </View>
  );
}

function NewSlide({ width, height, onCreate, onJoin }: { width: number; height: number; onCreate: () => void; onJoin: () => void }) {
  return (
    <View style={[styles.slide, { width, height: height || undefined }]}>
      <View style={styles.newCube} />
      <View style={styles.under}>
        <Pressable onPress={onCreate} style={[styles.pill, styles.pillNew]} accessibilityRole="button" accessibilityLabel="New routine">
          <Plus size={16} color={colors.soft} />
          <Text style={[styles.pillText, { color: colors.soft }]}>New</Text>
        </Pressable>
        <Pressable onPress={onJoin} style={styles.metaRow} hitSlop={12} accessibilityRole="button">
          <Text style={styles.joinText}>Join a shared goal</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg },
  top: { height: 64, alignItems: 'center', justifyContent: 'flex-end' },
  hint: { minHeight: 44, minWidth: 120, alignItems: 'center', justifyContent: 'center', gap: 8 },
  bottomHint: { alignSelf: 'center', marginTop: 16, marginBottom: 12 },
  battery: { position: 'absolute', right: 16, bottom: 0, minHeight: 44, minWidth: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8 },
  batteryText: { color: colors.muted, fontSize: 12 },
  slide: { alignItems: 'center', justifyContent: 'center', gap: 56, paddingHorizontal: 40 },
  under: { alignItems: 'center', gap: 14 },
  pill: {
    minHeight: 56, paddingHorizontal: 30, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
    flexDirection: 'row', alignItems: 'center', gap: 12, maxWidth: 300,
  },
  pillSent: { backgroundColor: colors.text, borderColor: colors.text },
  pillNew: { borderStyle: 'dashed', borderColor: colors.faint },
  pillPulse: { borderRadius: 999, borderWidth: 1, borderColor: colors.text },
  pillText: { color: colors.text, fontSize: 26, fontWeight: '300', flexShrink: 1 },
  newCube: { width: 184, height: 184, borderRadius: 44, borderWidth: 1, borderStyle: 'dashed', borderColor: '#4A4A4A' },
  metaRow: { minHeight: 20, flexDirection: 'row', alignItems: 'center', gap: 8 },
  meta: { color: colors.muted, fontSize: 13, letterSpacing: 0.3 },
  joinText: { color: colors.muted, fontSize: 13, letterSpacing: 0.3, textDecorationLine: 'underline' },
  doneBadge: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center' },
  note: { color: colors.muted, fontSize: 12, textAlign: 'center', minHeight: 18, paddingHorizontal: 32 },
  dots: { flexDirection: 'row', justifyContent: 'center', paddingTop: 8 },
  dotHit: { width: 28, height: 44, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
