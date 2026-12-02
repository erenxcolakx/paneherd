import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPEN_VSX_REVIEW_URL, PURCHASE_URL, purchaseUrl, REVIEW_URL, reviewUrl } from '../../src/product.ts';

test('the purchase link names where it was clicked, before the #pricing hash', () => {
  assert.equal(purchaseUrl('https://paneherd.com/#pricing', 'trial-end'), 'https://paneherd.com/?from=trial-end#pricing');
  assert.equal(purchaseUrl('https://paneherd.com/?a=1#pricing', 'pane-limit'), 'https://paneherd.com/?a=1&from=pane-limit#pricing');
  assert.equal(purchaseUrl('https://paneherd.com/', 'sidebar'), 'https://paneherd.com/?from=sidebar');
});

test('the shipped purchase link still lands on the pricing section', () => {
  if (!PURCHASE_URL) return;
  const url = new URL(purchaseUrl(PURCHASE_URL, 'task-queue'));
  assert.equal(url.hash, '#pricing');
  assert.equal(url.searchParams.get('from'), 'task-queue');
  // What the site's checkout accepts (site/src/checkout.js).
  assert.match(url.searchParams.get('from')!, /^[a-z-]{1,24}$/);
});

test('Rate goes to the registry the editor installs from', () => {
  assert.equal(reviewUrl('vscode'), REVIEW_URL);
  assert.equal(reviewUrl('vscode-insiders'), REVIEW_URL);
  for (const fork of ['cursor', 'windsurf', 'vscodium', 'antigravity']) assert.equal(reviewUrl(fork), OPEN_VSX_REVIEW_URL);
});
