/**
 * Chrome 150 (VS Code 1.147) ignores a canvas font that starts with a space, and xterm's WebGL glyph
 * atlas sets one for all text that is not italic (` normal 14px "Lucida Console", …`). The canvas
 * then kept its default 10px sans-serif, so narrow proportional letters sat in cells measured for
 * the terminal font, with gaps between them. This trims every canvas font before it is set.
 */
export function trimCanvasFonts(protos: object[]): void {
  for (const proto of protos) {
    const font = Object.getOwnPropertyDescriptor(proto, 'font');
    if (!font?.set || !font.get) continue;
    const set = font.set;
    Object.defineProperty(proto, 'font', {
      ...font,
      set(this: unknown, v: unknown) {
        set.call(this, typeof v === 'string' ? v.trim() : v);
      },
    });
  }
}
