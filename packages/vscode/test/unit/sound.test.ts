import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertsOn, playCommands, playSound, soundWanted, SoundGate, toggleAlerts } from '../../src/sound.ts';

test('the setting picks which states make a sound', () => {
  for (const s of ['permission', 'question', 'finished', 'working', 'ready', 'exited']) assert.equal(soundWanted('off', s), false, `off ${s}`);
  assert.deepEqual(['permission', 'question', 'finished', 'working', 'ready'].filter((s) => soundWanted('finished', s)), ['finished']);
  assert.deepEqual(['permission', 'question', 'finished', 'working', 'ready', 'exited'].filter((s) => soundWanted('needsYou', s)), ['permission', 'question', 'finished']);
});

test('each platform has something to try, and only the system\'s own sounds', () => {
  assert.deepEqual(playCommands('win32'), [{ command: 'rundll32', args: ['cmdext.dll,MessageBeepStub'] }]);
  assert.deepEqual(playCommands('darwin'), [{ command: 'afplay', args: ['/System/Library/Sounds/Glass.aiff'] }]);
  const linux = playCommands('linux');
  assert.ok(linux.length > 1);
  for (const c of linux) assert.ok(!c.args.some((a) => /^https?:/.test(a)), 'nothing is fetched');
});

test('the next player is tried when one is missing, and a failure is only false', async () => {
  const tried: string[] = [];
  const missing = (cmd: string, _a: string[], done: (e: Error | null) => void) => {
    tried.push(cmd);
    done(cmd === 'paplay' ? null : new Error('ENOENT'));
  };
  assert.equal(await playSound('linux', missing), true);
  assert.deepEqual(tried, ['canberra-gtk-play', 'paplay']);
  assert.equal(await playSound('linux', (_c, _a, done) => done(new Error('x'))), false);
});

test('a burst of panes makes one sound', () => {
  const gate = new SoundGate(3000);
  assert.equal(gate.allow(1000), true);
  assert.equal(gate.allow(2500), false);
  assert.equal(gate.allow(3999), false);
  assert.equal(gate.allow(4000), true);
});

test('the bell is on only when the notification and the sound both are', () => {
  assert.equal(alertsOn({ notifications: true, sound: 'needsYou' }), true);
  assert.equal(alertsOn({ notifications: true, sound: 'finished' }), true);
  assert.equal(alertsOn({ notifications: true, sound: 'off' }), false, 'the defaults: notifications without sound');
  assert.equal(alertsOn({ notifications: false, sound: 'needsYou' }), false);
});

test('the bell turns both on and off, and keeps the sound choice in between', () => {
  // From the defaults, on means a sound for every pane that needs you.
  assert.deepEqual(toggleAlerts({ notifications: true, sound: 'off' }, undefined), { next: { notifications: true, sound: 'needsYou' }, keep: undefined });
  // Off keeps the choice it switched off...
  const off = toggleAlerts({ notifications: true, sound: 'finished' }, undefined);
  assert.deepEqual(off, { next: { notifications: false, sound: 'off' }, keep: 'finished' });
  // ...and on brings it back.
  assert.deepEqual(toggleAlerts(off.next, off.keep), { next: { notifications: true, sound: 'finished' }, keep: 'finished' });
  // A sound already set is left as it is when only the notifications were off.
  assert.deepEqual(toggleAlerts({ notifications: false, sound: 'finished' }, 'needsYou').next, { notifications: true, sound: 'finished' });
  // 'off' is never remembered as the choice to bring back.
  assert.deepEqual(toggleAlerts({ notifications: false, sound: 'off' }, 'off').next, { notifications: true, sound: 'needsYou' });
});
