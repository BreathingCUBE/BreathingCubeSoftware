/**
 * Stats (swipe down from home): day streak, minutes today, and one row per
 * routine with a dot for each of the last 7 days (filled = 2 minutes or more
 * that day, ring = some practice, faint = none). Swipe the dots sideways to
 * see earlier weeks. Tap a dot to see that day: minutes, number of sessions,
 * and a strip showing when each session happened and how long it was.
 * History syncs automatically; there is no sync button. At the bottom, small:
 * the paired cube (tap to forget it) or "Pair a cube", and the optional account.
 *
 * A shared routine (goals.ts) fills its dot from the bottom as each person
 * does their 2 minutes: a third per person in a group of three, full white
 * once everyone has. Its day detail lists who has done it.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Chevron } from '@/components/icons';
import type { LinkState } from '@/lib/ble';
import { confirmAction } from '@/lib/dialog';
import { goalDay, goalNote, goalStreak, type GoalDay } from '@/lib/goals';
import { displayColor } from '@/lib/protocol';
import { displayName, type Routine } from '@/lib/routines';
import {
  axisMaxMinutes, dayKey, spreadBars, weekRows, weeksOfHistory, type HabitRow, type SessionDoc, type WeekDay,
} from '@/lib/stats';
import type { GoalView } from '@/state/GoalsContext';
import { colors, type } from '@/theme';

const DOT = 22;
const SWIPE_PX = 40;         // A sideways drag this long changes the week.
const STRIP_FROM_HOUR = 6;   // The day strip runs 6 am .. midnight;
const STRIP_HOURS = 18;      // earlier sessions sit at its left edge.
const STRIP_HEIGHT = 64;
const BAR_WIDTH = 8;
const BAR_GAP = 4;           // At least this much black between two bars.
const Y_AXIS_WIDTH = 44;
const TIP_WIDTH = 110;

export interface StatsProps {
  routines: Routine[];
  rows: HabitRow[];
  sessions: SessionDoc[];
  now: Date;
  streak: number;
  minutesToday: number;
  loaded: boolean;
  link: LinkState;
  lastSeenAt: number | null;
  /** null: no cube paired (using the app on the phone). */
  cubeName: string | null;
  /** What the account is known by (email or phone); null: no account (anonymous). */
  accountName: string | null;
  visible: boolean;
  onBack: () => void;
  onForget: () => void;
  onPair: () => void;
  onAccount: () => void;
  /** Shared goals by id, and this profile's uid in them. */
  goals: Map<string, GoalView>;
  myUid: string | null;
}

/** A shared routine's row: each day of the week as the group saw it (null: you were not in it yet). */
interface SharedRow {
  days: (GoalDay | null)[];
  note: string;
}

