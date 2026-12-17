// Plain Node tests for the app's pure logic: `npm test`.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  base64ToText, displayColor, focusCommand, formatClock, normalizeColor, parseStatus, presetKey, textToBase64,
} from '../src/lib/protocol.ts';
import { SessionTracker } from '../src/lib/sessionTracker.ts';
import { currentStreak, heatmapWeeks, intensity, totals, weekRows, weeksOfHistory, type SessionDoc } from '../src/lib/stats.ts';

test('base64 round-trips UTF-8 (ble-plx sends base64)', () => {
  for (const s of ['stop', '{"cmd":"focus","task_time":1500}', 'Méditation ☯ 冥想', '']) {
    assert.equal(base64ToText(textToBase64(s)), s);
  }
  assert.equal(textToBase64('stop'), Buffer.from('stop').toString('base64'));
  assert.equal(base64ToText(Buffer.from('héllo').toString('base64')), 'héllo');
});

test('focus command matches what the cube parses', () => {
  const cmd = JSON.parse(focusCommand(1500, '  Deep work  ', '#00FF00'));
  assert.deepEqual(cmd, { cmd: 'focus', task_time: 1500, task_name: 'Deep work', task_color: '#00ff00ff' });
  assert.equal(JSON.parse(focusCommand(99999)).task_time, 59940); // 999 min limit.
  assert.equal(JSON.parse(focusCommand(0)).task_time, 1);
  assert.ok(focusCommand(60, 'x'.repeat(80)).length < 128, 'fits the cube command buffer');
});

test('status parsing tolerates notifications cut at the MTU', () => {
  assert.deepEqual(parseStatus('{"mode":"START","preset":90}'), { mode: 'START', preset: 90 });
  assert.equal(parseStatus('{"mode":"START","pre'), null);
});

test('colours and preset keys follow the server', () => {
  assert.equal(normalizeColor('#AABBCC'), '#aabbccff');
  assert.equal(displayColor('#ffaa00ff'), '#ffaa00');
  assert.equal(presetKey('  deep work '), 'Deep Work');
  assert.equal(presetKey("piano's scales"), "Piano'S Scales"); // Same as Python str.title().
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatClock(3725), '1:02:05');
});

test('session tracker records a session ended from the app or the cube', () => {
  const t = new SessionTracker();
  t.setColor('#ffaa00ff');
  const t0 = 1_000_000;
  assert.equal(t.update({ mode: 'START', task: 'Piano', preset: 600, elapsed: 0 }, t0), null);
  assert.equal(t.update({ mode: 'START', task: 'Piano', preset: 600, elapsed: 0, last: 'focus: ok' }, t0 + 500), null);
  const s = t.update({ mode: 'RESET', task: 'Piano', preset: 600, elapsed: 0 }, t0 + 125_000);
  assert.deepEqual(s, { task: 'Piano', elapsed_time: 125, task_color: '#ffaa00ff', endedAt: t0 + 125_000 });
});

test('a session that rang counts as its full preset', () => {
  const t = new SessionTracker();
  t.update({ mode: 'START', task: 'Read', preset: 60, elapsed: 0 }, 0);
  t.update({ mode: 'START', task: 'Read', preset: 60, elapsed: 60, done: true }, 65_000);
  assert.equal(t.update({ mode: 'RESET' }, 200_000)?.elapsed_time, 60);
});

test('joining mid-session uses the cube elapsed time; tiny sessions are ignored', () => {
  const t = new SessionTracker();
  t.update({ mode: 'START', task: 'A', preset: 600, elapsed: 100 }, 50_000);
  assert.equal(t.update({ mode: 'RESET' }, 70_000)?.elapsed_time, 120);
  t.update({ mode: 'START', task: 'B', preset: 600, elapsed: 0 }, 0);
  assert.equal(t.update({ mode: 'RESET' }, 2_000), null);
});

test('a new focus during a session closes the old one', () => {
  const t = new SessionTracker();
  t.update({ mode: 'START', task: 'A', preset: 600, elapsed: 0 }, 0);
  const ended = t.update({ mode: 'START', task: 'B', preset: 300, elapsed: 0 }, 90_000);
  assert.equal(ended?.task, 'A');
  assert.equal(ended?.elapsed_time, 90);
  assert.equal(t.update({ mode: 'RESET' }, 150_000)?.task, 'B');
});

test('stats: totals, streak and heatmap', () => {
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).toISOString().replace('Z', '+00:00');
  const sessions: SessionDoc[] = [
    { task: 'A', elapsed_time: 600, timestamp: at(2026, 11, 17) },
    { task: 'A', elapsed_time: 1800, timestamp: at(2026, 11, 16) },
    { task: 'B', elapsed_time: 3600, timestamp: at(2026, 11, 15) },
    { task: 'B', elapsed_time: 60, timestamp: at(2026, 11, 13) },
  ];
  assert.deepEqual(totals(sessions), { sessions: 4, hours: 1, minutes: 41 });
  assert.equal(currentStreak(sessions, new Date(2026, 10, 17, 20)), 3);
  assert.equal(currentStreak(sessions, new Date(2026, 10, 18, 9)), 3, 'today not done yet still counts');
  assert.equal(currentStreak(sessions, new Date(2026, 10, 19, 9)), 0);
  assert.deepEqual([0, 60, 600, 1800, 3600].map(intensity), [0, 1, 2, 3, 4]);
  const weeks = heatmapWeeks(sessions, 2, new Date(2026, 10, 17)); // Tue 17 Nov 2026
  assert.equal(weeks.length, 2);
  assert.equal(weeks[1][0]?.date, '2026-11-16'); // Monday of this week
  assert.equal(weeks[1][1]?.seconds, 600);
  assert.equal(weeks[1][2], null); // Future days
});

