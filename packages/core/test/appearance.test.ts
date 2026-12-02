import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PANE_COLORS, nextAutoColor, parseAppearance, parseCssColor, parsePaneStyle, sameStyle, type PaneColorId } from '../src/appearance.ts';

test('a pane style keeps only what it recognises and treats the rest as not chosen', () => {
  assert.deepEqual(parsePaneStyle({ name: '  API server  ', color: 'blue', icon: 'rocket' }), { name: 'API server', color: 'blue', icon: 'rocket' });
  assert.deepEqual(parsePaneStyle({ name: '   ', color: 'chartreuse', icon: 'not-an-icon' }), { name: null, color: null, icon: null });
  assert.deepEqual(parsePaneStyle(undefined), { name: null, color: null, icon: null });
  assert.deepEqual(parsePaneStyle('blue'), { name: null, color: null, icon: null });
  assert.equal(parsePaneStyle({ name: 'x'.repeat(200) }).name?.length, 60);
  assert.ok(sameStyle(parsePaneStyle({ color: 'red' }), parsePaneStyle({ color: 'red', icon: 'nope' })));
});

test('auto colors spread over the palette, then reuse the least used one', () => {
  const ids = PANE_COLORS.map((c) => c.id);
  assert.equal(nextAutoColor([]), ids[0]);
  assert.equal(nextAutoColor([ids[0]!]), ids[1]);
  // A color the user picked by hand counts as taken, and a closed pane's color is free again.
  assert.equal(nextAutoColor([ids[1]!, null]), ids[0]);
  const all: PaneColorId[] = [...ids, ids[3]!];
  assert.equal(nextAutoColor(all), ids[0]);
  assert.equal(new Set(ids).size, ids.length);
});

test('only plain colors reach the sidebar styles', () => {
  for (const ok of ['#0af', '#00aaff', '#00aaff80', 'rgb(1, 2, 3)', 'rgba(1 2 3 / 0.5)', 'hsl(120, 50%, 40%)', 'tomato', 'var(--vscode-charts-blue)']) {
    assert.equal(parseCssColor(ok), ok, ok);
  }
  for (const bad of ['', 'red; background:url(x)', 'url(http://x)', 'var(--other)', '#12', 'rgb(1,2)', 'calc(1px)', 5, null, 'x'.repeat(80)]) {
    assert.equal(parseCssColor(bad), null, String(bad));
  }
});

test("appearance defaults, clamping and the color-blind palette with the user's own colors on top", () => {
  const d = parseAppearance({});
  assert.deepEqual(d, {
    density: 'comfortable',
    fontScale: 1,
    paneDetails: ['project', 'status', 'usage'],
    sessionPrompt: true,
    colors: { ready: null, working: null, attention: null, error: null },
  });
  assert.equal(parseAppearance({ fontScale: 9 }).fontScale, 1.6);
  assert.equal(parseAppearance({ fontScale: 0.1 }).fontScale, 0.8);
  assert.equal(parseAppearance({ fontScale: 'big' }).fontScale, 1);
  assert.equal(parseAppearance({ fontScale: 1.12 }).fontScale, 1.1);
  assert.equal(parseAppearance({ density: 'tiny' }).density, 'comfortable');
  assert.equal(parseAppearance({ density: 'compact' }).density, 'compact');
  assert.deepEqual(parseAppearance({ paneDetails: ['status', 'bogus', 'project'] }).paneDetails, ['project', 'status']);
  assert.deepEqual(parseAppearance({ paneDetails: [] }).paneDetails, []);
  assert.equal(parseAppearance({ sessionPrompt: false }).sessionPrompt, false);

  const cb = parseAppearance({ statusPalette: 'colorblind', statusColors: { error: '#ff0000', working: 'url(x)' } });
  assert.equal(cb.colors.error, '#ff0000');
  assert.equal(cb.colors.working, '#56b4e9', 'an unusable color falls back to the palette, not to nothing');
  assert.equal(cb.colors.ready, '#009e73');
});
