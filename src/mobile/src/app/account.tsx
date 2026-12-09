/**
 * Account (optional): Google, a phone number (browsers only), or email +
 * password. Reached from the small "Account" at the bottom of the stats page,
 * or "Have an account? Sign in" on the welcome page. Cube owners never need
 * it; it keeps routines and history when you change phone or browser, and
 * links them to your cube.
 */

import type { ConfirmationResult } from 'firebase/auth';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { accountErrorText, canUseGoogle, canUsePhone, sendPasswordReset, sendPhoneCode } from '@/lib/account';
import { confirmAction } from '@/lib/dialog';
import { fullName } from '@/lib/goals';
import { normalizePhone } from '@/lib/phone';
import { useCube } from '@/state/CubeContext';
import { colors, type } from '@/theme';

type Mode = 'create' | 'signin';
const RECAPTCHA_ID = 'recaptcha-container';

function close() {
  if (router.canGoBack()) router.back();
  else router.replace('/');
}

export default function AccountScreen() {
  const params = useLocalSearchParams<{ mode?: string }>();
  const cube = useCube();
  const name = cube.account?.signedInAs ?? null;
  return name ? <SignedIn signedInAs={name} /> : <SignInForm first={params.mode === 'create' ? 'create' : params.mode === 'signin' ? 'signin' : null} />;
}

function SignedIn({ signedInAs }: { signedInAs: string }) {
  const cube = useCube();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Changing your name: null when not open.
  const [editing, setEditing] = useState<{ first: string; last: string } | null>(null);

  const startEditing = () => {
    const [first = '', ...rest] = (cube.account?.name ?? '').split(' ');
    setEditing({ first, last: rest.join(' ') });
    setProblem(null);
  };

  const saveName = async () => {
    if (!editing) return;
    const name = fullName(editing.first, editing.last);
    if (!name) return;
    setBusy(true);
    setProblem(null);
    try {
      await cube.setName(name);
      setEditing(null);
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    } finally {
      setBusy(false);
    }
  };

  const signOut = () =>
    confirmAction(
      'Sign out?',
      cube.paired
        ? 'Your cube keeps working on this phone. Sign in again to see your history on another phone.'
        : 'This phone goes back to the start. Sign in again to get your routines and history back.',
      'Sign out',
      async () => {
        setBusy(true);
        setProblem(null);
        try {
          await cube.signOut();
          close();
        } catch (e) {
          setProblem(accountErrorText(e));
        } finally {
          setBusy(false);
        }
      },
    );

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={{ gap: 6 }}>
        <Text style={type.label}>Signed in as</Text>
        <Text style={styles.title} numberOfLines={1}>{signedInAs}</Text>
      </View>

      {editing ? (
        <View style={styles.box}>
          <NameFields first={editing.first} last={editing.last} onChange={(first, last) => setEditing({ first, last })} onSubmit={saveName} />
          <Pressable
            onPress={saveName}
            disabled={busy || !editing.first.trim()}
            style={[styles.primary, (busy || !editing.first.trim()) && styles.disabled]}
            accessibilityRole="button"
          >
            {busy ? <ActivityIndicator color="#000000" /> : <Text style={styles.primaryText}>Save</Text>}
          </Pressable>
          <Pressable onPress={() => setEditing(null)} style={styles.secondary} accessibilityRole="button">
            <Text style={styles.secondaryText}>Cancel</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          <Text style={type.label}>Name</Text>
          <Text style={styles.body}>{cube.account?.name ?? 'Not set'} · shown to the others in shared goals</Text>
          <Pressable onPress={startEditing} style={[styles.secondary, { alignSelf: 'flex-start', paddingHorizontal: 0 }]} accessibilityRole="button">
            <Text style={styles.secondaryText}>Change name</Text>
          </Pressable>
        </View>
      )}
      <Text style={styles.body}>
        {cube.paired
          ? `Linked to ${cube.paired.name}. Sign in on another phone or browser to see your routines and history there.`
          : 'Your routines and history are saved to this account. Sign in on another phone or browser to see them there.'}
      </Text>
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
      <Pressable onPress={signOut} disabled={busy} style={styles.secondary} accessibilityRole="button">
        {busy ? <ActivityIndicator color={colors.muted} /> : <Text style={styles.secondaryText}>Sign out</Text>}
      </Pressable>
    </ScrollView>
  );
}