// ---------- Redesigned app: routines, "Use on cube", habit stats ----------

import {
  MAX_COMMAND_BYTES, settingsAnswer, settingsCommand,
} from '../src/lib/protocol.ts';
import {
  fromDoc, makeRoutineId, newRoutine, normalizeRoutine, presetsToRoutines, routineForTask, sortRoutines, toDoc,
} from '../src/lib/routines.ts';
import { anyTaskStreak, habitRows, secondsToday, streakOf } from '../src/lib/stats.ts';

test('settings command: only saves (no "cmd"), keys the cube reads, fits the cube buffer', () => {
  const cmd = JSON.parse(settingsCommand({
    name: '  Morning ', goalSeconds: 120, color: '#FFAA00', breatheSeconds: 600, pattern: 'box', continueAfter: true,
  }));
  assert.equal(cmd.cmd, undefined, 'a "cmd" key would make the cube start a session');
  assert.equal(cmd.task_name, 'Morning');
  assert.equal(cmd.task_time, 120);
  assert.equal(cmd.task_color, '#ffaa00ff');
  assert.equal(cmd.breathe_time, 120, 'breathing time never exceeds the goal');
  assert.equal(Number.isInteger(cmd.task_time), true, 'the C firmware only accepts whole numbers');
  const long = settingsCommand({
    name: '冥想'.repeat(40), goalSeconds: 59940, color: '#6f00d6ff', breatheSeconds: 59940, pattern: 'coherent', continueAfter: false,
  });
  assert.ok(new TextEncoder().encode(long).length <= MAX_COMMAND_BYTES, 'longest command fits MAX_COMMAND_BYTES');
  assert.equal(JSON.parse(settingsCommand({ name: '   ', goalSeconds: 0, color: '#000000', breatheSeconds: -5, pattern: 'box', continueAfter: true })).task_name, 'Untitled');
});

test('cube answer: ok only when the cube shows what was sent; stale answers are ignored', () => {
  const sent = { task_name: 'Morning', task_time: 120 };
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'Morning', preset: 120, last: 'settings: ok' }, sent), 'ok');
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'Old', preset: 600, last: 'settings: ok' }, sent), null, 'previous command');
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'Morning', preset: 120, last: 'start: ok' }, sent), null);
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'Morning', preset: 120 }, sent), null);
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'x', preset: 1, last: 'settings: no valid settings' }, sent), 'rejected');
  assert.equal(settingsAnswer({ mode: 'RESET', task: 'Morn', preset: 120, last: 'settings: ok' }, sent), 'ok', 'name cut by the cube');
});

test('routines: defaults, limits and Firestore round trip', () => {
  const r = newRoutine('r1', '2026-12-01T00:00:00.000Z', 'Morning');
  assert.deepEqual([r.goalMinutes, r.breatheMinutes, r.continueAfter, r.pattern], [2, 2, true, 'box']);
  const fixed = normalizeRoutine({ ...r, goalMinutes: 0, breatheMinutes: 50, pattern: 'nope' as never, color: 'red' });
  assert.equal(fixed.goalMinutes, 2, 'goal never below the 2-minute habit');
  assert.equal(fixed.breatheMinutes, 2);
  assert.equal(fixed.pattern, 'box');
  assert.match(fixed.color, /^#[0-9a-f]{8}$/);
  assert.equal(normalizeRoutine({ ...r, goalMinutes: 500 }).goalMinutes, 500);
  assert.equal(normalizeRoutine({ ...r, goalMinutes: 5000 }).goalMinutes, 999);
  const back = fromDoc('r1', toDoc({ ...r, goalMinutes: 10, breatheMinutes: 3, pattern: '478', continueAfter: false }));
  assert.deepEqual([back.goalMinutes, back.breatheMinutes, back.pattern, back.continueAfter, back.name], [10, 3, '478', false, 'Morning']);
  assert.equal(fromDoc('x', {}).goalMinutes, 2, 'missing fields get safe defaults');
  assert.match(makeRoutineId(), /^r[0-9a-z]+$/, 'safe in a Firestore field path');
});

test('routines: legacy presets convert, order is stable, sessions match by name', () => {
  const list = presetsToRoutines({ Read: { task_name: 'Read', task_time: 1500, task_color: '#00ff00ff' }, Nap: { task_time: 30 } }, 1_000);
  assert.equal(list.length, 2);
  assert.equal(list[0].goalMinutes, 25);
  assert.equal(list[1].goalMinutes, 2, '30 s preset becomes the 2-minute minimum');
  assert.notEqual(list[0].id, list[1].id);
  const sorted = sortRoutines([{ ...list[1], createdAt: 'b' }, { ...list[0], createdAt: 'a' }]);
  assert.equal(sorted[0].name, 'Read');
  assert.equal(routineForTask(list, '  read ')?.id, list[0].id);
  assert.equal(routineForTask(list, 'Other'), undefined);
});

test('habit stats: 2 minutes counts, streaks allow today to be pending', () => {
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).toISOString().replace('Z', '+00:00');
  const routines = [{ id: 'a', name: 'Morning' }, { id: 'b', name: 'Read' }];
  const sessions = [
    { task: 'Morning', elapsed_time: 90, timestamp: at(2026, 12, 1, 8), routine_id: 'a' },
    { task: 'Morning', elapsed_time: 45, timestamp: at(2026, 12, 1, 20), routine_id: 'a' }, // 135 s today: done
    { task: 'Morning', elapsed_time: 300, timestamp: at(2026, 11, 30) },                    // matched by name
    { task: 'Morning', elapsed_time: 119, timestamp: at(2026, 11, 29) },                    // 1 s short
    { task: 'Read', elapsed_time: 600, timestamp: at(2026, 11, 30) },
    { task: 'Read', elapsed_time: 600, timestamp: at(2026, 11, 29) },
  ];
  const today = new Date(2026, 11, 1, 21);
  const [a, b] = habitRows(sessions, routines, 28, today);
  assert.equal(a.days.length, 28);
  assert.equal(a.days[27].date, '2026-12-01');
  assert.equal(a.todaySeconds, 135);
  assert.equal(a.doneToday, true);
  assert.equal(a.streak, 2, 'today + yesterday; the 119 s day breaks it');
  assert.equal(b.doneToday, false);
  assert.equal(b.streak, 2, 'today not done yet still keeps the streak');
  assert.equal(b.lastDoneDaysAgo, 1);
  assert.equal(anyTaskStreak(sessions, routines, today), 3, 'Read covers the 29th');
  assert.equal(secondsToday(sessions, today), 135);
  assert.deepEqual([streakOf([]), streakOf([true, false]), streakOf([true, true, false]), streakOf([false, true, true])], [0, 1, 2, 2]);
});

