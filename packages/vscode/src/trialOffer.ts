// When to offer the free Pro trial, once, at the moment it would help.
//
// A free user whose panes keep stopping for permission is the one Pro's
// permission inbox is for. The offer is shown a single time: when two panes
// wait for permission at once, or the third prompt has come up. Counted on
// this computer only (the editor keeps it in its own storage, not synced) and
// never sent anywhere.

export interface TrialOfferState {
  /** Permission prompts seen while the user was on the free plan. */
  prompts: number;
  /** The offer was shown: never again. */
  offered: boolean;
}

export const NO_TRIAL_OFFER: TrialOfferState = { prompts: 0, offered: false };

const PROMPTS_BEFORE_OFFER = 3;
const WAITING_BEFORE_OFFER = 2;

const whole = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);

/** Stored state, read defensively: anything missing or odd starts over. */
export function parseTrialOffer(v: unknown): TrialOfferState {
  if (!v || typeof v !== 'object') return NO_TRIAL_OFFER;
  const o = v as Record<string, unknown>;
  return { prompts: whole(o.prompts), offered: o.offered === true };
}

/**
 * A pane stopped for permission on a plan without the inbox. `waiting` is how many panes are
 * waiting for permission now, this one included. Returns the new state and whether to offer.
 * The same object once the offer was made, so callers can skip writing it.
 */
export function notePermissionPrompt(s: TrialOfferState, waiting: number): { state: TrialOfferState; offer: boolean } {
  if (s.offered) return { state: s, offer: false };
  const prompts = s.prompts + 1;
  const offer = waiting >= WAITING_BEFORE_OFFER || prompts >= PROMPTS_BEFORE_OFFER;
  return { state: { prompts, offered: offer }, offer };
}
