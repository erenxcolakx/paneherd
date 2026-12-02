// Opened by "Show" when the editor is not in front: hands the editor's URI to
// the OS, which brings the editor to the front at the pane. Closes itself.

import { focusUri } from '../../core/src/companion.ts';
import { msg } from './shared.ts';

const CLOSE_AFTER_MS = 8000;

const q = new URLSearchParams(location.hash.slice(1));
const uri = focusUri(q.get('scheme') ?? '', q.get('pane') ?? '');
document.title = msg('openTitle');
document.getElementById('text')!.textContent = uri ? msg('opening') : msg('openFailed');
document.getElementById('hint')!.textContent = uri ? msg('openHint') : '';
const close = document.getElementById('close') as HTMLButtonElement;
close.textContent = msg('close');

async function closeTab(): Promise<void> {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
}
close.addEventListener('click', () => void closeTab());
if (uri) location.href = uri;
setTimeout(() => void closeTab(), CLOSE_AFTER_MS);
