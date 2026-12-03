/**
 * The cube's 5 mode slots on screen:
 *  - ModeStrip: five small squares in the cube's colours (home, top left);
 *    the active mode has a ring. Tap one to jump to that routine.
 *  - SwapSheet: the cube is full, so ask which mode to replace.
 */

import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import type { CubeModes } from '@/lib/cubeModes';
import { displayColor } from '@/lib/protocol';
import { displayName, type Routine } from '@/lib/routines';
import { colors, type } from '@/theme';

export interface SlotView {
  slot: number;
  routine: Routine | null;
  active: boolean;
}

export function slotViews(modes: CubeModes | null, routines: Routine[], activeSlot: number | null): SlotView[] {
  return (modes ?? []).map((id, slot) => ({
    slot,
    routine: (id && routines.find((r) => r.id === id)) || null,
    active: slot === activeSlot,
  }));
}

export function ModeStrip({ slots, onJump }: { slots: SlotView[]; onJump: (routineId: string) => void }) {
  if (!slots.length) return null;
  return (
    <View style={styles.strip} accessibilityLabel="Modes on your cube">
      {slots.map(({ slot, routine, active }) => (
        <Pressable
          key={slot}
          onPress={() => routine && onJump(routine.id)}
          disabled={!routine}
          style={styles.miniHit}
          accessibilityRole="button"
          accessibilityLabel={
            routine ? `Mode ${slot + 1}: ${displayName(routine)}${active ? ', active' : ''}` : `Mode ${slot + 1}: empty`
          }
        >
          <View style={[styles.miniRing, active && { borderColor: colors.text }]}>
            <View
              style={[
                styles.mini,
                routine
                  ? { backgroundColor: displayColor(routine.color), borderColor: displayColor(routine.color) }
                  : { borderColor: colors.faint, borderStyle: 'dashed' },
              ]}
            />
          </View>
        </Pressable>
      ))}
    </View>
  );
}

export function SwapSheet({ visible, name, slots, onPick, onCancel }: {
  visible: boolean;
  name: string;
  slots: SlotView[];
  onPick: (slot: number) => void;
  onCancel: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <Pressable style={styles.backdrop} onPress={onCancel} accessibilityLabel="Cancel">
        <Pressable style={styles.sheet} onPress={() => undefined}>
          <Text style={type.label}>Your cube holds 5 modes</Text>
          <Text style={styles.title}>Replace which one with {name}?</Text>
          {slots.map(({ slot, routine, active }) => (
            <Pressable
              key={slot}
              onPress={() => onPick(slot)}
              style={styles.row}
              accessibilityRole="button"
              accessibilityLabel={`Replace mode ${slot + 1}${routine ? `, ${displayName(routine)}` : ''}`}
            >
              <View style={[styles.dot, { backgroundColor: routine ? displayColor(routine.color) : 'transparent' }]} />
              <Text style={styles.rowName} numberOfLines={1}>{routine ? displayName(routine) : 'Empty'}</Text>
              <Text style={styles.rowMeta}>{active ? 'Active' : `Mode ${slot + 1}`}</Text>
            </Pressable>
          ))}
          <Pressable onPress={onCancel} style={styles.cancel} accessibilityRole="button">
            <Text style={styles.cancelText}>Cancel</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  strip: { position: 'absolute', left: 12, bottom: 0, flexDirection: 'row', alignItems: 'center', minHeight: 44 },
  miniHit: { width: 20, height: 44, alignItems: 'center', justifyContent: 'center' },
  miniRing: { padding: 2, borderRadius: 5, borderWidth: 1, borderColor: 'transparent' },
  mini: { width: 10, height: 10, borderRadius: 3, borderWidth: 1 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  sheet: {
    width: '100%', maxWidth: 380, backgroundColor: '#0D0D0D', borderRadius: 20, borderWidth: 1, borderColor: colors.border,
    padding: 22, gap: 6,
  },
  title: { color: colors.text, fontSize: 20, fontWeight: '300', marginTop: 4, marginBottom: 10 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 52, borderTopWidth: 1, borderTopColor: colors.line,
  },
  dot: { width: 16, height: 16, borderRadius: 5, borderWidth: 1, borderColor: colors.border2 },
  rowName: { color: colors.text, fontSize: 16, flex: 1 },
  rowMeta: { color: colors.muted, fontSize: 12 },
  cancel: { alignSelf: 'center', minHeight: 44, minWidth: 120, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  cancelText: { color: colors.muted, fontSize: 14 },
});
