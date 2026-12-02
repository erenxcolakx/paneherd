// What the popup and the service worker share: storage keys and their messages.

import type { CompanionDecision, CompanionWindow } from '../../core/src/companion.ts';

/** chrome.storage.local: the token pairing returned. One works for every window. */
export const TOKEN_KEY = 'token';
/** chrome.storage.session: what the popup shows, and the notifications' baseline across worker restarts. */
export const VIEW_KEY = 'view';

export interface View {
  paired: boolean;
  windows: CompanionWindow[];
}

export type PopupRequest =
  | { t: 'pair'; code: string }
  | { t: 'decide'; windowId: string; id: string; decision: CompanionDecision }
  | { t: 'show'; windowId: string; key: string }
  | { t: 'forget' }
  | { t: 'scan' };

/** Why pairing did not work: not a code; refused by VS Code; a newer protocol; no window listening. */
export type PairResult = { ok: true } | { ok: false; reason: 'format' | 'code' | 'version' | 'nowindow' };

export const msg = (name: string, ...subs: string[]): string => chrome.i18n.getMessage(name, subs) || name;
