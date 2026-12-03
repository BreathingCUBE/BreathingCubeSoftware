import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { CubeProvider } from '@/state/CubeContext';
import { colors } from '@/theme';

export default function RootLayout() {
  return (
    <CubeProvider>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.bg },
          headerTintColor: colors.text,
          contentStyle: { backgroundColor: colors.bg },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="pair" options={{ title: 'Pair your cube', presentation: 'modal' }} />
      </Stack>
    </CubeProvider>
  );
}
