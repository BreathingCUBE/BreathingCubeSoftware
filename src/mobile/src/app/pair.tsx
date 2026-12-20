/**
 * Pairing: find the cube (advertising on USB-C power) and pick it.
 * Phone: a scan list. Browser: the browser's own device chooser, opened by a tap.
 */

import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { cubeBle, type FoundCube } from '@/lib/ble';
import { showMessage } from '@/lib/dialog';
import { useCube } from '@/state/CubeContext';
import { colors, type } from '@/theme';

export default function PairScreen() {
  const { pair } = useCube();
  const [found, setFound] = useState<FoundCube[]>([]);
  const [pairing, setPairing] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const chooser = cubeBle.needsChooser;

  useEffect(
    () =>
      cubeBle.scan(
        (cube) => setFound((list) => (list.some((c) => c.id === cube.id) ? list : [...list, cube])),
        (message) => setProblem(message),
      ),
    [],
  );

  const choose = async (cube: FoundCube) => {
    setPairing(cube.id);
    try {
      await pair(cube);
      if (router.canGoBack()) router.back();
      else router.replace('/');
    } catch (e) {
      showMessage('Pairing failed', (e as Error).message);
    } finally {
      setPairing(null);
    }
  };

  const openChooser = async () => {
    setProblem(null);
    try {
      const cube = await cubeBle.requestDevice();
      if (cube) await choose(cube);
    } catch (e) {
      setProblem((e as Error).message);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.body}>
        Plug your cube into USB-C. It shows up as BreathingCube-XXXX.
      </Text>
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
      {chooser ? (
        <Pressable onPress={openChooser} disabled={!!pairing} style={styles.primary} accessibilityRole="button">
          {pairing ? <ActivityIndicator color="#000000" /> : <Text style={styles.primaryText}>Choose your cube</Text>}
        </Pressable>
      ) : (
        <>
          {problem ? null : (
            <View style={styles.searching}>
              <ActivityIndicator color={colors.muted} />
              <Text style={type.label}>Searching</Text>
            </View>
          )}
          {found.map((cube) => (
            <Pressable
              key={cube.id}
              onPress={() => choose(cube)}
              disabled={!!pairing}
              style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
              accessibilityLabel={`Pair ${cube.name}`}
            >
              <Text style={styles.name}>{cube.name}</Text>
              {pairing === cube.id ? <ActivityIndicator color={colors.text} /> : <Text style={styles.signal}>Pair</Text>}
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 24, gap: 20, width: '100%', maxWidth: 480, alignSelf: 'center' },
  body: { color: colors.muted, fontSize: 14, lineHeight: 22 },
  problem: { color: colors.danger, fontSize: 13 },
  searching: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  row: {
    minHeight: 60, borderRadius: 999, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 24,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  name: { color: colors.text, fontSize: 17, fontWeight: '300' },
  signal: { color: colors.muted, fontSize: 13 },
  primary: { minHeight: 52, borderRadius: 999, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  primaryText: { color: '#000000', fontSize: 15, fontWeight: '500' },
});
