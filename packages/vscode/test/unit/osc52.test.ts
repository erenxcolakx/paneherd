import { test } from 'node:test';
import assert from 'node:assert/strict';
import { osc52Text } from '../../webview/osc52.ts';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

test('OSC 52 gives the text to copy, as UTF-8', () => {
  assert.equal(osc52Text(`c;${b64('hello')}`), 'hello');
  assert.equal(osc52Text(`;${b64('no clipboard named')}`), 'no clipboard named');
  assert.equal(osc52Text(`pc;${b64('both')}`), 'both');
  assert.equal(osc52Text(`c;${b64('İğne şöyle ✓ 🙂\nikinci satır')}`), 'İğne şöyle ✓ 🙂\nikinci satır');
});

test('OSC 52 reads, other selections and broken data write nothing', () => {
  assert.equal(osc52Text('c;?'), null, 'a read request');
  assert.equal(osc52Text(`p;${b64('primary only')}`), null);
  assert.equal(osc52Text('c;'), null, 'an empty text leaves the clipboard alone');
  assert.equal(osc52Text('c;%%%'), null);
  assert.equal(osc52Text(b64('no separator')), null);
});
