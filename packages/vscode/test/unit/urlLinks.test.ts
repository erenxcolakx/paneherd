import assert from 'node:assert/strict';
import { test } from 'node:test';
import { urlsAt } from '../../webview/urlLinks.ts';

const rowsOf = (lines: string[]) => (n: number) => (lines[n - 1] ?? '').replace(/\s+$/, '');

test('a URL on one row is one link, without the full stop after it', () => {
  const lines = ['Open https://example.com/a?b=1. Then wait'];
  const [u, ...rest] = urlsAt(1, rowsOf(lines), 80, 1);
  assert.equal(rest.length, 0);
  assert.equal(u!.text, 'https://example.com/a?b=1');
  assert.deepEqual([u!.startX, u!.startY, u!.endX, u!.endY], [6, 1, 30, 1]);
});

test('a URL cut into rows by the agent is joined, and found from every row it covers', () => {
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&scope=user';
  const lines = ['Visit ' + url.slice(0, 14), url.slice(14, 34), url.slice(34, 54), url.slice(54)];
  const cols = 20;
  assert.equal(lines[0]!.length, 20);
  for (let y = 1; y <= 4; y++) {
    const spans = urlsAt(y, rowsOf(lines), cols, 4);
    assert.equal(spans.length, 1, `row ${y}`);
    assert.equal(spans[0]!.text, url, `row ${y}`);
    assert.equal(spans[0]!.startY, 1);
    assert.equal(spans[0]!.endY, 4);
  }
  assert.equal(urlsAt(4, rowsOf(lines), cols, 4)[0]!.endX, url.slice(54).length);
});

test('a row that is not full does not take the next row', () => {
  const lines = ['see https://example.com/x', 'nextword'];
  const spans = urlsAt(1, rowsOf(lines), 80, 2);
  assert.equal(spans[0]!.text, 'https://example.com/x');
  assert.equal(urlsAt(2, rowsOf(lines), 80, 2).length, 0);
});

test('a full row followed by an indented row is not joined', () => {
  const lines = ['https://example.com/abcdefg', '  indented text'];
  const spans = urlsAt(1, rowsOf(lines), 28, 2);
  assert.equal(spans[0]!.text, 'https://example.com/abcdefg');
  assert.equal(spans[0]!.endY, 1);
});

test('a URL only counts on the rows it covers', () => {
  const lines = ['no link here', 'https://example.com/ok', 'plain'];
  assert.equal(urlsAt(1, rowsOf(lines), 80, 3).length, 0);
  assert.equal(urlsAt(2, rowsOf(lines), 80, 3).length, 1);
  assert.equal(urlsAt(3, rowsOf(lines), 80, 3).length, 0);
});

test('two URLs on one row are two links; other schemes are left alone', () => {
  const lines = ['https://a.example/x and (https://b.example/y) ftp://c.example/z'];
  const texts = urlsAt(1, rowsOf(lines), 120, 1).map((u) => u.text);
  assert.deepEqual(texts, ['https://a.example/x', 'https://b.example/y']);
});
