import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PhoneNotifier, type PhoneNotification } from '../../src/phoneNotify.ts';

const note = (tag: string, title = 'api · Needs permission'): PhoneNotification => ({ title, body: 'app', tag, windowId: 'w1' });

test('a pane is told to the phone only if it still needs the user after the delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PhoneNotification[] = [];
  const n = new PhoneNotifier((x) => sent.push(x), 20_000);
  let waiting = true;
  n.schedule('p1', () => (waiting ? note('p1') : null));
  t.mock.timers.tick(19_999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [note('p1')]);
  // Answered at the computer within the delay: the phone stays quiet.
  n.schedule('p1', () => (waiting ? note('p1') : null));
  waiting = false;
  t.mock.timers.tick(20_000);
  assert.equal(sent.length, 1);
});

test('a pane already waiting keeps its time and takes the newer message', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PhoneNotification[] = [];
  const n = new PhoneNotifier((x) => sent.push(x), 20_000);
  n.schedule('p1', () => note('p1', 'old'));
  t.mock.timers.tick(15_000);
  n.schedule('p1', () => note('p1', 'new'));
  t.mock.timers.tick(5_000);
  assert.deepEqual(sent, [note('p1', 'new')]);
});

test('cancel and dispose stop what is waiting', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PhoneNotification[] = [];
  const n = new PhoneNotifier((x) => sent.push(x), 1000);
  n.schedule('p1', () => note('p1'));
  n.schedule('p2', () => note('p2'));
  n.cancel('p1');
  t.mock.timers.tick(1000);
  assert.deepEqual(sent, [note('p2')]);
  n.schedule('p3', () => note('p3'));
  n.dispose();
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 1);
});

test('a pane the user is looking at waits longer: they may have walked away from the window', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PhoneNotification[] = [];
  const n = new PhoneNotifier((x) => sent.push(x), 20_000, 120_000);
  n.schedule('p1', () => note('p1'), true);
  t.mock.timers.tick(119_999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [note('p1')]);
  // Typing in the pane (it no longer needs the user) within that time keeps the phone quiet.
  let waiting = true;
  n.schedule('p2', () => (waiting ? note('p2') : null), true);
  t.mock.timers.tick(60_000);
  waiting = false;
  t.mock.timers.tick(60_000);
  assert.equal(sent.length, 1);
});
