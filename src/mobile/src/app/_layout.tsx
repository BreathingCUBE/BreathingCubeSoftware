import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { CubeProvider } from '@/state/CubeContext';
import { GoalsProvider } from '@/state/GoalsContext';
import { colors } from '@/theme';

export default function RootLayout() {
  return (
    <CubeProvider>
      <GoalsProvider>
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
          <Stack.Screen name="join" options={{ title: 'Join a shared goal', presentation: 'modal' }} />
          <Stack.Screen name="account" options={{ title: 'Account', presentation: 'modal' }} />
          <Stack.Screen name="practice" options={{ headerShown: false, presentation: 'fullScreenModal', animation: 'fade' }} />
        </Stack>
      </GoalsProvider>
    </CubeProvider>
  );
}