test('continue after timer: the time past the goal counts; without it the goal counts', () => {
  const keep = new SessionTracker();
  keep.update({ mode: 'START', task: 'Read', preset: 120, elapsed: 0, continue: true }, 0);
  keep.update({ mode: 'START', task: 'Read', preset: 120, elapsed: 120, done: true, continue: true }, 120_000);
  assert.equal(keep.update({ mode: 'RESET' }, 300_000)?.elapsed_time, 300, 'kept going to 5 min');
  const stop = new SessionTracker();
  stop.update({ mode: 'START', task: 'Read', preset: 120, elapsed: 0, continue: false }, 0);
  stop.update({ mode: 'START', task: 'Read', preset: 120, elapsed: 120, done: true, continue: false }, 120_000);
  assert.equal(stop.update({ mode: 'RESET' }, 300_000)?.elapsed_time, 120, 'cube stopped at the goal');
  const phase = new SessionTracker();
  phase.update({ mode: 'START', task: 'Read', preset: 600, elapsed: 0 }, 0);
  assert.equal(phase.update({ mode: 'START', task: 'Read', preset: 600, elapsed: 120, phase: 'still' }, 120_000), null,
    'switching to still light is not a new session');
});

// ---------- Breathing patterns must match the cube firmware exactly ----------

import { readFileSync } from 'node:fs';

import { PATTERNS, PATTERN_ORDER, breathPhases } from '../src/lib/routines.ts';

// The firmware's shape table: name, five levels (percent), four step times (ms).
function firmwareShapes(): Map<string, { levels: number[]; times: number[] }> {
  const source = readFileSync(new URL('../../cube_idf/main/cube_app.c', import.meta.url), 'utf8');
  const shape = /\[BREATH_\w+\]\s*=\s*\{"(\w+)",\s*\{([\d,\s]+)\},\s*\{([\d,\s]+)\}\}/g;
  const numbers = (list: string) => list.split(',').map((s) => Number(s.trim()));
  return new Map([...source.matchAll(shape)].map((m) => [m[1], { levels: numbers(m[2]), times: numbers(m[3]) }]));
}

test('every app breathing pattern is exactly what the cube firmware draws', () => {
  const firmware = new Map<string, [number, number][]>();
  for (const [name, { levels, times }] of firmwareShapes()) {
    const steps: [number, number][] = [];
    for (let i = 0; i < 4; i++) {
      if (times[i] > 0) steps.push([levels[i + 1] / 100, times[i] / 1000]);
    }
    firmware.set(name, steps);
  }
  // The firmware may know more (retired patterns stay, for modes already on a cube).
  for (const name of PATTERN_ORDER) assert.ok(firmware.has(name), `${name}: the firmware draws it`);
  for (const name of PATTERN_ORDER) {
    assert.deepEqual(PATTERNS[name].segments, firmware.get(name), `${name}: same light steps`);
    assert.ok(PATTERNS[name].segments.length <= 4, `${name}: at most four LED chip steps`);
    // Whole seconds up to 8: the cube chains the LED chip's slopes to match.
    for (const [, seconds] of PATTERNS[name].segments) assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 8, `${name}: ${seconds} s step`);
    assert.ok(PATTERNS[name].why.length > 0 && PATTERNS[name].why.length <= 110, `${name}: a short reason`);
  }
});

