/**
 * Stats (swipe down from home): day streak, minutes today, and one row per
 * routine with a dot for each of the last 28 days (filled = 2 minutes or
 * more that day). History syncs automatically; there is no sync button.
 */

import { useEffect, useRef } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Chevron } from '@/components/icons';
import type { LinkState } from '@/lib/ble';
import { confirmAction } from '@/lib/dialog';
import { displayColor } from '@/lib/protocol';
import { displayName, type Routine } from '@/lib/routines';
import type { HabitRow } from '@/lib/stats';
import { colors, type } from '@/theme';

const DOT = 7;
const GAP = 3;
const WEEK_GAP = 6;

export interface StatsProps {
  routines: Routine[];
  rows: HabitRow[];
  streak: number;
  minutesToday: number;
  loaded: boolean;
  link: LinkState;
  lastSeenAt: number | null;
  cubeName: string;
  visible: boolean;
  onBack: () => void;
  onForget: () => void;
}

export function StatsPage(props: StatsProps) {
  const fade = useRef(new Animated.Value(0)).current;

  // Numbers fade in each time the page comes into view.
  useEffect(() => {
    if (!props.visible) return;
    fade.setValue(0);
    Animated.timing(fade, { toValue: 1, duration: 700, useNativeDriver: true }).start();
  }, [props.visible, fade]);

  const byId = new Map(props.rows.map((r) => [r.id, r]));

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

        {/* Scrolls only when there are more routines than fit. */}
        <ScrollView style={styles.rowsScroll} contentContainerStyle={styles.rows} nestedScrollEnabled showsVerticalScrollIndicator={false}>
          {props.routines.map((routine) => {
            const row = byId.get(routine.id);
            return row ? <HabitLine key={routine.id} routine={routine} row={row} /> : null;
          })}
          <View style={styles.axis}>
            <Text style={styles.axisText}>4 weeks ago</Text>
            <Text style={styles.axisText}>Today</Text>
          </View>
        </ScrollView>

        <Text style={styles.sync} accessibilityLiveRegion="polite">{syncText(props.link, props.lastSeenAt)}</Text>
      </View>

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

      <Pressable onPress={props.onBack} style={styles.back} accessibilityRole="button" accessibilityLabel="Back to routines">
        <Chevron direction="up" />
      </Pressable>
    </View>
  );
}

function HabitLine({ routine, row }: { routine: Routine; row: HabitRow }) {
  const minutes = Math.floor(row.todaySeconds / 60);
  const today = row.doneToday ? `${minutes} min today · ` : '';
  const note = row.doneToday
    ? row.streak > 1 ? `${row.streak} days in a row` : 'day 1'
    : row.streak > 0 ? `${row.streak} days in a row`
      : row.lastDoneDaysAgo === null ? 'Not yet'
        : row.lastDoneDaysAgo === 1 ? 'Last: yesterday' : `Last: ${row.lastDoneDaysAgo} days ago`;
  const doneCount = row.days.filter((d) => d.done).length;

  return (
    <View style={styles.row}>
      <View style={styles.rowHead}>
        <View style={styles.rowName}>
          <View style={[styles.chip, { backgroundColor: displayColor(routine.color) }]} />
          <Text style={styles.rowTitle} numberOfLines={1}>{displayName(routine)}</Text>
        </View>
        <Text style={styles.rowNote} numberOfLines={1}>
          <Text style={{ color: colors.text }}>{today}</Text>
          {note}
        </Text>
      </View>
      <View
        style={styles.dots}
        accessible
        accessibilityLabel={`${displayName(routine)}: done ${doneCount} of the last ${row.days.length} days`}
      >
        {row.days.map((d, i) => {
          const isToday = i === row.days.length - 1;
          return (
            <View
              key={d.date}
              style={[
                styles.dot,
                { marginLeft: i === 0 ? 0 : i % 7 === 0 ? GAP + WEEK_GAP : GAP },
                d.done
                  ? { backgroundColor: colors.text, borderColor: colors.text }
                  : { borderColor: isToday ? colors.muted : colors.border },
              ]}
            />
          );
        })}
      </View>
    </View>
  );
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
  body: { flex: 1, justifyContent: 'center', gap: 44, paddingHorizontal: 32, paddingTop: 24 },
  numbers: { flexDirection: 'row', gap: 16 },
  number: { flex: 1, gap: 10 },
  big: { color: colors.text, fontSize: 64, fontWeight: '200', lineHeight: 70, fontVariant: ['tabular-nums'] },
  rowsScroll: { flexGrow: 0, flexShrink: 1 },
  rows: { gap: 30 },
  row: { gap: 12 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 },
  rowName: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  chip: { width: 8, height: 8, borderRadius: 2 },
  rowTitle: { color: colors.text, fontSize: 15, flexShrink: 1 },
  rowNote: { color: colors.muted, fontSize: 12, flexShrink: 0 },
  dots: { flexDirection: 'row', alignItems: 'center' },
  dot: { width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 1 },
  axis: { flexDirection: 'row', justifyContent: 'space-between', width: 28 * DOT + 27 * GAP + 3 * WEEK_GAP },
  axisText: { color: colors.faint, fontSize: 11 },
  sync: { color: colors.faint, fontSize: 12, textAlign: 'center' },
  cube: { alignSelf: 'center', minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  cubeText: { color: colors.faint, fontSize: 11, letterSpacing: 1 },
  back: { alignSelf: 'center', minHeight: 44, minWidth: 120, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
});