function SignInForm({ first }: { first: Mode | null }) {
  const cube = useCube();
  const [google, setGoogle] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const others = canUseGoogle || canUsePhone;

  const withGoogle = async () => {
    setGoogle(true);
    setProblem(null);
    try {
      await cube.signInWithGoogle();
      close();
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    } finally {
      setGoogle(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.body}>
        Optional. An account keeps your routines and history when you change phone or browser
        {cube.paired ? ', and links them to your cube. Your cube works without one.' : '.'}
      </Text>

      {canUseGoogle ? (
        <Pressable onPress={withGoogle} disabled={google} style={styles.outline} accessibilityRole="button">
          {google ? <ActivityIndicator color={colors.muted} /> : <Text style={styles.outlineText}>Continue with Google</Text>}
        </Pressable>
      ) : null}
      {canUsePhone ? (
        phoneOpen ? (
          <PhoneForm onCancel={() => setPhoneOpen(false)} />
        ) : (
          <Pressable onPress={() => setPhoneOpen(true)} style={styles.outline} accessibilityRole="button">
            <Text style={styles.outlineText}>Use your phone number</Text>
          </Pressable>
        )
      ) : null}
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}

      {others ? (
        <View style={styles.or} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={styles.orLine} />
          <Text style={styles.orText}>or with email</Text>
          <View style={styles.orLine} />
        </View>
      ) : null}

      <EmailForm first={first} />

      {cube.profileUid && !cube.paired ? (
        <Text style={styles.help}>
          Signing in to an account you already have shows that account’s routines; the ones made on this phone stay behind.
        </Text>
      ) : null}
    </ScrollView>
  );
}

/** A number, then the code texted to it. The invisible reCAPTCHA lives in RECAPTCHA_ID. */
function PhoneForm({ onCancel }: { onCancel: () => void }) {
  const cube = useCube();
  const [number, setNumber] = useState('');
  const [code, setCode] = useState('');
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const phone = normalizePhone(number);

  const send = async () => {
    if (!phone) {
      setProblem('Type the number with its country code, like +1 604 555 0123.');
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      setConfirmation(await sendPhoneCode(phone, RECAPTCHA_ID));
      setCode('');
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!confirmation || code.trim().length < 6) return;
    setBusy(true);
    setProblem(null);
    try {
      await cube.confirmPhone(confirmation, code);
      close();
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.box}>
      {!confirmation ? (
        <>
          <View style={{ gap: 6 }}>
            <Text style={type.label} nativeID="phoneLabel">Phone number</Text>
            <TextInput
              value={number}
              onChangeText={setNumber}
              onSubmitEditing={send}
              placeholder="+1 604 555 0123"
              placeholderTextColor={colors.faint}
              keyboardType="phone-pad"
              autoComplete="tel"
              textContentType="telephoneNumber"
              returnKeyType="send"
              accessibilityLabelledBy="phoneLabel"
              accessibilityLabel="Phone number"
              style={styles.input}
            />
          </View>
          <Pressable onPress={send} disabled={busy || !number.trim()} style={[styles.primary, (busy || !number.trim()) && styles.disabled]} accessibilityRole="button">
            {busy ? <ActivityIndicator color="#000000" /> : <Text style={styles.primaryText}>Text me a code</Text>}
          </Pressable>
        </>
      ) : (
        <>
          <Text style={styles.body}>We texted a code to {phone}.</Text>
          <View style={{ gap: 6 }}>
            <Text style={type.label} nativeID="codeLabel">Code</Text>
            <TextInput
              value={code}
              onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
              onSubmitEditing={confirm}
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              returnKeyType="done"
              accessibilityLabelledBy="codeLabel"
              accessibilityLabel="Code"
              style={[styles.input, styles.code]}
            />
          </View>
          <Pressable onPress={confirm} disabled={busy || code.length < 6} style={[styles.primary, (busy || code.length < 6) && styles.disabled]} accessibilityRole="button">
            {busy ? <ActivityIndicator color="#000000" /> : <Text style={styles.primaryText}>Confirm</Text>}
          </Pressable>
          <Pressable onPress={() => setConfirmation(null)} style={styles.secondary} accessibilityRole="button">
            <Text style={styles.secondaryText}>Send a new code</Text>
          </Pressable>
        </>
      )}
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
      <Pressable onPress={onCancel} style={styles.secondary} accessibilityRole="button">
        <Text style={styles.secondaryText}>Cancel</Text>
      </Pressable>
      {/* Where Firebase puts its invisible reCAPTCHA (a DOM id in the browser). */}
      <View nativeID={RECAPTCHA_ID} />
    </View>
  );
}