test('breathing sounds keep the same time in the app and on the cube', () => {
  const source = readFileSync(new URL('../../cube_idf/main/cube_app.c', import.meta.url), 'utf8');
  // The cube works out breath in / out from its own shape table with the app's rule.
  assert.match(source, /breath_phases_ms\(current_breath_shape\(\)/);
  const shapes = firmwareShapes();
  for (const name of PATTERN_ORDER) {
    const { levels, times } = shapes.get(name)!;
    let inhale = 0;
    let out = false;
    for (let i = 0; i < 4; i++) {
      if (levels[i + 1] < levels[i]) out = true;
      if (!out) inhale += times[i];
    }
    const total = times.reduce((a, b) => a + b, 0);
    assert.deepEqual(breathPhases(name), { inhale: inhale / 1000, exhale: (total - inhale) / 1000 }, `${name}: same breath in and out`);
  }
  assert.deepEqual(breathPhases('coherent'), { inhale: 5, exhale: 5 });
  assert.deepEqual(breathPhases('energize'), { inhale: 2, exhale: 1 });
});

test('the breathing sounds setting is saved and sent to the cube', () => {
  const r = { ...routine('a', 'Calm', '#6f00d6ff'), breathSound: true };
  assert.equal(toDoc(r).breath_sound, true);
  assert.equal(fromDoc('a', toDoc(r)).breathSound, true);
  assert.equal(fromDoc('a', { name: 'Old', goal_time: 600 }).breathSound, false, 'older routines: off');
  assert.equal(JSON.parse(modeFields(r)).sound, true);
  assert.equal(JSON.parse(modeFields({ ...r, breathSound: false })).sound, false, 'always sent: a mode starts from the old slot');
  // The longest command: a stopwatch with colour changes and sounds, a long name in 3-byte characters.
  const longest = { ...routine('b', '冥想'.repeat(40), '#6f00d6ff'), mode: 'stopwatch' as const, colorEveryMinutes: 60, breathSound: true };
  assert.ok(fitsCube(modeCommandBody({ slot: 4, fields: modeFields(longest) })), 'fits MAX_COMMAND_BYTES');
});

test('a session the cube finished by itself is saved at its goal time', () => {
  const t = new SessionTracker();
  t.update({ mode: 'START', task: 'Calm', preset: 300, elapsed: 0, continue: false }, 0);
  // No "done" START status in between: the cube went straight back to RESET, done=true.
  const s = t.update({ mode: 'RESET', task: 'Calm', preset: 300, elapsed: 300, done: true, continue: false }, 302_500);
  assert.equal(s?.elapsed_time, 300);
  assert.equal(t.running, false);
});

// ---------- Cube modes (5 slots) and the cube's session log ----------

import {
  CUBE_SLOTS, UNKNOWN, applySyncStep, cubeSessionDoc, cubeSessionDocId, defaultModes, desiredSlots, emptyModes, fitsCube,
  mergeSessions, modeCommandBody, modeFields, nextSyncStep, normalizeModes, parseSessionsPage, placeOnCube,
  removeFromCube, takenColors, type SyncRecord,
} from '../src/lib/cubeModes.ts';
import { answerFor, commandWithId } from '../src/lib/protocol.ts';

const routine = (id: string, name: string, color: string) => ({ ...newRoutine(id, id, name), color });

test('answers are matched to their command by id', () => {
  assert.equal(JSON.parse(commandWithId({ cmd: 'select', slot: 2 }, 17)).id, 17);
  assert.equal(answerFor({ last: 'mode: ok #17' }, 17), 'ok');
  assert.equal(answerFor({ last: 'mode: needs task_name, task_color, task_time #9' }, 9), 'needs task_name, task_color, task_time');
  assert.equal(answerFor({ last: 'mode: ok #170' }, 17), null, 'a different id');
  assert.equal(answerFor({ last: 'mode: ok' }, 17), null);
  assert.equal(answerFor({}, 17), null);
});

test('cube modes: cleaned from Firestore, first setup keeps what the cube shows', () => {
  assert.deepEqual(normalizeModes(['a', 'gone', 'a', null, 'b', 'extra'], ['a', 'b']), ['a', null, null, null, 'b']);
  assert.deepEqual(normalizeModes('junk', ['a']), emptyModes());
  const list = [routine('a', 'Work', '#ffaa00ff'), routine('b', 'Read', '#0000ffff')];
  assert.deepEqual(defaultModes(list, { task: 'read', slot: 0 }), ['b', null, null, null, null]);
  assert.deepEqual(defaultModes(list, { task: 'Other', slot: 3 }), [null, null, null, 'a', null]);
  assert.deepEqual(defaultModes(list, null), ['a', null, null, null, null]);
  assert.deepEqual(defaultModes([], null), emptyModes());
});

test('cube modes: free slot, full cube, one colour per mode, the last mode stays', () => {
  const list = [
    routine('a', 'A', '#ffaa00ff'), routine('b', 'B', '#ffaa00ff'), routine('c', 'C', '#0000ffff'),
    routine('d', 'D', '#00ff00ff'), routine('e', 'E', '#ff69b4ff'), routine('f', 'F', '#6f00d6ff'),
  ];
  let modes: (string | null)[] = ['a', null, null, null, null];
  const b = placeOnCube(modes, list, 'b')!;
  assert.equal(b.slot, 1);
  assert.equal(b.recolor, '#ffffffff', 'B had the same colour as A: it gets the first free palette colour');
  modes = b.modes;
  assert.equal(placeOnCube(modes, list, 'a')?.slot, 0, 'already on the cube: stays in its slot');
  modes = ['a', 'b', 'c', 'd', 'e'];
  assert.equal(placeOnCube(modes, list, 'f'), null, 'full: the person must pick one to replace');
  const swapped = placeOnCube(modes, list, 'f', 2)!;
  assert.deepEqual(swapped.modes, ['a', 'b', 'f', 'd', 'e']);
  assert.equal(swapped.recolor, null);
  assert.ok(takenColors(modes, list, ['c']).has('#ffaa00ff'));
  assert.ok(!takenColors(modes, list, ['c']).has('#0000ffff'));
  assert.deepEqual(removeFromCube(['a', 'b', null, null, null], 'a'), [null, 'b', null, null, null]);
  assert.equal(removeFromCube(['a', null, null, null, null], 'a'), null, 'the cube needs one mode');
  assert.deepEqual(removeFromCube(['a', null, null, null, null], 'a', 'c'), ['c', null, null, null, null]);
});

test('mode sync: only what changed, everything after the cube changed, fill before clearing', () => {
  const list = [routine('a', 'Work', '#ffaa00ff'), routine('b', 'Read', '#0000ffff')];
  const desired = desiredSlots([null, 'a', null, 'b', null], list);
  // Unknown cube (no record, or a different mv): fill 1 and 3 first, then clear 0, 2, 4.
  let record: SyncRecord | null = null;
  let mv = 5;
  const order: (number | string)[] = [];
  for (let i = 0; i < 10; i++) {
    const step = nextSyncStep(desired, record, mv);
    if (!step) break;
    order.push(step.fields === null ? `clear ${step.slot}` : step.slot);
    record = applySyncStep(record, mv, step, mv + 1);
    mv += 1;
  }
  assert.deepEqual(order, [1, 3, 'clear 0', 'clear 2', 'clear 4']);
  assert.equal(nextSyncStep(desired, record, mv), null, 'in sync');
  assert.deepEqual(nextSyncStep(desired, record, mv + 1), { slot: 1, fields: desired[1] }, 'cube changed: resend');
  // An edit to one routine resends only its slot.
  const edited = desiredSlots([null, 'a', null, 'b', null], [{ ...list[0], goalMinutes: 30 }, list[1]]);
  assert.deepEqual(nextSyncStep(edited, record, mv), { slot: 1, fields: edited[1] });
  assert.equal(nextSyncStep(desiredSlots(emptyModes(), list), null, 1), null, 'never empties the whole cube');
  assert.equal(applySyncStep(null, 1, { slot: 0, fields: null }, 2).slots[4], UNKNOWN);
});

test('mode commands carry the routine and fit the cube buffer', () => {
  const r = { ...routine('a', '冥想'.repeat(40), '#6f00d6ff'), goalMinutes: 999, breatheMinutes: 999, pattern: 'energize' as const };
  const body = modeCommandBody({ slot: 4, fields: modeFields(r) });
  assert.equal(body.cmd, 'mode');
  assert.equal(body.slot, 4);
  assert.equal(body.task_time, 59940);
  assert.equal(body.pattern, 'energize');
  assert.ok(fitsCube(body), 'longest mode command fits MAX_COMMAND_BYTES');
  assert.deepEqual(modeCommandBody({ slot: 2, fields: null }), { cmd: 'mode', slot: 2, clear: true });
  assert.equal(CUBE_SLOTS, 5);
});

test('cube sessions become session_history documents with a fixed id', () => {
  const page = parseSessionsPage(
    '{"pending":2,"boot":4,"up":11,"clock":true,"s":[{"q":7,"t":1796207160,"u":19,"b":3,"d":120,"n":"Read"},{"q":8,"t":0,"u":5,"b":2,"d":300,"n":"Nap"}]}',
  )!;
  assert.equal(page.s.length, 2);
  assert.equal(parseSessionsPage('{"pending":1,"s":[{"q":1'), null, 'cut off');
  const list = [routine('r', 'Read', '#0000ff')];
  const doc = cubeSessionDoc(page.s[0], list);
  assert.equal(doc.timestamp, new Date(1796207160 * 1000).toISOString().replace('Z', '+00:00'));
  assert.deepEqual([doc.task, doc.elapsed_time, doc.routine_id, doc.task_color, doc.cube_seq], ['Read', 120, 'r', '#0000ffff', 7]);
  const unknown = cubeSessionDoc(page.s[1], list, new Date(2026, 11, 2, 9));
  assert.equal(unknown.time_unknown, true);
  assert.equal(unknown.routine_id, undefined);
  assert.equal(cubeSessionDocId('cube-70af0922d484', 7), 'cube-70af0922d484-7');
  const merged = mergeSessions([doc], [doc, unknown]);
  assert.equal(merged.length, 2, 'no duplicate when a page is saved twice');
  assert.ok(merged[0].timestamp >= merged[1].timestamp, 'newest first');
});

test('the firmware speaks the same mode and session protocol', () => {
  const commands = readFileSync(new URL('../../cube_idf/main/drivers/cube_commands.c', import.meta.url), 'utf8');
  for (const key of ['"slot"', '"clear"', '"epoch"', '"upto"', '"id"']) assert.ok(commands.includes(key), `firmware reads ${key}`);
  const app = readFileSync(new URL('../../cube_idf/main/cube_app.c', import.meta.url), 'utf8');
  for (const key of ['"q"', '"t"', '"u"', '"b"', '"d"', '"n"', '"pending"', '"mv"', '"slot"', '"clock"']) {
    assert.ok(app.includes(key), `firmware writes ${key}`);
  }
  const settings = readFileSync(new URL('../../cube_idf/main/drivers/device_settings.h', import.meta.url), 'utf8');
  assert.match(settings, new RegExp(`#define MODE_SLOTS\\s+${CUBE_SLOTS}\\b`), 'same number of slots as the app');
});

test('week view: 7 days per routine, sessions by start time, paging back a week', () => {
  const today = new Date(2026, 11, 3, 20, 0); // Thursday evening
  const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m);
  const iso = (t: Date) => t.toISOString();
  const routines = [{ id: 'r', name: 'Relax' }];
  const sessions: SessionDoc[] = [
    { task: 'Relax', elapsed_time: 300, timestamp: iso(at(3, 7, 30)), source: 'cube' },     // starts 7:30
    { task: 'Relax', elapsed_time: 60, timestamp: iso(at(3, 18, 1)) },                       // phone: ended 18:01, started 18:00
    { task: 'relax', elapsed_time: 90, timestamp: iso(at(2, 9, 0)), source: 'cube' },        // 90 s: practised, not done
    { task: 'Other', elapsed_time: 600, timestamp: iso(at(3, 12, 0)), source: 'cube' },      // not a routine
    { task: 'Relax', elapsed_time: 200, timestamp: iso(new Date(2026, 10, 26, 8, 0)), source: 'cube' }, // Nov 26
  ];
  const [row] = weekRows(sessions, routines, 0, today);
  assert.equal(row.days.length, 7);
  assert.equal(row.days[6].date, '2026-12-03');
  assert.equal(row.days[0].date, '2026-11-27');
  const t = row.days[6];
  assert.equal(t.seconds, 360);
  assert.equal(t.done, true);
  assert.deepEqual(t.sessions.map((s) => [s.start.getHours(), s.start.getMinutes(), s.seconds]), [[7, 30, 300], [18, 0, 60]]);
  assert.equal(row.days[5].done, false);
  assert.equal(row.days[5].seconds, 90);
  const [prev] = weekRows(sessions, routines, 1, today);
  assert.equal(prev.days[6].date, '2026-11-26');
  assert.equal(prev.days[6].seconds, 200);
  assert.equal(weeksOfHistory(sessions, today), 1);
  assert.equal(weeksOfHistory([], today), 0);
});