export function StatsPage(props: StatsProps) {
  const fade = useRef(new Animated.Value(0)).current;
  const slide = useRef(new Animated.Value(0)).current;
  const [weeksBack, setWeeksBack] = useState(0);
  // The tapped dot: which routine, and which of the 7 days (6 = newest).
  const [selected, setSelected] = useState<{ id: string | null; day: number }>({ id: null, day: 6 });

  // Numbers fade in each time the page comes into view; it opens on today.
  useEffect(() => {
    if (!props.visible) return;
    fade.setValue(0);
    Animated.timing(fade, { toValue: 1, duration: 700, useNativeDriver: true }).start();
    setWeeksBack(0);
    setSelected({ id: null, day: 6 });
  }, [props.visible, fade]);

  const maxWeeksBack = useMemo(() => weeksOfHistory(props.sessions, props.now), [props.sessions, props.now]);
  const week = useMemo(
    () => weekRows(props.sessions, props.routines, weeksBack, props.now),
    [props.sessions, props.routines, weeksBack, props.now],
  );
  const notes = new Map(props.rows.map((r) => [r.id, r]));
  const { goals, myUid, routines, now } = props;
  const shared = useMemo(() => {
    const out = new Map<string, SharedRow>();
    if (!myUid) return out;
    for (const routine of routines) {
      const goal = routine.goalId ? goals.get(routine.goalId) : undefined;
      const row = week.find((w) => w.id === routine.id);
      if (!goal || goal.gone || !row) continue;
      const inIt = (d: GoalDay) => (d.people.some((p) => p.isMe) ? d : null);
      const today = goalDay(goal.members, dayKey(now), myUid);
      out.set(routine.id, {
        days: row.days.map((d) => inIt(goalDay(goal.members, d.date, myUid))),
        note: goalNote(today, goalStreak(goal.members, myUid, now)),
      });
    }
    return out;
  }, [goals, myUid, routines, now, week]);
  const selectedId = selected.id && props.routines.some((r) => r.id === selected.id) ? selected.id : props.routines[0]?.id ?? null;
  const selectedRoutine = props.routines.find((r) => r.id === selectedId) ?? null;
  const selectedDay = week.find((w) => w.id === selectedId)?.days[selected.day] ?? null;
  const selectedGroup = (selectedId && shared.get(selectedId)?.days[selected.day]) || null;

  // Latest values for the pan handlers, which are made once.
  const paging = useRef({ weeksBack, maxWeeksBack });
  paging.current = { weeksBack, maxWeeksBack };

  const changeWeek = (delta: number) => {
    const { weeksBack: w, maxWeeksBack: max } = paging.current;
    const next = Math.max(0, Math.min(max, w + delta));
    if (next === w) {
      Animated.spring(slide, { toValue: 0, useNativeDriver: true }).start();
      return;
    }
    // Older weeks come in from the left, newer from the right.
    const out = delta > 0 ? 1 : -1;
    Animated.timing(slide, { toValue: out * 60, duration: 120, useNativeDriver: true }).start(() => {
      setWeeksBack(next);
      slide.setValue(-out * 60);
      Animated.timing(slide, { toValue: 0, duration: 160, useNativeDriver: true }).start();
    });
  };
  const changeWeekRef = useRef(changeWeek);
  changeWeekRef.current = changeWeek;

  const pan = useMemo(
    () =>
      PanResponder.create({
        // Only clearly sideways drags; up and down still move between pages.
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_e, g) => slide.setValue(g.dx * 0.4),
        onPanResponderRelease: (_e, g) => {
          // Swipe right = back in time (like turning back a page).
          if (g.dx > SWIPE_PX) changeWeekRef.current(1);
          else if (g.dx < -SWIPE_PX) changeWeekRef.current(-1);
          else Animated.spring(slide, { toValue: 0, useNativeDriver: true }).start();
        },
        onPanResponderTerminate: () => Animated.spring(slide, { toValue: 0, useNativeDriver: true }).start(),
      }),
    [slide],
  );

  const days = week[0]?.days ?? [];

  return (
    <View style={styles.page}>
      <View style={styles.body}>
        <Animated.View
          style={[styles.numbers, { opacity: fade, transform: [{ translateY: fade.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }] }]}
        >
          <View style={styles.number}>
            <Text style={styles.big}>{props.loaded ? props.streak : '–'}</Text>
            <Text style={type.label}>Day streak</Text>
          </View>
          <View style={styles.number}>
            <Text style={styles.big}>{props.loaded ? props.minutesToday : '–'}</Text>
            <Text style={type.label}>Min today</Text>
          </View>
        </Animated.View>

        <View
          {...pan.panHandlers}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`Week: ${weekTitle(weeksBack, days)}`}
          accessibilityHint="Swipe right for earlier weeks, left for later ones"
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) => changeWeek(e.nativeEvent.actionName === 'decrement' ? 1 : -1)}
        >
          <View style={styles.weekHead}>
            <Text style={styles.weekTitle}>{weekTitle(weeksBack, days)}</Text>
            <Text style={styles.weekHint}>{weeksBack > 0 ? 'Swipe left for later' : maxWeeksBack > 0 ? 'Swipe right for earlier' : ''}</Text>
          </View>

          <Animated.View style={{ transform: [{ translateX: slide }] }}>
            {/* Scrolls only when there are more routines than fit. */}
            <ScrollView style={styles.rowsScroll} contentContainerStyle={styles.rows} nestedScrollEnabled showsVerticalScrollIndicator={false}>
              {props.routines.map((routine) => {
                const row = week.find((w) => w.id === routine.id);
                const note = notes.get(routine.id);
                return row && note ? (
                  <HabitLine
                    key={routine.id}
                    routine={routine}
                    note={note}
                    shared={shared.get(routine.id)}
                    days={row.days}
                    selectedDay={routine.id === selectedId ? selected.day : null}
                    isThisWeek={weeksBack === 0}
                    onSelect={(day) => setSelected({ id: routine.id, day })}
                  />
                ) : null;
              })}
              <View style={styles.dots}>
                {days.map((d) => (
                  <Text key={d.date} style={styles.weekday}>{weekday(d.date)}</Text>
                ))}
              </View>
            </ScrollView>
          </Animated.View>
        </View>

        {selectedRoutine && selectedDay ? (
          <DayDetail routine={selectedRoutine} day={selectedDay} group={selectedGroup} isToday={weeksBack === 0 && selected.day === 6} />
        ) : null}

        {props.cubeName ? (
          <Text style={styles.sync} accessibilityLiveRegion="polite">{syncText(props.link, props.lastSeenAt)}</Text>
        ) : null}
      </View>

      <View style={styles.footer}>
        {props.cubeName ? (
          <Pressable
            onPress={() =>
              confirmAction(
                `Forget ${props.cubeName}?`, 'The app stops connecting to this cube. Your routines and history stay saved.', 'Forget', props.onForget,
              )
            }
            style={styles.cube}
            accessibilityRole="button"
            accessibilityLabel={`Paired cube ${props.cubeName}. Double tap to forget it`}
          >
            <Text style={styles.cubeText}>{props.cubeName}</Text>
          </Pressable>
        ) : (
          <Pressable onPress={props.onPair} style={styles.cube} accessibilityRole="button">
            <Text style={styles.cubeText}>Pair a cube</Text>
          </Pressable>
        )}
        <Text style={styles.cubeText} accessibilityElementsHidden importantForAccessibility="no">·</Text>
        <Pressable
          onPress={props.onAccount}
          style={styles.cube}
          accessibilityRole="button"
          accessibilityLabel={props.accountName ? `Account: ${props.accountName}` : 'Account (optional)'}
        >
          <Text style={styles.cubeText} numberOfLines={1}>{props.accountName ?? 'Account'}</Text>
        </Pressable>
      </View>

      <Pressable onPress={props.onBack} style={styles.back} accessibilityRole="button" accessibilityLabel="Back to routines">
        <Chevron direction="up" />
      </Pressable>
    </View>
  );
}

