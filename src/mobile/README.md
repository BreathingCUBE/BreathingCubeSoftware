# Breathing Cube phone app (iPhone + Android)

Expo / React Native app for configuring the cube over **BLE**. Routines and
history live in **Firebase** (project `the-cube-7885`). Black and white,
one screen, three pages:

| Page | How to get there | What it does |
|------|------------------|--------------|
| **Home** | opens here | Swipe left/right between routines. **Tap the routine's name** to send it to the cube. Last slide: **+ New**. Shows **✓ Done today** once you've done 2 minutes. |
| **Stats** | swipe **down** | Day streak, minutes today, and one row per routine with a dot for each of the last 28 days (filled = 2+ minutes that day). Syncs by itself. |
| **Edit** | swipe **up** | Task name, light colour, goal time (2–999 min, typed or −/+), breathing time, breathing pattern (seven, swipe to choose), continue after timer. Saves by itself. |

The phone never starts a session: the person double-taps the cube.

## How it talks to the cube (ESP32 C firmware, `src/cube_idf`)

- Service `6e2a0001-8f3b-4c1a-9b4e-2f1c0b5e7a10`, Command `…0002` (write), Status `…0003` (read/notify).
- **Use on cube** writes a settings payload with **no `"cmd"`**, so the cube
  saves it without starting (`CMD_SETTINGS`):
  `{"task_name":"Morning","task_time":120,"task_color":"#ffaa00ff","breathe_time":120,"pattern":"box","continue":true}`
- The app then waits (up to 60 s in total, including waiting for the cube to
  connect) for Status with `"last":"settings: ok"` **and** the sent task and
  time, so an older "settings: ok" is never mistaken for this one.
- Sessions: the app watches Status (`mode`, `elapsed`, `done`) and saves a
  session to Firestore when one ends while the phone is connected.

All six routine settings (name, goal time, colour, breathing time, pattern,
continue after timer) are applied by the cube firmware (`src/cube_idf`,
tested on the cube 2026-12-01). Coherent breathing is 6 s in / 6 s out on the
cube, because its LED chip has no 5.5 s step.

### Needs firmware work (the app is ready for it)

| Feature | Today | What the firmware needs |
|---------|-------|-------------------------|
| Battery icon | hidden | add `"battery": <0-100>` to the Status JSON |
| Sessions done while the phone was away | not recorded | a session outbox the app can read on connect |
| Cube confirms with a flash | screen flashes only | blink in the routine colour after `settings: ok` |

## One-time Firebase setup (console, project `the-cube-7885`)

1. **Authentication → Sign-in method → Anonymous → Enable.**
2. **Firestore → Rules**: merge in [`firebase/firestore.rules`](firebase/firestore.rules) and publish
   (publishing replaces the current rules, so compare first).

## Checks you can run on Windows

```
npm run typecheck    # TypeScript
npm test             # protocol, routines, session tracker and stats unit tests
```

## Get it on your phone (no app store needed)

Bluetooth is native code, so the app can't run in Expo Go. EAS builds it in
the cloud; you don't need a Mac or Android Studio.

**Once:**

```
npm install --global eas-cli
eas login                 # free Expo account
cd src/mobile
eas build:configure       # links this folder to an Expo project
```

### Android (easiest, free)

```
eas build --platform android --profile preview
```

When it finishes, EAS gives a link. Open it on the Android phone, download the
`.apk`, and allow "install unknown apps" when asked. Send the same link to
testers. Anyone with the link can install it unless you turn that off in EAS.

### iPhone (needs the Apple Developer Program, $99 USD/year)

Apple doesn't allow installing your own app on an iPhone from Windows without it.

```
eas device:create         # once per iPhone: open the link on that iPhone
eas build --platform ios --profile preview
```

Open the build link on a registered iPhone to install, then turn on
**Settings → Privacy & Security → Developer Mode** if iOS asks. Limits: up to
100 iPhones per year. Adding an iPhone later means building again. New Apple
accounts can take 24–72 h before a new device works.

## Later: the app stores

| | App Store (iPhone) | Google Play (Android) |
|-|--------------------|-----------------------|
| Account | Apple Developer Program, $99 USD/year | Google Play Console, $25 USD once |
| Build | `eas build -p ios --profile production` | `eas build -p android --profile production` (`.aab`) |
| Upload | `eas submit -p ios`. The app appears in **TestFlight** after ~10–15 min | `eas submit -p android` (needs a Google service account key). The first upload lands on the internal testing track |
| Go public | submit for App Review in App Store Connect | complete the store listing, then promote the release |

For 20 testers, **TestFlight** (iPhone) and **internal testing** (Google Play)
are smoother than store releases. Testers install from the store app and get
updates automatically. Apple also asks for a privacy policy URL and screenshots
before App Review.

## Files

- `src/app/index.tsx`: the three pages (stats / home / edit) and pairing prompt
- `src/app/pair.tsx`: scan for and pair a cube
- `src/components/`: `HomePage`, `StatsPage`, `EditPage`, `GlowCube` (breathing preview), `icons`
- `src/lib/protocol.ts`: UUIDs, commands, status parsing, settings command and answer check
- `src/lib/ble.ts`: permissions, scan, connect, auto-reconnect, send-and-confirm
- `src/lib/routines.ts`: routine model, limits, Firestore conversion
- `src/lib/stats.ts`: streaks, 2-minute "done" rule, per-routine rows
- `src/lib/repo.ts`: Firestore reads/writes
- `src/lib/sessionTracker.ts`: turns cube status into saved sessions
- `src/state/CubeContext.tsx`: app state