test('day strip: bars never overlap and stay inside; minutes axis rounds up', async () => {
  const { spreadBars, axisMaxMinutes } = await import('../src/lib/stats.ts');
  const xs = spreadBars([290, 292, 295], 8, 3, 300); // three late sessions bunched at the right edge
  assert.equal(xs.length, 3);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= 11, `gap ${xs[i] - xs[i - 1]}`);
  assert.ok(xs[2] <= 292 && xs[0] >= 0);
  assert.deepEqual(spreadBars([100], 8, 3, 300), [96]);
  assert.equal(axisMaxMinutes(4), 5);
  assert.equal(axisMaxMinutes(12), 15);
  assert.equal(axisMaxMinutes(0.5), 2);
});

test('stopwatch modes: commands, storage, and the firmware agree', async () => {
  const { PALETTE, MAX_COMMAND_BYTES } = await import('../src/lib/protocol.ts');
  const { toDoc, fromDoc } = await import('../src/lib/routines.ts');
  const sw = { ...routine('s', 'Study', '#ffffffff'), mode: 'stopwatch' as const, colorEveryMinutes: 10, stillLight: false };
  const breathe = modeCommandBody({ slot: 0, fields: modeFields(sw) });
  assert.equal(breathe.stopwatch, true);
  assert.equal(breathe.color_every, 600);
  assert.ok((breathe.breathe_time as number) > 0, 'breathes throughout');
  const still = modeCommandBody({ slot: 0, fields: modeFields({ ...sw, stillLight: true }) });
  assert.equal(still.breathe_time, 0, 'still light');
  const timer = modeCommandBody({ slot: 0, fields: modeFields(routine('t', 'Read', '#0000ffff')) });
  assert.equal(timer.stopwatch, false, 'a timer clears a slot that held a stopwatch');
  assert.equal(timer.color_every, undefined);
  const longest = { ...sw, name: '冥想'.repeat(40), goalMinutes: 999, colorEveryMinutes: 60 };
  assert.ok(fitsCube(modeCommandBody({ slot: 4, fields: modeFields(longest) })), 'longest stopwatch command fits');

  // Saved and read back (and routines saved before stopwatch mode are timers).
  const back = fromDoc('s', toDoc(sw));
  assert.deepEqual([back.mode, back.colorEveryMinutes, back.stillLight], ['stopwatch', 10, false]);
  const old = fromDoc('o', { name: 'Old', goal_time: 600, breathe_time: 60, pattern: 'box', color: '#ffaa00ff', continue_after: true, created_at: '' });
  assert.equal(old.mode, 'timer');

  // The cube's colour cycle is the app's palette, in the same order, and its buffer the same size.
  const app = readFileSync(new URL('../../cube_idf/main/cube_app.c', import.meta.url), 'utf8');
  const block = app.slice(app.indexOf('CYCLE_PALETTE[][4] = {'), app.indexOf('};', app.indexOf('CYCLE_PALETTE[][4] = {')));
  const cube = [...block.matchAll(/\{0x([0-9a-f]{2}), 0x([0-9a-f]{2}), 0x([0-9a-f]{2}), 0\}/g)].map((m) => `#${m[1]}${m[2]}${m[3]}ff`);
  assert.deepEqual(cube, PALETTE);
  const commands = readFileSync(new URL('../../cube_idf/main/drivers/cube_commands.h', import.meta.url), 'utf8');
  assert.match(commands, new RegExp(`#define MAX_COMMAND_BYTES\\s+${MAX_COMMAND_BYTES}\\b`));
  const parser = readFileSync(new URL('../../cube_idf/main/drivers/cube_commands.c', import.meta.url), 'utf8');
  for (const key of ['"stopwatch"', '"color_every"']) assert.ok(parser.includes(key), `firmware reads ${key}`);
});