function EmailForm({ first }: { first: Mode | null }) {
  const cube = useCube();
  // Someone already using the app most likely wants to keep it: create.
  // On the welcome page they are coming back: sign in.
  const [mode, setMode] = useState<Mode>(first ?? (cube.profileUid ? 'create' : 'signin'));
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const ready = email.trim().length > 3 && password.length > 0 && (mode === 'signin' || (firstName.trim() !== '' && lastName.trim() !== ''));

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    setNote(null);
    try {
      if (mode === 'create') await cube.createAccount(email, password, fullName(firstName, lastName));
      else await cube.signIn(email, password);
      close();
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    setProblem(null);
    if (email.trim().length <= 3) {
      setProblem('Type your email first.');
      return;
    }
    try {
      await sendPasswordReset(email);
      setNote(`If ${email.trim()} has an account, an email with a link to set a new password is on its way.`);
    } catch (e) {
      setProblem(accountErrorText(e) || null);
    }
  };

  return (
    <>
      <View style={styles.switch} accessibilityRole="tablist">
        {(['create', 'signin'] as const).map((m) => (
          <Pressable
            key={m}
            onPress={() => {
              setMode(m);
              setProblem(null);
              setNote(null);
            }}
            style={[styles.option, mode === m && styles.optionOn]}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === m }}
          >
            <Text style={[styles.optionText, mode === m && styles.optionTextOn]}>{m === 'create' ? 'Create account' : 'Sign in'}</Text>
          </Pressable>
        ))}
      </View>

      <View style={{ gap: 18 }}>
        {mode === 'create' ? (
          <NameFields
            first={firstName}
            last={lastName}
            onChange={(f, l) => {
              setFirstName(f);
              setLastName(l);
            }}
          />
        ) : null}
        <View style={{ gap: 6 }}>
          <Text style={type.label} nativeID="emailLabel">Email</Text>
          <TextInput
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            keyboardType="email-address"
            textContentType="emailAddress"
            returnKeyType="next"
            accessibilityLabelledBy="emailLabel"
            accessibilityLabel="Email"
            style={styles.input}
          />
        </View>
        <View style={{ gap: 6 }}>
          <Text style={type.label} nativeID="passwordLabel">Password</Text>
          <TextInput
            value={password}
            onChangeText={setPassword}
            onSubmitEditing={submit}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
            textContentType={mode === 'create' ? 'newPassword' : 'password'}
            returnKeyType="go"
            placeholder={mode === 'create' ? 'At least 6 characters' : undefined}
            placeholderTextColor={colors.faint}
            accessibilityLabelledBy="passwordLabel"
            accessibilityLabel="Password"
            style={styles.input}
          />
        </View>
      </View>

      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
      {note ? <Text style={styles.body}>{note}</Text> : null}

      <Pressable
        onPress={submit}
        disabled={!ready || busy}
        style={[styles.primary, (!ready || busy) && styles.disabled]}
        accessibilityRole="button"
      >
        {busy ? (
          <ActivityIndicator color="#000000" />
        ) : (
          <Text style={styles.primaryText}>{mode === 'create' ? 'Create account' : 'Sign in'}</Text>
        )}
      </Pressable>
      {mode === 'signin' ? (
        <Pressable onPress={forgot} style={styles.secondary} accessibilityRole="button">
          <Text style={styles.secondaryText}>Forgot password?</Text>
        </Pressable>
      ) : null}
    </>
  );
}

/** First and last name, side by side: shown to the others in shared goals. */
function NameFields({ first, last, onChange, onSubmit }: {
  first: string;
  last: string;
  onChange: (first: string, last: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <View style={{ flexDirection: 'row', gap: 16 }}>
      <View style={{ flex: 1, gap: 6 }}>
        <Text style={type.label} nativeID="firstLabel">First name</Text>
        <TextInput
          value={first}
          onChangeText={(t) => onChange(t, last)}
          autoComplete="given-name"
          textContentType="givenName"
          autoCapitalize="words"
          returnKeyType="next"
          accessibilityLabelledBy="firstLabel"
          accessibilityLabel="First name"
          style={styles.input}
        />
      </View>
      <View style={{ flex: 1, gap: 6 }}>
        <Text style={type.label} nativeID="lastLabel">Last name</Text>
        <TextInput
          value={last}
          onChangeText={(t) => onChange(first, t)}
          onSubmitEditing={onSubmit}
          autoComplete="family-name"
          textContentType="familyName"
          autoCapitalize="words"
          returnKeyType={onSubmit ? 'done' : 'next'}
          accessibilityLabelledBy="lastLabel"
          accessibilityLabel="Last name"
          style={styles.input}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 32, gap: 24, maxWidth: 430, width: '100%', alignSelf: 'center' },
  title: { color: colors.text, fontSize: 22, fontWeight: '300' },
  body: { color: colors.soft, fontSize: 14, lineHeight: 22 },
  help: { color: colors.muted, fontSize: 12, lineHeight: 18 },
  input: { color: colors.text, fontSize: 17, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border },
  code: { fontSize: 24, letterSpacing: 8, fontVariant: ['tabular-nums'] },
  problem: { color: colors.danger, fontSize: 13, lineHeight: 19 },
  box: { gap: 16, borderWidth: 1, borderColor: colors.border, borderRadius: 20, padding: 20 },
  outline: {
    minHeight: 52, borderRadius: 999, borderWidth: 1, borderColor: colors.border2,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24,
  },
  outlineText: { color: colors.text, fontSize: 15 },
  or: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  orLine: { flex: 1, height: 1, backgroundColor: colors.line },
  orText: { color: colors.faint, fontSize: 12 },
  switch: { flexDirection: 'row', borderWidth: 1, borderColor: colors.border, borderRadius: 999, padding: 3 },
  option: { flex: 1, minHeight: 38, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  optionOn: { backgroundColor: colors.text },
  optionText: { color: colors.muted, fontSize: 14 },
  optionTextOn: { color: '#000000', fontWeight: '500' },
  primary: { minHeight: 52, borderRadius: 999, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  primaryText: { color: '#000000', fontSize: 15, fontWeight: '500' },
  disabled: { opacity: 0.4 },
  secondary: { alignSelf: 'center', minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  secondaryText: { color: colors.muted, fontSize: 13, textDecorationLine: 'underline' },
});
