/**
 * The whole app on one screen, three pages stacked vertically:
 *
 *   Stats   (swipe down from home)
 *   Home    (swipe left/right between routines)
 *   Edit    (swipe up from home)
 *
 * Before anything is set up it shows a welcome page instead: pair a cube,
 * use the app without one, or sign in to an account (all optional but one).
 */

import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View,
  type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { slotViews } from '@/components/CubeModes';
import { EditPage } from '@/components/EditPage';
import { HomePage } from '@/components/HomePage';
import { StatsPage } from '@/components/StatsPage';
import { unlockBreathSound } from '@/lib/breathSound';
import { takenColors } from '@/lib/cubeModes';
import { showMessage } from '@/lib/dialog';
import { loadCelebratedToday, loadHints, saveCelebratedToday, saveHints, type Hints } from '@/lib/prefs';
import { anyTaskStreak, habitRows, secondsToday } from '@/lib/stats';
import { useCube } from '@/state/CubeContext';
import { useGoals } from '@/state/GoalsContext';
import { colors } from '@/theme';

const STATS = 0;
const HOME = 1;
const EDIT = 2;
const WEB = Platform.OS === 'web';

export default function Main() {
  const cube = useCube();

  if (!cube.ready || (cube.profileUid && !cube.routinesLoaded && !cube.error)) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }
  if (!cube.profileUid) return <Welcome />;
  return <Pages />;
}