test('a stopwatch keeps its own colour, which identifies its mode', () => {
  const sw = { ...routine('s', 'Study', '#0000ffff'), mode: 'stopwatch' as const };
  assert.equal(modeCommandBody({ slot: 0, fields: modeFields(sw) }).task_color, '#0000ffff');
  const blueTimer = routine('t', 'Read', '#0000ffff');
  assert.ok(takenColors(['s', null, null, null, null], [sw]).has('#0000ffff'), 'its colour is taken');
  assert.notEqual(placeOnCube(['s', null, null, null, null], [sw, blueTimer], 't')!.recolor, null, 'a blue timer gets another colour');
});

test('shared goals: a day counts once everyone in it has done 2 minutes', async () => {
  const { goalDay, goalNote, goalStreak, orderMembers, GOAL_MAX_PEOPLE } = await import('../src/lib/goals.ts');
  const { dayKey } = await import('../src/lib/stats.ts');
  assert.equal(GOAL_MAX_PEOPLE, 4);
  const today = new Date(2026, 11, 9, 20, 0);
  const key = (back: number) => dayKey(new Date(2026, 11, 9 - back));
  const joined = (back: number) => new Date(2026, 11, 9 - back, 9, 0).toISOString();
  const me = { uid: 'me', name: 'Parry', joinedAt: joined(10), days: { [key(0)]: 300, [key(1)]: 120, [key(2)]: 600 } };
  const sam = { uid: 'sam', name: 'Sam', joinedAt: joined(5), days: { [key(0)]: 60, [key(1)]: 125, [key(2)]: 200 } };
  const alex = { uid: 'alex', name: 'Alex', joinedAt: joined(1), days: { [key(1)]: 130 } };
  const all = [alex, sam, me];

  assert.deepEqual(orderMembers(all, 'me').map((m) => m.uid), ['me', 'sam', 'alex'], 'you first, then by join date');
  const d0 = goalDay(all, key(0), 'me');
  assert.deepEqual(d0.people.map((p) => [p.name, p.done]), [['You', true], ['Sam', false], ['Alex', false]]);
  assert.deepEqual([d0.doneCount, d0.allDone], [1, false]);
  assert.equal(goalDay(all, key(1), 'me').allDone, true, '2 minutes each, whatever the goal time');
  const d2 = goalDay(all, key(2), 'me');
  assert.equal(d2.people.length, 2, 'Alex had not joined yet');
  assert.equal(d2.allDone, true);
  assert.equal(goalDay(all, key(7), 'me').people.length, 1, 'before Sam joined: just you');

  // Today is not complete yet, so the streak ends yesterday; days with only you do not count.
  assert.equal(goalStreak(all, 'me', today), 2);
  assert.equal(goalNote(d0, 2), '1 of 3 today');
  assert.equal(goalNote(goalDay(all, key(1), 'me'), 2), '2 days together');
  assert.equal(goalNote(goalDay([me], key(0), 'me'), 0), 'Just you so far');
});

