/**
 * Edit (swipe up from home): the settings of the routine on screen, and
 * whether it is one of the cube's 5 modes. Changes save by themselves; there
 * is no Save button. A routine on the cube is updated there shortly after a
 * change. Each mode on the cube has its own colour, so colours taken by the
 * other modes can't be picked while this routine is on the cube.
 */

import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance } from 'react-native';

import { SwapSheet, type SlotView } from '@/components/CubeModes';
import { Check, Chevron } from '@/components/icons';
import { GlowCube } from '@/components/GlowCube';
import { SharedGoal } from '@/components/SharedGoal';
import { CUBE_SLOTS } from '@/lib/cubeModes';
import { confirmAction } from '@/lib/dialog';
import { PALETTE, PALETTE_NAMES, TASK_NAME_MAX, displayColor, normalizeColor } from '@/lib/protocol';
import { useCube } from '@/state/CubeContext';
import {
  COLOR_EVERY_CHOICES, MAX_GOAL_MINUTES, MIN_GOAL_MINUTES, PATTERNS, PATTERN_ORDER, breathes, displayName, showsStillLight,
  type BreathPattern, type Routine, type RoutineMode,
} from '@/lib/routines';
import { colors, type } from '@/theme';

export interface EditProps {
  routine: Routine | null; // null on the "New routine" slide
  compact: boolean; // small screens: tighter spacing
  onChange: (patch: Partial<Routine>) => void;
  onDelete: () => void;
  onCreate: () => void;
  onDone: () => void;
  /** The cube's mode slots; null when the cube has none (older firmware) or they are not loaded. */
  slots: SlotView[] | null;
  /** Colours used by the other modes on the cube. */
  takenColors: Set<string>;
  putOnCube: (id: string, slot?: number) => { note?: string } | null;
  takeOffCube: (id: string) => boolean;
}