function Welcome() {
  const cube = useCube();
  const [busy, setBusy] = useState(false);
  const withoutCube = async () => {
    setBusy(true);
    try {
      await cube.startWithoutCube();
    } catch (e) {
      showMessage('Could not start', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SafeAreaView style={[styles.center, { gap: 20, paddingHorizontal: 40 }]}>
      <View style={styles.dashedCube} />
      <Text style={styles.title}>Pair your cube</Text>
      <Text style={styles.body}>
        Plug your cube into USB-C so its Bluetooth is on, then pair it once. After that the app finds it by itself.
      </Text>
      <Pressable onPress={() => router.push('/pair')} style={styles.primary} accessibilityRole="button">
        <Text style={styles.primaryText}>Pair</Text>
      </Pressable>
      <Pressable onPress={withoutCube} disabled={busy} style={styles.secondary} accessibilityRole="button">
        {busy ? <ActivityIndicator color={colors.muted} /> : <Text style={styles.secondaryText}>No cube? Use it on your phone</Text>}
      </Pressable>
      {cube.error ? <Text style={styles.error}>{cube.error}</Text> : null}
      <Pressable onPress={() => router.push('/account')} style={styles.signIn} accessibilityRole="button">
        <Text style={styles.signInText}>Have an account? Sign in</Text>
      </Pressable>
    </SafeAreaView>
  );
}

function Pages() {
  const cube = useCube();
  const goals = useGoals();
  // After joining a shared goal: open on the routine it added.
  const { r: openRoutine } = useLocalSearchParams<{ r?: string }>();
  const pager = useRef<ScrollViewInstance>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [page, setPage] = useState(HOME);
  const [index, setIndex] = useState(0);
  const [hints, setHints] = useState<Hints>({ stats: false, edit: false });
  const [celebrated, setCelebrated] = useState<string[] | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    loadHints().then(setHints);
    loadCelebratedToday().then(setCelebrated);
  }, []);

  // Keep "today" current if the app stays open past midnight.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  const routines = cube.routines;
  const current = index < routines.length ? routines[index] : null;

  useEffect(() => {
    if (typeof openRoutine !== 'string') return;
    const i = routines.findIndex((x) => x.id === openRoutine);
    if (i >= 0) setIndex(i);
    router.setParams({ r: undefined });
  }, [openRoutine, routines]);

  // Keep the index valid when routines are added or removed.
  useEffect(() => {
    if (index > routines.length) setIndex(routines.length);
  }, [index, routines.length]);

  const rows = useMemo(() => habitRows(cube.sessions, routines, 28, now), [cube.sessions, routines, now]);
  const doneToday = useMemo(() => new Set(rows.filter((r) => r.doneToday).map((r) => r.id)), [rows]);
  const streak = useMemo(() => anyTaskStreak(cube.sessions, routines, now), [cube.sessions, routines, now]);
  const minutesToday = Math.floor(secondsToday(cube.sessions, now) / 60);

  // The cube's mode slots, once the cube has shown it supports them.
  const cubeModes = cube.cubeHasModes ? cube.cubeModes : null;
  const activeSlot = typeof cube.status?.slot === 'number' ? cube.status.slot : null;
  const slots = useMemo(
    () => (cubeModes ? slotViews(cubeModes, routines, activeSlot) : null),
    [cubeModes, routines, activeSlot],
  );
  const taken = useMemo(
    () => (cubeModes && current ? takenColors(cubeModes, routines, [current.id]) : new Set<string>()),
    [cubeModes, routines, current],
  );

  const goTo = (p: number, animated = true) => {
    pager.current?.scrollTo({ y: p * size.height, animated });
    arrive(p);
  };

  const arrive = (p: number) => {
    setPage(p);
    if ((p === STATS && !hints.stats) || (p === EDIT && !hints.edit)) {
      const next = { stats: hints.stats || p === STATS, edit: hints.edit || p === EDIT };
      setHints(next);
      saveHints(next);
    }
  };

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (width === size.width && height === size.height) return;
    setSize({ width, height });
  };

  // After the first layout (or a size change), show the page we are on without
  // animating. Only on size changes: page changes scroll by themselves.
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  useEffect(() => {
    if (!size.height) return;
    const id = setTimeout(() => pager.current?.scrollTo({ y: pageRef.current * size.height, animated: false }), 0);
    return () => clearTimeout(id);
  }, [size.height]);

  const onScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!size.height) return;
    const p = Math.round(e.nativeEvent.contentOffset.y / size.height);
    if (p !== page) arrive(p);
  };

  // Browsers send no "scroll finished" event: read the page once the scroll snaps onto one.
  const onWebScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!size.height) return;
    const ratio = e.nativeEvent.contentOffset.y / size.height;
    if (Math.abs(ratio - Math.round(ratio)) < 0.02) onScrollEnd(e);
  };

  const reconnect = () => {
    cube.reconnect();
  };

  const create = () => {
    const r = cube.createRoutine();
    setIndex(cube.routines.length); // The new routine is appended at the end.
    goTo(EDIT);
    return r;
  };

  const onCelebrated = (id: string) => {
    setCelebrated((list) => {
      const next = [...(list ?? []), id];
      saveCelebratedToday(next);
      return next;
    });
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'bottom']}>
      {cube.error ? (
        <Pressable onPress={cube.clearError} style={styles.errorBar} accessibilityRole="button" accessibilityHint="Dismisses the message">
          <Text style={styles.error} numberOfLines={2}>{cube.error}</Text>
        </Pressable>
      ) : null}
      {cube.paired && cube.link === 'choose' ? (
        <Pressable onPress={reconnect} style={styles.errorBar} accessibilityRole="button">
          <Text style={styles.reconnect}>Reconnect to your cube</Text>
        </Pressable>
      ) : null}
      {cube.paired && cube.link === 'unsupported' ? (
        <View style={styles.errorBar}>
          <Text style={styles.error}>This browser has no Bluetooth. Open the app in Chrome or Edge.</Text>
        </View>
      ) : null}
      <View style={styles.column} onLayout={onLayout}>
        {size.height > 0 ? (
          <ScrollView
            ref={pager}
            snapToInterval={size.height}
            snapToAlignment="start"
            pagingEnabled={WEB}
            decelerationRate="fast"
            disableIntervalMomentum
            showsVerticalScrollIndicator={false}
            bounces={false}
            overScrollMode="never"
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={WEB ? 50 : undefined}
            onScroll={WEB ? onWebScroll : undefined}
            onMomentumScrollEnd={onScrollEnd}
            onScrollEndDrag={(e) => {
              // No momentum (slow drag): snapping still happens, read the page after it settles.
              const y = e.nativeEvent.contentOffset.y;
              if (Math.abs(y / size.height - Math.round(y / size.height)) < 0.02) onScrollEnd(e);
            }}
          >
            <View style={{ height: size.height }}>
              <StatsPage
                routines={routines}
                rows={rows}
                sessions={cube.sessions}
                now={now}
                streak={streak}
                minutesToday={minutesToday}
                loaded={cube.sessionsLoaded}
                link={cube.link}
                lastSeenAt={cube.lastSeenAt}
                cubeName={cube.paired?.name ?? null}
                visible={page === STATS}
                onBack={() => goTo(HOME)}
                onForget={() => cube.forget()}
                onPair={() => router.push('/pair')}
                goals={goals.goals}
                myUid={goals.myUid}
              />
            </View>
            <View style={{ height: size.height }}>
              <HomePage
                width={size.width}
                routines={routines}
                doneToday={doneToday}
                index={Math.min(index, routines.length)}
                onIndexChange={setIndex}
                battery={typeof cube.status?.battery === 'number' ? cube.status.battery : null}
                charging={cube.status?.usb === true}
                batteryUnplugged={typeof cube.status?.battery_unplugged === 'number' ? cube.status.battery_unplugged : null}
                statsHintSeen={hints.stats}
                editHintSeen={hints.edit}
                onOpenStats={() => goTo(STATS)}
                onOpenEdit={() => goTo(EDIT)}
                onCreate={create}
                onJoin={() => router.push('/join')}
                sendRoutine={cube.sendRoutine}
                onPractice={cube.paired ? undefined : (id) => {
                  unlockBreathSound(); // Inside the tap, so the browser lets the tones play.
                  router.push({ pathname: '/practice', params: { r: id } });
                }}
                cubeModes={cubeModes}
                activeSlot={activeSlot}
                putOnCube={cube.putOnCube}
                celebrated={celebrated ?? routines.map((r) => r.id)}
                onCelebrated={onCelebrated}
                visible={page === HOME && celebrated !== null}
              />
            </View>
            <View style={{ height: size.height }}>
              <EditPage
                routine={current}
                compact={size.height < 700}
                onChange={(patch) => current && cube.updateRoutine(current.id, patch)}
                onDelete={() => {
                  if (!current) return;
                  const id = current.id;
                  // A shared routine leaves its goal first, so the others stop waiting for it.
                  if (current.goalId) goals.leaveGoal(id).catch(() => undefined).finally(() => cube.deleteRoutine(id));
                  else cube.deleteRoutine(id);
                  setIndex((i) => Math.max(0, i - 1));
                  goTo(HOME);
                }}
                onCreate={create}
                onDone={() => goTo(HOME)}
                slots={slots}
                takenColors={taken}
                putOnCube={cube.putOnCube}
                takeOffCube={cube.takeOffCube}
              />
            </View>
          </ScrollView>
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' },
  dashedCube: { width: 120, height: 120, borderRadius: 30, borderWidth: 1, borderStyle: 'dashed', borderColor: '#4A4A4A', marginBottom: 12 },
  title: { color: colors.text, fontSize: 28, fontWeight: '300' },
  body: { color: colors.muted, fontSize: 14, lineHeight: 22, textAlign: 'center' },
  primary: { minHeight: 52, minWidth: 200, borderRadius: 999, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, marginTop: 8 },
  primaryText: { color: '#000000', fontSize: 15, fontWeight: '500' },
  secondary: { minHeight: 44, minWidth: 200, alignItems: 'center', justifyContent: 'center' },
  secondaryText: { color: colors.soft, fontSize: 14 },
  signIn: { position: 'absolute', bottom: 24, minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  signInText: { color: colors.faint, fontSize: 12 },
  // In a wide browser window the app stays phone-sized in the middle.
  column: { flex: 1, width: '100%', maxWidth: WEB ? 430 : undefined, alignSelf: 'center' },
  errorBar: { paddingHorizontal: 24, paddingVertical: 8 },
  error: { color: colors.danger, fontSize: 12, textAlign: 'center' },
  reconnect: { color: colors.text, fontSize: 13, textAlign: 'center', textDecorationLine: 'underline' },
});