test('shared goals: your daily totals, invite links and names', async () => {
  const { inviteLink, memberDays, namesText, parseInvite, sameDays } = await import('../src/lib/goals.ts');
  const { dayKey } = await import('../src/lib/stats.ts');
  const today = new Date(2026, 11, 9, 20, 0);
  const at = (back: number, h: number) => new Date(2026, 11, 9 - back, h, 0).toISOString();
  const sessions = [
    { task: 'Breathe', elapsed_time: 90, timestamp: at(0, 8), routine_id: 'r1' },
    { task: 'Breathe', elapsed_time: 60, timestamp: at(0, 18), routine_id: 'r1' },
    { task: 'Read', elapsed_time: 900, timestamp: at(0, 9), routine_id: 'r2' },
  ];
  const old = dayKey(new Date(2026, 9, 1));
  const stale = dayKey(new Date(2026, 11, 7));
  const days = memberDays({ [old]: 300, [stale]: 50 }, sessions, { id: 'r1', name: 'Breathe' }, 30, today);
  assert.deepEqual(days, { [old]: 300, [dayKey(today)]: 150 }, 'adds today, keeps days older than the window, drops a day with no sessions');
  assert.ok(sameDays(days, { [dayKey(today)]: 150, [old]: 300 }));
  assert.ok(!sameDays(days, { [old]: 300 }));

  const id = 'AbCdEf0123456789XYZa';
  assert.equal(inviteLink(id), `https://the-cube-7885.web.app/join?g=${id}`);
  assert.equal(parseInvite(inviteLink(id)), id);
  assert.equal(parseInvite(`Do "Breathe" with me: ${inviteLink(id)} `), id, 'link inside a message');
  assert.equal(parseInvite(` ${id} `), id, 'bare code');
  assert.equal(parseInvite('hello there'), null);
  assert.equal(namesText(['You', 'Sam', 'Alex']), 'You, Sam and Alex');
  assert.equal(namesText(['You']), 'You');
});