export function EditPage(props: EditProps) {
  const { routine, compact, onChange, onDelete, onCreate, onDone, slots } = props;
  const pad = compact ? 10 : 16;
  // The cube plays them; without one, only the browser can (phone mode).
  const canPlaySound = useCube().paired || Platform.OS === 'web';
  const [cubeNote, setCubeNote] = useState('');
  const [swapOpen, setSwapOpen] = useState(false);
  useEffect(() => setCubeNote(''), [routine?.id]);

  const cubeSlot = routine && slots ? slots.findIndex((v) => v.routine?.id === routine.id) : -1;
  const onCube = cubeSlot >= 0;
  const used = slots ? slots.filter((v) => v.routine).length : 0;
  const onlyMode = onCube && used === 1;

  const toggleCube = () => {
    if (!routine) return;
    setCubeNote('');
    if (onCube) {
      if (!props.takeOffCube(routine.id)) setCubeNote('Your cube needs at least one mode.');
      return;
    }
    const placed = props.putOnCube(routine.id);
    if (!placed) setSwapOpen(true); // Full: ask which mode to replace.
    else if (placed.note) setCubeNote(placed.note);
  };

  const replace = (slot: number) => {
    setSwapOpen(false);
    if (!routine) return;
    const placed = props.putOnCube(routine.id, slot);
    if (placed?.note) setCubeNote(placed.note);
  };

  const cubeHelp = cubeNote || (onCube
    ? onlyMode
      ? 'Mode 1 of your cube, and its only one: add another before taking this off.'
      : `Mode ${cubeSlot + 1} of ${CUBE_SLOTS}${slots?.[cubeSlot]?.active ? ', active now' : ''}. To switch modes, start it, pick the cube up and tap it to change modes, then tap it on the table twice to start that one.`
    : used >= CUBE_SLOTS
      ? `Your cube holds ${CUBE_SLOTS} modes: turning this on asks which one to replace.`
      : `${used} of ${CUBE_SLOTS} modes on your cube. Turn on to pick it on the cube.`);

  return (
    <View style={styles.page}>
      <Pressable onPress={onDone} style={styles.done} accessibilityRole="button" accessibilityLabel="Done editing">
        <Text style={type.label}>Done</Text>
        <Chevron direction="down" />
      </Pressable>

      {!routine ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>Nothing to edit yet.</Text>
          <Pressable onPress={onCreate} style={styles.primary} accessibilityRole="button">
            <Text style={styles.primaryText}>Create routine</Text>
          </Pressable>
        </View>
      ) : (
        // Scrolls when the settings are taller than the screen (short phones,
        // laptop browser windows); otherwise it fits and does not move.
        <ScrollView
          style={styles.body}
          contentContainerStyle={[styles.bodyContent, { paddingTop: compact ? 4 : 16 }]}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.header, { paddingBottom: compact ? 14 : 24 }]}>
            <GlowCube color={displayColor(routine.color)} pattern={routine.pattern} still={showsStillLight(routine)} size={52} />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={type.label} nativeID="taskNameLabel">Task name</Text>
              <TextInput
                value={routine.name}
                onChangeText={(name) => onChange({ name })}
                placeholder="Name this routine"
                placeholderTextColor={colors.faint}
                maxLength={TASK_NAME_MAX}
                returnKeyType="done"
                accessibilityLabelledBy="taskNameLabel"
                accessibilityLabel="Task name"
                style={styles.name}
              />
            </View>
          </View>

          <View style={[styles.section, { paddingVertical: pad, gap: 10 }]}>
            <ModeSwitch value={routine.mode} onChange={(mode) => onChange({ mode })} />
            <Text style={[styles.help, { marginTop: 0 }]}>
              {routine.mode === 'stopwatch'
                ? 'Counts up until you double tap the cube.'
                : 'Counts down to your goal time.'}{' '}
              {routine.mode === 'timer' && routine.goalMinutes <= MIN_GOAL_MINUTES
                ? 'A session counts once it reaches 2 minutes, your goal time.'
                : 'A session counts once it reaches 2 minutes; the cube blinks once to show it.'}
            </Text>
          </View>

          {slots ? (
            <Pressable
              onPress={toggleCube}
              disabled={onlyMode}
              style={[styles.section, styles.check, { paddingVertical: pad - 4 }]}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: onCube, disabled: onlyMode }}
            >
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.rowText}>On your cube</Text>
                <Text style={styles.help}>{cubeHelp}</Text>
              </View>
              <View style={[styles.box, onCube && { backgroundColor: colors.text, borderColor: colors.text }, onlyMode && { opacity: 0.5 }]}>
                {onCube ? <Check color="#000000" size={11} /> : null}
              </View>
            </Pressable>
          ) : null}

          <Section pad={pad} label="Light colour">
            <View style={styles.swatches}>
              {PALETTE.map((c, i) => {
                const on = normalizeColor(routine.color) === c;
                // Another mode on the cube has this colour.
                const taken = onCube && !on && props.takenColors.has(c);
                const name = PALETTE_NAMES[i] ?? c;
                return (
                  <Pressable
                    key={c}
                    onPress={() => onChange({ color: c })}
                    disabled={taken}
                    style={styles.swatchHit}
                    accessibilityRole="button"
                    accessibilityLabel={taken ? `${name}, used by another mode on your cube` : name}
                    accessibilityState={{ selected: on, disabled: taken }}
                  >
                    <View style={[styles.swatchRing, { borderColor: on ? colors.text : 'transparent' }]}>
                      <View style={[styles.swatch, { backgroundColor: displayColor(c) }, taken && styles.swatchTaken]} />
                    </View>
                  </Pressable>
                );
              })}
            </View>
            {onCube && props.takenColors.size > 0 ? (
              <Text style={[styles.help, { marginTop: 0 }]}>Faded colours belong to other modes on your cube.</Text>
            ) : null}
          </Section>

          {routine.mode === 'stopwatch' ? (
            <>
              <ChoiceStepper
                pad={pad}
                label="Change colour every"
                value={routine.colorEveryMinutes}
                choices={COLOR_EVERY_CHOICES}
                format={(m) => (m === 0 ? 'Off' : `${m} min`)}
                help={routine.colorEveryMinutes === 0
                  ? 'The light stays this colour.'
                  : `Starts in this colour, then moves to the next colour in the row every ${routine.colorEveryMinutes} min.`}
                onChange={(colorEveryMinutes) => onChange({ colorEveryMinutes })}
              />
              <Section pad={pad} label="Light">
                <PatternPicker
                  value={routine.stillLight ? STILL : routine.pattern}
                  withStill
                  onChange={(p) => onChange(p === STILL ? { stillLight: true } : { stillLight: false, pattern: p })}
                />
              </Section>
              {canPlaySound && breathes(routine) ? <SoundRow pad={pad} routine={routine} onChange={onChange} /> : null}
            </>
          ) : (
          <>
          <Stepper
            pad={pad}
            label="Goal time"
            value={routine.goalMinutes}
            min={MIN_GOAL_MINUTES}
            max={MAX_GOAL_MINUTES}
            onChange={(goalMinutes) => onChange({ goalMinutes, breatheMinutes: Math.min(routine.breatheMinutes, goalMinutes) })}
          />

          <View style={[styles.section, { paddingVertical: pad - 4 }]}>
            <Stepper
              pad={0}
              bare
              label="Breathing time"
              value={routine.breatheMinutes}
              min={0}
              max={routine.goalMinutes}
              onChange={(breatheMinutes) => onChange({ breatheMinutes })}
            />
            <View style={styles.bar}>
              <View style={{ width: `${Math.round((100 * routine.breatheMinutes) / routine.goalMinutes)}%`, backgroundColor: colors.text }} />
            </View>
            <Text style={styles.help}>{splitText(routine)}</Text>
          </View>

          <Section pad={pad} label="Breathing pattern">
            <PatternPicker value={routine.pattern} onChange={(p) => p !== STILL && onChange({ pattern: p })} />
          </Section>

          {canPlaySound && breathes(routine) ? <SoundRow pad={pad} routine={routine} onChange={onChange} /> : null}

          <CheckRow
            pad={pad}
            label="Continue after timer"
            help="On: half glow and keep counting, like a stopwatch. Off: the light fades out at the end."
            checked={routine.continueAfter}
            onPress={() => onChange({ continueAfter: !routine.continueAfter })}
          />
          </>
          )}

          <SharedGoal key={routine.id} routine={routine} pad={pad} />
          <AccountRow pad={pad} />

          <View style={{ flex: 1 }} />
          <Pressable
            onPress={() => confirmAction(`Delete ${displayName(routine)}?`, 'Its past sessions stay in your history.', 'Delete', onDelete)}
            style={styles.delete}
            accessibilityRole="button"
          >
            <Text style={styles.deleteText}>Delete routine</Text>
          </Pressable>
        </ScrollView>
      )}
      {routine && slots ? (
        <SwapSheet
          visible={swapOpen}
          name={displayName(routine)}
          slots={slots}
          onPick={replace}
          onCancel={() => setSwapOpen(false)}
        />
      ) : null}
    </View>
  );
}

