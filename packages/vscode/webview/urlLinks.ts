// Web links in the terminal. A URL that does not fit a row is cut into rows, either by the
// terminal (soft wrap) or by the agent itself (Claude Code prints its sign-in URL as several rows
// with real line breaks). xterm's own web-links addon only follows soft wraps, so a cut URL
// opened a page that does not exist. This joins rows the way a reader would: a row filled to the
// right edge whose next row starts, at column 1, with more URL characters.

export interface UrlSpan {
  text: string;
  /** 1-based, inclusive columns and rows, as xterm's link ranges use. */
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

const START = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const BODY = /^[^\s<>"'`]+/;
const TRAIL = /[.,;:!?)\]}'"]+$/;
/** Rows a URL may run over; a longer one is not a link anyone clicks. */
const MAX_ROWS = 8;

/**
 * The URLs that cover row `y` (1-based). `rowText(n)` is the text of row `n` without trailing
 * blanks ('' when there is none); `rows` is how many rows exist.
 */
export function urlsAt(y: number, rowText: (n: number) => string, cols: number, rows: number): UrlSpan[] {
  const out: UrlSpan[] = [];
  const full = (t: string) => t.length >= cols - 1;
  for (let s = Math.max(1, y - (MAX_ROWS - 1)); s <= y; s++) {
    const first = rowText(s);
    for (const m of first.matchAll(START)) {
      let text = m[0];
      let endY = s;
      let endX = m.index + m[0].length;
      let lastLen = m[0].length;
      let atEdge = endX === first.length && full(first);
      while (atEdge && endY < rows && endY - s < MAX_ROWS - 1) {
        const next = rowText(endY + 1);
        const b = BODY.exec(next);
        if (!b) break;
        text += b[0];
        endY++;
        endX = b[0].length;
        lastLen = b[0].length;
        atEdge = b[0].length === next.length && full(next);
      }
      const trim = Math.min(TRAIL.exec(text)?.[0].length ?? 0, lastLen - 1);
      if (trim > 0) {
        text = text.slice(0, -trim);
        endX -= trim;
      }
      if (endY < y) continue;
      out.push({ text, startX: m.index + 1, startY: s, endX, endY });
    }
  }
  return out;
}
