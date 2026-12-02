import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WS_CLOSE, WS_OPCODE, WsReader, closePayload, encodeFrame, isWsKey, wsAcceptKey } from '../src/webSocket.ts';

test('the accept key matches the RFC 6455 example; keys must be 16 bytes of base64', () => {
  assert.equal(wsAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  assert.equal(isWsKey('dGhlIHNhbXBsZSBub25jZQ=='), true);
  assert.equal(isWsKey('short=='), false);
  assert.equal(isWsKey(undefined), false);
});

test('masked client text of every length class reads back, also one byte at a time', () => {
  for (const size of [0, 5, 125, 126, 65535, 65536, 70000]) {
    const text = 'ç'.repeat(Math.floor(size / 2)) + 'x'.repeat(size % 2);
    const frame = encodeFrame(WS_OPCODE.text, text, true);
    assert.deepEqual(new WsReader(1 << 20, true).push(frame), [{ kind: 'text', text }], `size ${size}`);
  }
  const reader = new WsReader(1024, true);
  const frame = Buffer.concat([encodeFrame(WS_OPCODE.text, '{"t":"ping"}', true), encodeFrame(WS_OPCODE.ping, 'hi', true)]);
  const events = [...frame].flatMap((b) => reader.push(Buffer.from([b])));
  assert.deepEqual(events, [
    { kind: 'text', text: '{"t":"ping"}' },
    { kind: 'ping', payload: Buffer.from('hi') },
  ]);
});

test('fragments join into one message, with a ping between them', () => {
  const part = (opcode: number, text: string, fin: boolean) => {
    const f = encodeFrame(opcode, text, true);
    if (!fin) f[0]! &= 0x7f;
    return f;
  };
  const r = new WsReader(1024, true);
  const events = r.push(Buffer.concat([part(WS_OPCODE.text, 'ab', false), encodeFrame(WS_OPCODE.ping, '', true), part(WS_OPCODE.continuation, 'cd', false), part(WS_OPCODE.continuation, 'e', true)]));
  assert.deepEqual(events, [
    { kind: 'ping', payload: Buffer.alloc(0) },
    { kind: 'text', text: 'abcde' },
  ]);
  assert.equal(r.failed, null);
});

test('a server reads unmasked frames and refuses masked ones; a client the other way round', () => {
  assert.deepEqual(new WsReader(1024, false).push(encodeFrame(WS_OPCODE.text, 'hi')), [{ kind: 'text', text: 'hi' }]);
  const server = new WsReader(1024, true);
  assert.deepEqual(server.push(encodeFrame(WS_OPCODE.text, 'hi')), []);
  assert.equal(server.failed?.code, WS_CLOSE.protocol);
  const client = new WsReader(1024, false);
  client.push(encodeFrame(WS_OPCODE.text, 'hi', true));
  assert.equal(client.failed?.code, WS_CLOSE.protocol);
});

test('too big fails on the header, before the payload arrives; across fragments too', () => {
  const r = new WsReader(100, true);
  const header = encodeFrame(WS_OPCODE.text, 'x'.repeat(70000), true).subarray(0, 14);
  assert.deepEqual(r.push(header), []);
  assert.equal(r.failed?.code, WS_CLOSE.tooBig);
  // Nothing is read after a failure.
  assert.deepEqual(r.push(encodeFrame(WS_OPCODE.text, 'ok', true)), []);

  const f = new WsReader(100, true);
  const first = encodeFrame(WS_OPCODE.text, 'x'.repeat(60), true);
  first[0]! &= 0x7f;
  f.push(Buffer.concat([first, encodeFrame(WS_OPCODE.continuation, 'y'.repeat(60), true)]));
  assert.equal(f.failed?.code, WS_CLOSE.tooBig);
});

test('protocol errors: binary, bad UTF-8, control frames that are long or fragmented, stray continuation, reserved bits', () => {
  const fails = (frame: Buffer) => {
    const r = new WsReader(1024, true);
    r.push(frame);
    return r.failed?.code;
  };
  assert.equal(fails(encodeFrame(WS_OPCODE.binary, Buffer.from([1, 2]), true)), WS_CLOSE.unsupported);
  assert.equal(fails(encodeFrame(WS_OPCODE.text, Buffer.from([0xc3, 0x28]), true)), WS_CLOSE.invalidText);
  assert.equal(fails(encodeFrame(WS_OPCODE.ping, 'x'.repeat(126), true)), WS_CLOSE.protocol);
  const fragmentedPing = encodeFrame(WS_OPCODE.ping, 'x', true);
  fragmentedPing[0]! &= 0x7f;
  assert.equal(fails(fragmentedPing), WS_CLOSE.protocol);
  assert.equal(fails(encodeFrame(WS_OPCODE.continuation, 'x', true)), WS_CLOSE.protocol);
  const rsv = encodeFrame(WS_OPCODE.text, 'x', true);
  rsv[0]! |= 0x40;
  assert.equal(fails(rsv), WS_CLOSE.protocol);
  assert.equal(fails(encodeFrame(0x3, 'x', true)), WS_CLOSE.protocol);
});

test('close frames carry their code; an empty close has none', () => {
  assert.deepEqual(new WsReader(1024, true).push(encodeFrame(WS_OPCODE.close, closePayload(1001, 'bye'), true)), [{ kind: 'close', code: 1001 }]);
  assert.deepEqual(new WsReader(1024, true).push(encodeFrame(WS_OPCODE.close, Buffer.alloc(0), true)), [{ kind: 'close', code: null }]);
});
