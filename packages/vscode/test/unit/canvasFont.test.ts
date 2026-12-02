import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trimCanvasFonts } from '../../webview/canvasFont.ts';

/** A stand-in for CanvasRenderingContext2D that, like Chrome 150, ignores a font with a leading space. */
class FakeContext {
  #font = '10px sans-serif';
  get font(): string {
    return this.#font;
  }
  set font(v: string) {
    if (/^\s/.test(v)) return;
    this.#font = v;
  }
}

test("xterm's ` normal 14px …` atlas font reaches the canvas once trimmed", () => {
  const before = new FakeContext();
  before.font = ' normal 14px "Lucida Console", monospace';
  assert.equal(before.font, '10px sans-serif', 'the fake rejects it like Chrome 150');

  trimCanvasFonts([FakeContext.prototype]);
  const ctx = new FakeContext();
  ctx.font = ' normal 14px "Lucida Console", monospace';
  assert.equal(ctx.font, 'normal 14px "Lucida Console", monospace');
  ctx.font = 'italic bold 14px monospace';
  assert.equal(ctx.font, 'italic bold 14px monospace', 'a font without spaces around it is unchanged');
});

test('a prototype without a font accessor is left alone', () => {
  const proto = { other: 1 };
  trimCanvasFonts([proto]);
  assert.equal(Object.getOwnPropertyDescriptor(proto, 'font'), undefined);
});