function splitText(r: Routine): string {
  if (r.breatheMinutes === 0) return `No breathing guide, still light for ${r.goalMinutes} min`;
  if (r.breatheMinutes >= r.goalMinutes) return 'Breathing guide the whole time';
  return `Breathe ${r.breatheMinutes} min, then still light for ${r.goalMinutes - r.breatheMinutes} min`;
}

function Section({ label, pad, children }: { label: string; pad: number; children: React.ReactNode }) {
  return (
    <View style={[styles.section, { paddingVertical: pad, gap: 10 }]}>
      <Text style={type.label}>{label}</Text>
      {children}
    </View>
  );
}

function Stepper({ label, value, min, max, onChange, pad, bare }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  pad: number;
  bare?: boolean;
}) {
  return (
    <View style={[bare ? null : styles.section, styles.stepRow, { paddingVertical: bare ? 0 : pad - 4 }]}>
      <Text style={styles.rowText}>{label}</Text>
      <View style={styles.stepper}>
        <Pressable
          onPress={() => onChange(Math.max(min, value - 1))}
          disabled={value <= min}
          style={styles.stepBtn}
          accessibilityRole="button"
          accessibilityLabel={`Less ${label.toLowerCase()}`}
        >
          <Text style={[styles.stepSign, value <= min && { color: colors.faint }]}>−</Text>
        </Pressable>
        <MinutesInput label={label} value={value} min={min} max={max} onChange={onChange} />
        <Pressable
          onPress={() => onChange(Math.min(max, value + 1))}
          disabled={value >= max}
          style={styles.stepBtn}
          accessibilityRole="button"
          accessibilityLabel={`More ${label.toLowerCase()}`}
        >
          <Text style={[styles.stepSign, value >= max && { color: colors.faint }]}>+</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Timer or stopwatch, as two halves of one switch. */
function ModeSwitch({ value, onChange }: { value: RoutineMode; onChange: (m: RoutineMode) => void }) {
  const options: { mode: RoutineMode; label: string }[] = [
    { mode: 'timer', label: 'Timer' },
    { mode: 'stopwatch', label: 'Stopwatch' },
  ];
  return (
    <View style={styles.modeSwitch} accessibilityRole="radiogroup">
      {options.map(({ mode, label }) => {
        const on = value === mode;
        return (
          <Pressable
            key={mode}
            onPress={() => onChange(mode)}
            style={[styles.modeOption, on && styles.modeOptionOn]}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
          >
            <Text style={[styles.modeText, on && styles.modeTextOn]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** − value + over a fixed list of choices. */
function ChoiceStepper({ label, value, choices, format, help, onChange, pad }: {
  label: string;
  value: number;
  choices: number[];
  format: (v: number) => string;
  help: string;
  onChange: (v: number) => void;
  pad: number;
}) {
  const i = Math.max(0, choices.indexOf(value));
  return (
    <View style={[styles.section, { paddingVertical: pad - 4 }]}>
      <View style={styles.stepRow}>
        <Text style={styles.rowText}>{label}</Text>
        <View style={styles.stepper}>
          <Pressable
            onPress={() => onChange(choices[Math.max(0, i - 1)])}
            disabled={i === 0}
            style={styles.stepBtn}
            accessibilityRole="button"
            accessibilityLabel={`Less often: ${format(choices[Math.max(0, i - 1)])}`}
          >
            <Text style={[styles.stepSign, i === 0 && { color: colors.faint }]}>−</Text>
          </Pressable>
          <Text style={styles.choiceValue} accessibilityLiveRegion="polite">{format(value)}</Text>
          <Pressable
            onPress={() => onChange(choices[Math.min(choices.length - 1, i + 1)])}
            disabled={i === choices.length - 1}
            style={styles.stepBtn}
            accessibilityRole="button"
            accessibilityLabel={`Longer: ${format(choices[Math.min(choices.length - 1, i + 1)])}`}
          >
            <Text style={[styles.stepSign, i === choices.length - 1 && { color: colors.faint }]}>+</Text>
          </Pressable>
        </View>
      </View>
      <Text style={styles.help}>{help}</Text>
    </View>
  );
}

/** The "Still light" card of a stopwatch's light picker. */
const STILL = 'still' as const;
type PickerValue = BreathPattern | typeof STILL;
const STILL_CARD = {
  label: 'Still light', detail: 'Steady glow', why: 'No breathing guide: a calm, constant light while you work.',
};

const CARD_WIDTH = 168;
const CARD_GAP = 10;
const PAGE_PADDING = 28; // EditPage body padding; the cards scroll edge to edge.

/**
 * Swipe through the breathing patterns; tap one to choose it. The chosen card
 * slides to the middle, so with a mouse (no swiping) tapping the card peeking
 * in at either edge walks through all of them.
 */
function PatternPicker({ value, onChange, withStill = false }: {
  value: PickerValue;
  onChange: (p: PickerValue) => void;
  /** Add a "Still light" card first (stopwatch). */
  withStill?: boolean;
}) {
  const order: PickerValue[] = withStill ? [STILL, ...PATTERN_ORDER] : PATTERN_ORDER;
  const list = useRef<ScrollViewInstance>(null);
  const width = useRef(0);
  const opened = useRef(false);

  const centre = (index: number, animated: boolean) => {
    const x = PAGE_PADDING + index * (CARD_WIDTH + CARD_GAP) + CARD_WIDTH / 2 - width.current / 2;
    list.current?.scrollTo({ x: Math.max(0, x), animated });
  };

  // Open with the chosen pattern in the middle (once the row's width is known).
  const onLayout = (w: number) => {
    width.current = w;
    if (opened.current) return;
    opened.current = true;
    const index = Math.max(0, order.indexOf(value));
    setTimeout(() => centre(index, false), 0);
  };

  return (
    <ScrollView
      ref={list}
      onLayout={(e) => onLayout(e.nativeEvent.layout.width)}
      horizontal
      showsHorizontalScrollIndicator={false}
      snapToInterval={CARD_WIDTH + CARD_GAP}
      decelerationRate="fast"
      style={{ marginHorizontal: -PAGE_PADDING }}
      contentContainerStyle={{ paddingHorizontal: PAGE_PADDING, gap: CARD_GAP }}
      accessibilityRole="radiogroup"
    >
      {order.map((p, index) => {
        const on = value === p;
        const info = p === STILL ? STILL_CARD : PATTERNS[p];
        return (
          <Pressable
            key={p}
            onPress={() => {
              onChange(p);
              centre(index, true);
            }}
            style={[styles.card, on && styles.cardOn]}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            accessibilityLabel={`${info.label}. ${info.detail}. ${info.why}`}
          >
            <View style={styles.cardHead}>
              <Text style={styles.cardTitle}>{info.label}</Text>
              {on ? (
                <View style={styles.cardCheck}>
                  <Check color="#000000" size={8} weight={1.6} />
                </View>
              ) : null}
            </View>
            <Text style={styles.cardDetail}>{info.detail}</Text>
            <Text style={styles.cardWhy} numberOfLines={4}>{info.why}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/**
 * The minutes can be typed. A typed number inside the allowed range is saved
 * as you type; anything else is fixed (clamped) when you leave the field.
 */
function MinutesInput({ label, value, min, max, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState<string | null>(null); // Non-null while typing.
  const digits = String(max).length;

  const onType = (input: string) => {
    const clean = input.replace(/[^0-9]/g, '').slice(0, digits);
    setText(clean);
    const n = parseInt(clean, 10);
    if (Number.isFinite(n) && n >= min && n <= max && n !== value) onChange(n);
  };

  const finish = () => {
    if (text === null) return;
    const n = parseInt(text, 10);
    if (Number.isFinite(n)) {
      const fixed = Math.max(min, Math.min(max, n));
      if (fixed !== value) onChange(fixed);
    }
    setText(null);
  };

  return (
    <View style={styles.valueBox}>
      <TextInput
        value={text ?? String(value)}
        onChangeText={onType}
        onFocus={() => setText(String(value))}
        onBlur={finish}
        onSubmitEditing={finish}
        keyboardType="number-pad"
        returnKeyType="done"
        selectTextOnFocus
        maxLength={digits}
        accessibilityLabel={`${label} in minutes, ${min} to ${max}`}
        style={styles.stepInput}
      />
      <Text style={styles.stepUnit}>min</Text>
    </View>
  );
}

/** Optional account (for the whole app, not this routine): who you are signed in as, or why to make one. */
function AccountRow({ pad }: { pad: number }) {
  const name = useCube().account?.signedInAs ?? null;
  return (
    <Pressable
      onPress={() => router.push('/account')}
      style={[styles.section, styles.check, { paddingVertical: pad - 4 }]}
      accessibilityRole="button"
      accessibilityLabel={name ? `Account: ${name}` : 'Account (optional)'}
    >
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.rowText}>Account</Text>
        <Text style={styles.help} numberOfLines={2}>
          {name ? `Signed in as ${name}` : 'Optional. Keeps your routines and history when you change phone or browser.'}
        </Text>
      </View>
      <View style={{ transform: [{ rotate: '-90deg' }] }}>
        <Chevron direction="down" />
      </View>
    </Pressable>
  );
}

function SoundRow({ pad, routine, onChange }: { pad: number; routine: Routine; onChange: (patch: Partial<Routine>) => void }) {
  return (
    <CheckRow
      pad={pad}
      label="Breathing sounds"
      help="A soft tone as each breath begins: higher to breathe in, lower to breathe out. Follow it with your eyes closed."
      checked={routine.breathSound}
      onPress={() => onChange({ breathSound: !routine.breathSound })}
    />
  );
}

function CheckRow({ pad, label, help, checked, onPress }: {
  pad: number; label: string; help: string; checked: boolean; onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.section, styles.check, { paddingVertical: pad - 4 }]}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
    >
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.rowText}>{label}</Text>
        <Text style={styles.help}>{help}</Text>
      </View>
      <View style={[styles.box, checked && { backgroundColor: colors.text, borderColor: colors.text }]}>
        {checked ? <Check color="#000000" size={11} /> : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg },
  done: { alignSelf: 'center', minHeight: 44, minWidth: 120, alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 12 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 20, paddingHorizontal: 40 },
  emptyText: { color: colors.muted, fontSize: 15 },
  primary: { minHeight: 52, minWidth: 200, borderRadius: 999, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  primaryText: { color: '#000000', fontSize: 15, fontWeight: '500' },
  body: { flex: 1 },
  bodyContent: { flexGrow: 1, paddingHorizontal: 28 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  name: { color: colors.text, fontSize: 26, fontWeight: '300', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border },
  section: { borderTopWidth: 1, borderTopColor: colors.line },
  swatches: { flexDirection: 'row', justifyContent: 'space-between' },
  // flex: 10 swatches must fit a 375 px phone (319 px of row); each needs 30 px for its ring.
  swatchHit: { flex: 1, maxWidth: 34, height: 44, alignItems: 'center', justifyContent: 'center' },
  swatchRing: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  swatch: { width: 22, height: 22, borderRadius: 11 },
  swatchTaken: { opacity: 0.2 },
  stepRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  rowText: { color: colors.text, fontSize: 15 },
  stepper: { flexDirection: 'row', alignItems: 'center' },
  stepBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  stepSign: { color: colors.text, fontSize: 22, fontWeight: '300' },
  valueBox: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'center', gap: 6, minWidth: 72 },
  stepInput: {
    // Fixed width: a web text field is ~20 characters wide by default.
    color: colors.text, fontSize: 17, width: 40, textAlign: 'right', fontVariant: ['tabular-nums'],
    paddingVertical: 4, paddingHorizontal: 2, borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  stepUnit: { color: colors.muted, fontSize: 15 },
  choiceValue: { color: colors.text, fontSize: 17, minWidth: 72, textAlign: 'center', fontVariant: ['tabular-nums'] },
  modeSwitch: { flexDirection: 'row', borderWidth: 1, borderColor: colors.border, borderRadius: 999, padding: 3 },
  modeOption: { flex: 1, minHeight: 38, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  modeOptionOn: { backgroundColor: colors.text },
  modeText: { color: colors.muted, fontSize: 14 },
  modeTextOn: { color: '#000000', fontWeight: '500' },
  bar: { flexDirection: 'row', height: 3, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.border, marginTop: 10 },
  help: { color: colors.muted, fontSize: 12, marginTop: 8 },
  card: {
    width: CARD_WIDTH, borderRadius: 16, borderWidth: 1, borderColor: colors.border, padding: 14, gap: 6,
  },
  cardOn: { borderColor: colors.text },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 20 },
  cardTitle: { color: colors.text, fontSize: 15, fontWeight: '500' },
  cardCheck: { width: 16, height: 16, borderRadius: 8, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center' },
  cardDetail: { color: colors.muted, fontSize: 12 },
  cardWhy: { color: colors.soft, fontSize: 12, lineHeight: 17 },
  check: { flexDirection: 'row', alignItems: 'center', gap: 16, borderBottomWidth: 1, borderBottomColor: colors.line, minHeight: 64 },
  box: { width: 24, height: 24, borderRadius: 6, borderWidth: 1.5, borderColor: colors.muted, alignItems: 'center', justifyContent: 'center' },
  delete: { alignSelf: 'center', minHeight: 44, minWidth: 140, alignItems: 'center', justifyContent: 'center', marginBottom: 20 },
  deleteText: { color: colors.faint, fontSize: 13 },
});
