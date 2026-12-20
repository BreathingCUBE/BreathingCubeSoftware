/**
 * "Shared goal" on the edit page. Off: turn it on and an invite link is made
 * and sent; the others see your account's name, so it needs an account
 * (without one it asks you to sign in). On: who is in it, a button
 * to send the link again (until 4 people are in), and turning it off leaves.
 */

import { useState } from 'react';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Check } from '@/components/icons';
import { confirmAction } from '@/lib/dialog';
import { GOAL_MAX_PEOPLE, inviteLink, namesText, orderMembers } from '@/lib/goals';
import { displayName, type Routine } from '@/lib/routines';
import { shareLink } from '@/lib/share';
import { useCube } from '@/state/CubeContext';
import { useGoals } from '@/state/GoalsContext';
import { colors } from '@/theme';

export function SharedGoal({ routine, pad }: { routine: Routine; pad: number }) {
  const goals = useGoals();
  const goal = routine.goalId ? goals.goals.get(routine.goalId) : undefined;
  const shared = !!routine.goalId;
  const [asking, setAsking] = useState(false);
  // The others see your account's name; no account, no sharing.
  const accountName = useCube().account?.name ?? null;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const invite = async (goalId: string) => {
    const result = await shareLink(inviteLink(goalId), `Do "${displayName(routine)}" with me on Breathing Cube:`);
    setNote(result === 'copied' ? 'Invite link copied.' : result === 'failed' ? `Send this link: ${inviteLink(goalId)}` : '');
  };

  const create = async () => {
    if (!accountName) return;
    setBusy(true);
    setNote('');
    try {
      const goalId = await goals.createGoal(routine.id, accountName);
      setAsking(false);
      await invite(goalId);
    } catch (e) {
      setNote(`Could not share: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const leave = () =>
    confirmAction(
      'Leave the shared goal?',
      goal?.gone ? 'It was removed. The routine stays yours.' : 'The others keep going without you. The routine and your history stay.',
      'Leave',
      async () => {
        setBusy(true);
        try {
          await goals.leaveGoal(routine.id);
        } catch (e) {
          setNote(`Could not leave: ${(e as Error).message}`);
        } finally {
          setBusy(false);
        }
      },
    );

  const toggle = () => {
    if (busy) return;
    if (shared) leave();
    else if (accountName) create();
    else {
      setAsking((a) => !a);
      setNote('');
    }
  };

  const people = goal && goals.myUid ? orderMembers(goal.members, goals.myUid) : [];
  const help = !shared
    ? `Do it with up to 3 others. A day counts once everyone has done 2 minutes.${accountName ? ` They see you as ${accountName}.` : ''}`
    : !goal
      ? 'Loading…'
      : goal.gone
        ? 'This shared goal was removed.'
        : people.length <= 1
          ? `Just you so far. Send the link to up to ${GOAL_MAX_PEOPLE - 1} people.`
          : `${namesText(people.map((m) => (m.uid === goals.myUid ? 'You' : m.name || 'Someone')))} · ${people.length} of ${GOAL_MAX_PEOPLE}`;

  return (
    <View style={styles.section}>
      <Pressable
        onPress={toggle}
        style={[styles.check, { paddingVertical: pad - 4 }]}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: shared, busy }}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={styles.rowText}>Shared goal</Text>
          <Text style={styles.help}>{help}</Text>
        </View>
        <View style={[styles.box, shared && { backgroundColor: colors.text, borderColor: colors.text }]}>
          {shared ? <Check color="#000000" size={11} /> : null}
        </View>
      </Pressable>

      {asking && !shared ? (
        <View style={[styles.more, { paddingBottom: pad }]}>
          <Text style={styles.help}>Sign in first, so the others know who you are.</Text>
          <View style={styles.buttons}>
            <Pressable
              onPress={() => {
                setAsking(false);
                router.push('/account');
              }}
              style={[styles.pill, styles.pillOn]}
              accessibilityRole="button"
            >
              <Text style={styles.pillOnText}>Sign in</Text>
            </Pressable>
            <Pressable onPress={() => setAsking(false)} style={styles.pill} accessibilityRole="button">
              <Text style={styles.pillText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {shared && goal && !goal.gone && !goal.full ? (
        <View style={[styles.more, { paddingBottom: pad }]}>
          <Pressable onPress={() => invite(goal.id)} style={[styles.pill, { alignSelf: 'flex-start' }]} accessibilityRole="button">
            <Text style={styles.pillText}>Send invite link</Text>
          </Pressable>
        </View>
      ) : null}

      {note ? <Text selectable style={[styles.help, { marginTop: 0, paddingBottom: pad }]}>{note}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.line },
  check: { flexDirection: 'row', alignItems: 'center', gap: 16, minHeight: 64 },
  rowText: { color: colors.text, fontSize: 15 },
  help: { color: colors.muted, fontSize: 12, marginTop: 8 },
  box: { width: 24, height: 24, borderRadius: 6, borderWidth: 1.5, borderColor: colors.muted, alignItems: 'center', justifyContent: 'center' },
  more: { gap: 14 },
  input: { color: colors.text, fontSize: 17, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border },
  buttons: { flexDirection: 'row', gap: 10 },
  pill: {
    minHeight: 40, paddingHorizontal: 18, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
    alignItems: 'center', justifyContent: 'center',
  },
  pillOn: { backgroundColor: colors.text, borderColor: colors.text, minWidth: 96 },
  pillText: { color: colors.soft, fontSize: 14 },
  pillOnText: { color: '#000000', fontSize: 14, fontWeight: '500' },
  disabled: { opacity: 0.4 },
});