test('routines remember their shared goal, and leaving clears it in Firestore', () => {
  const r = newRoutine('r1', '2026-12-01T00:00:00.000Z', 'Breathe');
  assert.equal(fromDoc('r1', toDoc({ ...r, goalId: 'g123' })).goalId, 'g123');
  assert.equal(toDoc(r).goal_id, null, 'a merged save must overwrite an old goal id');
  assert.equal(fromDoc('r1', toDoc(r)).goalId, undefined);
});

test('practice on the phone follows the cube: breathe, still light, then finish or count on', async () => {
  const { practiceState } = await import('../src/lib/practice.ts');
  const { PALETTE } = await import('../src/lib/protocol.ts');
  const timer = { ...newRoutine('t', 'x', 'Breathe'), goalMinutes: 10, breatheMinutes: 3, continueAfter: false };
  assert.deepEqual(
    [practiceState(timer, 0).light, practiceState(timer, 179).light, practiceState(timer, 181).light],
    ['breathe', 'breathe', 'still'],
  );
  const mid = practiceState(timer, 150);
  assert.deepEqual([mid.clock, mid.countingDown, mid.counts, mid.finished], [450, true, true, false]);
  assert.equal(practiceState(timer, 119).counts, false, 'counts from 2 minutes, like the cube');
  const over = practiceState(timer, 700);
  assert.deepEqual([over.finished, over.seconds, over.light], [true, 600, 'off'], 'stops at the goal and is saved at the goal time');
  const on = practiceState({ ...timer, continueAfter: true }, 700);
  assert.deepEqual([on.finished, on.seconds, on.light, on.countingDown, on.clock], [false, 700, 'dim', false, 700]);

  const sw = { ...newRoutine('s', 'x', 'Study'), mode: 'stopwatch' as const, color: PALETTE[1], colorEveryMinutes: 10, stillLight: false };
  assert.deepEqual([practiceState(sw, 30).light, practiceState(sw, 30).countingDown, practiceState(sw, 5000).finished], ['breathe', false, false]);
  assert.equal(practiceState(sw, 599).color, PALETTE[1]);
  assert.equal(practiceState(sw, 600).color, PALETTE[2], 'moves along the palette like the cube');
  assert.equal(practiceState({ ...sw, colorEveryMinutes: 0 }, 6000).color, PALETTE[1]);
  assert.equal(practiceState({ ...sw, stillLight: true }, 10).light, 'still');
});

test('phone sign-in numbers are cleaned to the international form Firebase wants', async () => {
  const { normalizePhone } = await import('../src/lib/phone.ts');
  assert.equal(normalizePhone('+1 (604) 555-0123'), '+16045550123');
  assert.equal(normalizePhone(' +44 20 7946 0958 '), '+442079460958');
  assert.equal(normalizePhone('+86 138.0013.8000'), '+8613800138000');
  assert.equal(normalizePhone('604 555 0123'), null, 'needs the country code');
  assert.equal(normalizePhone('+0 604 555 0123'), null);
  assert.equal(normalizePhone('+1 555'), null, 'too short');
  assert.equal(normalizePhone('+1 604 555 0123 ext 4'), null);
});

test('shared goals use the account name, never the email itself', async () => {
  const { accountGoalName, fullName, GOAL_NAME_MAX } = await import('../src/lib/goals.ts');
  assert.equal(accountGoalName('Parry Zhuo', 'p@example.com'), 'Parry Zhuo', 'Google name first');
  assert.equal(accountGoalName(null, 'parry.zhuo@example.com'), 'Parry Zhuo');
  assert.equal(accountGoalName('  ', 'sam_lee99@example.com'), 'Sam Lee');
  assert.equal(accountGoalName(null, 'JO@example.com'), 'Jo');
  assert.equal(accountGoalName(null, '12345@example.com'), null, 'nothing usable: ask');
  assert.equal(accountGoalName(null, null), null);
  assert.ok(accountGoalName('A really very long display name here, longer than forty letters', null)!.length <= GOAL_NAME_MAX);
  assert.equal(fullName('  Parry ', ' Zhuo '), 'Parry Zhuo', 'spaces trimmed');
  assert.equal(fullName('Mary-Jane', 'van  Dyke'), 'Mary-Jane van Dyke', 'kept as typed');
  assert.equal(fullName('Sam', ''), 'Sam');
});

test('routines saved with a retired breathing pattern get the closest one offered', () => {
  const pattern = (name: string) => fromDoc('r', { name: 'x', goal_time: 600, pattern: name }).pattern;
  assert.equal(pattern('sigh'), 'coherent');
  assert.equal(pattern('exhale'), '478');
  assert.equal(pattern('triangle'), 'box');
  assert.equal(pattern('energize'), 'energize');
  assert.equal(pattern('nonsense'), 'box');
  assert.deepEqual(PATTERN_ORDER, ['coherent', 'box', '478', 'energize']);
});