function HabitLine(props: {
  routine: Routine;
  note: HabitRow;
  shared?: SharedRow;
  days: WeekDay[];
  selectedDay: number | null;
  isThisWeek: boolean;
  onSelect: (day: number) => void;
}) {
  const { routine, note: row } = props;
  const note = props.shared ? props.shared.note : row.doneToday
    ? row.streak > 1 ? `${row.streak} days in a row` : 'day 1'
    : row.streak > 0 ? `${row.streak} ${row.streak === 1 ? 'day' : 'days'} in a row`
      : row.lastDoneDaysAgo === null ? 'Not yet'
        : row.lastDoneDaysAgo === 1 ? 'Last: yesterday' : `Last: ${row.lastDoneDaysAgo} days ago`;

  return (
    <View style={styles.row}>
      <View style={styles.rowHead}>
        <View style={styles.rowName}>
          <View style={[styles.chip, { backgroundColor: displayColor(routine.color) }]} />
          <Text style={styles.rowTitle} numberOfLines={1}>{displayName(routine)}</Text>
        </View>
        <Text style={styles.rowNote} numberOfLines={1}>{note}</Text>
      </View>
      <View style={styles.dots}>
        {props.days.map((d, i) => {
          const isToday = props.isThisWeek && i === props.days.length - 1;
          const on = props.selectedDay === i;
          const group = props.shared?.days[i] ?? null;
          return (
            <Pressable
              key={d.date}
              onPress={() => props.onSelect(i)}
              style={styles.dotHit}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={
                group
                  ? `${displayName(routine)}, ${longDay(d.date)}: ${group.doneCount} of ${group.people.length} people done`
                  : `${displayName(routine)}, ${longDay(d.date)}: ${minutesText(d.seconds)}, ${sessionsText(d.sessions.length)}`
              }
            >
              <View style={[styles.dotRing, on && { borderColor: colors.text }]}>
                {group ? (
                  <GroupDot day={group} isToday={isToday} />
                ) : (
                  <View
                    style={[
                      styles.dot,
                      d.done
                        ? { backgroundColor: colors.text, borderColor: colors.text }
                        : d.seconds > 0
                          ? { borderColor: colors.text, borderWidth: 1.5 }
                          : { borderColor: isToday ? colors.muted : colors.border },
                    ]}
                  />
                )}
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/**
 * A shared day: fills from the bottom, one equal part per person who did
 * their 2 minutes, and is a full white dot once everyone has.
 */
function GroupDot({ day, isToday }: { day: GoalDay; isToday: boolean }) {
  const n = day.people.length;
  if (day.allDone) return <View style={[styles.dot, { backgroundColor: colors.text, borderColor: colors.text }]} />;
  const some = day.doneCount > 0 || day.people.some((p) => p.seconds > 0);
  return (
    <View style={[styles.dot, styles.groupDot, { borderColor: some ? colors.text : isToday ? colors.muted : colors.border }]}>
      {day.doneCount > 0 ? <View style={[styles.fill, { height: `${(100 * day.doneCount) / n}%` }]} /> : null}
    </View>
  );
}

/** The tapped day: minutes, sessions, and when they happened. */
function DayDetail({ routine, day, group, isToday }: { routine: Routine; day: WeekDay; group: GoalDay | null; isToday: boolean }) {
  const minutes = Math.round(day.seconds / 60);
  return (
    <View style={styles.detail}>
      <View style={styles.detailHead}>
        <Text style={styles.detailTitle} numberOfLines={1}>
          {displayName(routine)} · {isToday ? 'Today' : longDay(day.date)}
        </Text>
        {group ? (
          <Text style={styles.detailTitle}>{group.allDone ? 'Everyone' : `${group.doneCount} of ${group.people.length}`}</Text>
        ) : null}
      </View>
      {group ? (
        <View style={styles.people}>
          {group.people.map((p) => (
            <View
              key={p.uid}
              style={styles.person}
              accessible
              accessibilityLabel={`${p.name}: ${p.done ? 'done' : 'not yet'}, ${minutesText(p.seconds)}`}
            >
              <View
                style={[
                  styles.personMark,
                  p.done
                    ? { backgroundColor: colors.text, borderColor: colors.text }
                    : { borderColor: p.seconds > 0 ? colors.text : colors.border2 },
                ]}
              />
              <Text style={[styles.personName, !p.done && { color: colors.muted }]} numberOfLines={1}>{p.name}</Text>
              <Text style={styles.personMin}>{p.seconds > 0 ? minutesText(p.seconds) : '–'}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {group ? null : <View style={styles.detailNumbers}>
        <View>
          <Text style={styles.mid}>{minutes}</Text>
          <Text style={styles.small}>{minutes === 1 ? 'minute' : 'minutes'}</Text>
        </View>
        <View>
          <Text style={styles.mid}>{day.sessions.length}</Text>
          <Text style={styles.small}>{day.sessions.length === 1 ? 'session' : 'sessions'}</Text>
        </View>
      </View>}

      {day.sessions.length ? (
        <DayStrip key={day.date} day={day} />
      ) : (
        <Text style={styles.empty}>No sessions</Text>
      )}
    </View>
  );
}

/**
 * When each session happened (left to right, 6 am .. midnight) and how long
 * it was (bar height, against the minutes scale on the left). Bars all have
 * the same width and are nudged apart, so each session is one bar. Hover a
 * bar (or tap it on a phone) for its start time and exact length.
 */
function DayStrip({ day }: { day: WeekDay }) {
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const longest = Math.max(0, ...day.sessions.map((s) => s.seconds / 60));
  const top = axisMaxMinutes(longest);
  const wanted = day.sessions.map((s) => {
    const hour = s.start.getHours() + s.start.getMinutes() / 60;
    return Math.max(0, Math.min(1, (hour - STRIP_FROM_HOUR) / STRIP_HOURS)) * width;
  });
  const lefts = spreadBars(wanted, BAR_WIDTH, BAR_GAP, width);
  const shown = active !== null ? day.sessions[active] : null;
  // The label sits above its bar, kept inside the strip.
  const labelLeft = active !== null ? Math.max(0, Math.min(width - TIP_WIDTH, lefts[active] + BAR_WIDTH / 2 - TIP_WIDTH / 2)) : 0;

  return (
    <View>
      <View style={[styles.tipRow, { marginLeft: Y_AXIS_WIDTH }]}>
        {shown ? (
          <Text style={[styles.tip, { left: labelLeft }]} numberOfLines={1}>
            {clock(shown.start)} · {durationText(shown.seconds)}
          </Text>
        ) : null}
      </View>
      <View style={styles.stripRow}>
        <View style={styles.yAxis} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Text style={styles.axisText}>{top} min</Text>
          <Text style={styles.axisText}>{Number.isInteger(top / 2) ? top / 2 : ''}</Text>
          <Text style={styles.axisText}>0</Text>
        </View>
        <View style={styles.strip} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          <View style={[styles.grid, { top: 0 }]} />
          <View style={[styles.grid, { top: STRIP_HEIGHT / 2 }]} />
          {width > 0
            ? day.sessions.map((s, i) => (
                <Pressable
                  key={i}
                  onHoverIn={() => setActive(i)}
                  onHoverOut={() => setActive((a) => (a === i ? null : a))}
                  onPress={() => setActive((a) => (a === i ? null : i))}
                  // Wider than the bar, so it is easy to point at.
                  style={[styles.barHit, { left: lefts[i] - BAR_GAP / 2 }]}
                  accessibilityRole="button"
                  accessibilityLabel={`${clock(s.start)}, ${durationText(s.seconds)}`}
                >
                  <View
                    style={[
                      styles.bar,
                      { height: Math.max(3, (s.seconds / 60 / top) * STRIP_HEIGHT) },
                      active !== null && active !== i && { backgroundColor: colors.faint },
                    ]}
                  />
                </Pressable>
              ))
            : null}
        </View>
      </View>
      <View
        style={[styles.stripAxis, { marginLeft: Y_AXIS_WIDTH }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {['6 am', 'noon', '6 pm', '12 am'].map((t) => (
          <Text key={t} style={styles.axisText}>{t}</Text>
        ))}
      </View>
    </View>
  );
}

// ---------- Text ----------

const dateOf = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const weekday = (key: string) => dateOf(key).toLocaleDateString(undefined, { weekday: 'narrow' });
const longDay = (key: string) => dateOf(key).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
const shortDate = (key: string) => dateOf(key).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const clock = (t: Date) => t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const minutesText = (seconds: number) => `${Math.round(seconds / 60)} min`;
const sessionsText = (n: number) => (n === 1 ? '1 session' : `${n} sessions`);
const durationText = (seconds: number) => (seconds < 60 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`);

function weekTitle(weeksBack: number, days: WeekDay[]): string {
  if (weeksBack === 0 || days.length === 0) return 'Last 7 days';
  return `${shortDate(days[0].date)} – ${shortDate(days[days.length - 1].date)}`;
}

function syncText(link: LinkState, lastSeenAt: number | null): string {
  if (link === 'connected') return 'Connected to your cube · syncing automatically';
  if (link === 'bluetooth-off') return 'Bluetooth is off';
  if (link === 'no-permission') return 'Bluetooth permission is off';
  if (link === 'unsupported') return 'This browser has no Bluetooth. Use Chrome or Edge.';
  if (link === 'choose') return 'Tap “Reconnect” on home to find your cube again';
  if (!lastSeenAt) return 'Syncs automatically when your cube is plugged in nearby';
  const minutes = Math.round((Date.now() - lastSeenAt) / 60000);
  if (minutes < 1) return 'Synced just now';
  if (minutes < 60) return `Synced ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `Synced ${hours} h ago` : `Synced ${Math.round(hours / 24)} days ago`;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1, justifyContent: 'center', gap: 32, paddingHorizontal: 32, paddingTop: 24 },
  numbers: { flexDirection: 'row', gap: 16 },
  number: { flex: 1, gap: 10 },
  big: { color: colors.text, fontSize: 64, fontWeight: '200', lineHeight: 70, fontVariant: ['tabular-nums'] },
  weekHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 18 },
  weekTitle: { color: colors.soft, fontSize: 13 },
  weekHint: { color: colors.faint, fontSize: 11 },
  rowsScroll: { flexGrow: 0, flexShrink: 1, maxHeight: 220 },
  rows: { gap: 20 },
  row: { gap: 8 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 },
  rowName: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  chip: { width: 8, height: 8, borderRadius: 2 },
  rowTitle: { color: colors.text, fontSize: 15, flexShrink: 1 },
  rowNote: { color: colors.muted, fontSize: 12, flexShrink: 0 },
  dots: { flexDirection: 'row', justifyContent: 'space-between' },
  dotHit: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  dotRing: { width: DOT + 10, height: DOT + 10, borderRadius: (DOT + 10) / 2, borderWidth: 1, borderColor: 'transparent', alignItems: 'center', justifyContent: 'center' },
  dot: { width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 1 },
  groupDot: { overflow: 'hidden', justifyContent: 'flex-end' },
  fill: { width: '100%', backgroundColor: colors.text },
  weekday: { width: 40, textAlign: 'center', color: colors.faint, fontSize: 11 },
  detail: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 20, gap: 12 },
  detailHead: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  detailTitle: { color: colors.muted, fontSize: 13, flexShrink: 1 },
  // Two people a line: four people take two lines, about the height of the solo numbers.
  people: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 10 },
  person: { width: '50%', flexDirection: 'row', alignItems: 'center', gap: 8, paddingRight: 12 },
  personMark: { width: 10, height: 10, borderRadius: 5, borderWidth: 1 },
  personName: { color: colors.text, fontSize: 15, flexShrink: 1 },
  personMin: { color: colors.muted, fontSize: 12, marginLeft: 'auto', fontVariant: ['tabular-nums'] },
  detailNumbers: { flexDirection: 'row', gap: 32 },
  mid: { color: colors.text, fontSize: 34, fontWeight: '300', lineHeight: 40, fontVariant: ['tabular-nums'] },
  small: { color: colors.muted, fontSize: 12 },
  tipRow: { height: 18 },
  tip: { position: 'absolute', width: TIP_WIDTH, textAlign: 'center', color: colors.text, fontSize: 12, fontVariant: ['tabular-nums'] },
  stripRow: { flexDirection: 'row', marginTop: 4 },
  yAxis: { width: Y_AXIS_WIDTH, height: STRIP_HEIGHT + 8, marginTop: -6, justifyContent: 'space-between' },
  strip: { flex: 1, height: STRIP_HEIGHT, borderBottomWidth: 1, borderBottomColor: colors.border2 },
  grid: { position: 'absolute', left: 0, right: 0, height: 1, backgroundColor: colors.line },
  barHit: { position: 'absolute', top: 0, bottom: 0, width: BAR_WIDTH + BAR_GAP, alignItems: 'center', justifyContent: 'flex-end' },
  bar: { width: BAR_WIDTH, backgroundColor: colors.text, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  stripAxis: { flexDirection: 'row', justifyContent: 'space-between' },
  axisText: { color: colors.faint, fontSize: 11 },
  empty: { color: colors.faint, fontSize: 13 },
  sync: { color: colors.faint, fontSize: 12, textAlign: 'center' },
  footer: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', paddingHorizontal: 24 },
  cube: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, flexShrink: 1 },
  cubeText: { color: colors.faint, fontSize: 11, letterSpacing: 1 },
  back: { alignSelf: 'center', minHeight: 44, minWidth: 120, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
});
