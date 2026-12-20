import { router, Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Pressable, Text } from 'react-native';

import { CubeProvider } from '@/state/CubeContext';
import { GoalsProvider } from '@/state/GoalsContext';
import { colors } from '@/theme';

/** "Close" in the top corner of a pop-up page (a browser has no swipe down to close it). */
function CloseButton() {
  return (
    <Pressable
      onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
      style={{ paddingHorizontal: 16, minHeight: 44, justifyContent: 'center' }}
      accessibilityRole="button"
    >
      <Text style={{ color: colors.text, fontSize: 15 }}>Close</Text>
    </Pressable>
  );
}

const popUp = { presentation: 'modal' as const, headerRight: () => <CloseButton />, headerBackVisible: false };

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
          <Stack.Screen name="pair" options={{ title: 'Pair your cube', ...popUp }} />
          <Stack.Screen name="join" options={{ title: 'Join a shared goal', ...popUp }} />
          <Stack.Screen name="account" options={{ title: 'Account', ...popUp }} />
          <Stack.Screen name="practice" options={{ headerShown: false, presentation: 'fullScreenModal', animation: 'fade' }} />
        </Stack>
      </GoalsProvider>
    </CubeProvider>
  );
}
