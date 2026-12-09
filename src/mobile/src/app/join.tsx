/**
 * Join a shared goal: opened by an invite link (web: /join?g=<goal id>), or
 * from "Join a shared goal" on the new-routine slide, where the link someone
 * sent is pasted. Joining adds a copy of the shared routine to your routines.
 * Someone new can join without a cube (they practise on the phone's screen).
 */

import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { GOAL_MAX_PEOPLE, GOAL_NAME_MAX, parseInvite } from '@/lib/goals';
import * as repo from '@/lib/repo';
import { fromDoc, routineSubtitle } from '@/lib/routines';
import { useCube } from '@/state/CubeContext';
import { useGoals } from '@/state/GoalsContext';
import { colors, type } from '@/theme';

export default function JoinScreen() {
  const params = useLocalSearchParams<{ g?: string }>();
  const cube = useCube();
  const goals = useGoals();
  const [goalId, setGoalId] = useState<string | null>(() => (typeof params.g === 'string' ? parseInvite(params.g) : null));
  const [pasted, setPasted] = useState('');
  // undefined: loading; null: no such goal.
  const [goal, setGoal] = useState<repo.GoalInfo | null | undefined>(undefined);
  // null until typed: shows the name you used last time.
  const [typed, setTyped] = useState<string | null>(null);
  const name = typed ?? goals.savedName;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!goalId || !cube.ready) return;
    let cancelled = false;
    repo.getGoal(goalId).then(
      (g) => !cancelled && setGoal(g),
      () => !cancelled && setGoal(null),
    );
    return () => {
      cancelled = true;
    };
  }, [goalId, cube.ready]);

  const readLink = () => {
    const id = parseInvite(pasted);
    if (id) {
      setProblem(null);
      setGoalId(id);
    } else {
      setProblem('That is not an invite link. Paste the whole link you were sent.');
    }
  };

  const join = async () => {
    if (!goalId) return;
    setBusy(true);
    setProblem(null);
    try {
      const routineId = await goals.joinGoal(goalId, name);
      router.replace({ pathname: '/', params: { r: routineId } });
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!goalId) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.body}>Paste the invite link someone sent you.</Text>
        <TextInput
          value={pasted}
          onChangeText={setPasted}
          onSubmitEditing={readLink}
          placeholder="https://…/join?g=…"
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          accessibilityLabel="Invite link"
          style={styles.input}
        />
        {problem ? <Text style={styles.problem}>{problem}</Text> : null}
        <Pressable onPress={readLink} disabled={!pasted.trim()} style={[styles.primary, !pasted.trim() && styles.disabled]} accessibilityRole="button">
          <Text style={styles.primaryText}>Continue</Text>
        </Pressable>
      </ScrollView>
    );
  }

  if (goal === undefined) {
    return (
      <View style={[styles.screen, styles.center]}>
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }

  if (goal === null) {
    return (
      <View style={[styles.screen, styles.center, { padding: 32, gap: 20 }]}>
        <Text style={styles.body}>This invite link does not work any more. Ask for a new one.</Text>
        <Pressable onPress={() => router.replace('/')} style={styles.secondary} accessibilityRole="button">
          <Text style={styles.secondaryText}>Back to the app</Text>
        </Pressable>
      </View>
    );
  }

  const routine = fromDoc('invite', goal.routine);
  const already = cube.routines.some((r) => r.goalId === goal.id);
  const full = !already && goal.members.length >= GOAL_MAX_PEOPLE;
  const detail = routine.mode === 'timer' ? `${routineSubtitle(routine)} · ${routine.goalMinutes} min` : routineSubtitle(routine);
  const ready = !!cube.profileUid && cube.routinesLoaded;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={{ gap: 6 }}>
        <Text style={styles.title}>{goal.name || 'Shared goal'}</Text>
        <Text style={styles.detail}>{detail}</Text>
      </View>
      <Text style={styles.body}>
        {goal.members.length} of {GOAL_MAX_PEOPLE} people. A day counts once everyone has done 2 minutes. You get this
        routine on your own cube, or on your phone if you have no cube.
      </Text>

      {already ? (
        <>
          <Text style={styles.body}>You are already in this goal.</Text>
          <Pressable onPress={() => router.replace('/')} style={styles.primary} accessibilityRole="button">
            <Text style={styles.primaryText}>Open the app</Text>
          </Pressable>
        </>
      ) : full ? (
        <Text style={styles.problem}>This goal already has {GOAL_MAX_PEOPLE} people.</Text>
      ) : !cube.profileUid ? (
        <>
          <Text style={styles.body}>Pair your cube first, or use the app on your phone. Then join.</Text>
          <Pressable onPress={() => router.push('/pair')} style={styles.primary} accessibilityRole="button">
            <Text style={styles.primaryText}>Pair a cube</Text>
          </Pressable>
          <Pressable
            onPress={() => cube.startWithoutCube().catch((e) => setProblem((e as Error).message))}
            style={styles.secondary}
            accessibilityRole="button"
          >
            <Text style={styles.secondaryText}>No cube? Use it on your phone</Text>
          </Pressable>
          {problem ? <Text style={styles.problem}>{problem}</Text> : null}
        </>
      ) : (
        <>
          <View style={{ gap: 8 }}>
            <Text style={type.label} nativeID="joinNameLabel">Your name</Text>
            <TextInput
              value={name}
              onChangeText={setTyped}
              onSubmitEditing={() => name.trim() && ready && join()}
              placeholder="Shown to the others"
              placeholderTextColor={colors.faint}
              maxLength={GOAL_NAME_MAX}
              returnKeyType="done"
              accessibilityLabelledBy="joinNameLabel"
              accessibilityLabel="Your name"
              style={styles.input}
            />
          </View>
          {problem ? <Text style={styles.problem}>{problem}</Text> : null}
          <Pressable
            onPress={join}
            disabled={busy || !ready || !name.trim()}
            style={[styles.primary, (busy || !ready || !name.trim()) && styles.disabled]}
            accessibilityRole="button"
          >
            {busy ? <ActivityIndicator color="#000000" /> : <Text style={styles.primaryText}>Join</Text>}
          </Pressable>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  center: { alignItems: 'center', justifyContent: 'center' },
  content: { padding: 32, gap: 24, maxWidth: 430, width: '100%', alignSelf: 'center' },
  title: { color: colors.text, fontSize: 28, fontWeight: '300' },
  detail: { color: colors.muted, fontSize: 13 },
  body: { color: colors.soft, fontSize: 14, lineHeight: 22 },
  input: {
    color: colors.text, fontSize: 17, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  problem: { color: colors.danger, fontSize: 13 },
  primary: { minHeight: 52, borderRadius: 999, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  primaryText: { color: '#000000', fontSize: 15, fontWeight: '500' },
  disabled: { opacity: 0.4 },
  secondary: { minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  secondaryText: { color: colors.muted, fontSize: 13, textDecorationLine: 'underline' },
});
