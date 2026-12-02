// When to ask, once, for a Marketplace review.
//
// Counted on this computer only (the editor keeps it in its own storage, not
// synced) and never sent anywhere. It asks after real use, at a moment a turn
// has just finished, a couple of times at most, and stops for good on a
// click of "Rate" or "Don't ask again".

export interface ReviewState {
  /** Local dates (YYYY-MM-DD) a turn finished on, newest last, at most DAYS_KEPT. */
  days: string[];
  /** Turns that finished in panes. */
  turns: number;
  /** Times the prompt was shown. */
  asked: number;
  /** When it was last shown (ms), or null. */
  lastAsk: number | null;
  /** The user rated or said no: never again. */
  done: boolean;
}

export const NO_REVIEW_STATE: ReviewState = { days: [], turns: 0, asked: 0, lastAsk: null, done: false };

const MIN_DAYS = 4;
const MIN_TURNS = 20;
const MAX_ASKS = 2;
const REASK_MS = 21 * 24 * 3_600_000;
const DAYS_KEPT = 14;

export type ReviewAnswer = 'rate' | 'later' | 'never';

const day = (now: number): string => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const whole = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);

/** Stored state, read defensively: anything missing or odd starts over. */
export function parseReviewState(v: unknown): ReviewState {
  if (!v || typeof v !== 'object') return NO_REVIEW_STATE;
  const o = v as Record<string, unknown>;
  const days = Array.isArray(o.days) ? o.days.filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(-DAYS_KEPT) : [];
  const lastAsk = typeof o.lastAsk === 'number' && Number.isFinite(o.lastAsk) ? o.lastAsk : null;
  return { days, turns: whole(o.turns), asked: whole(o.asked), lastAsk, done: o.done === true };
}

/** A pane finished a turn. The same object once the user is done, so callers can skip writing it. */
export function noteTurn(s: ReviewState, now: number): ReviewState {
  if (s.done) return s;
  const today = day(now);
  const days = s.days[s.days.length - 1] === today ? s.days : [...s.days, today].slice(-DAYS_KEPT);
  return { ...s, days, turns: s.turns + 1 };
}

export function shouldAsk(s: ReviewState, now: number): boolean {
  if (s.done || s.asked >= MAX_ASKS) return false;
  if (s.days.length < MIN_DAYS || s.turns < MIN_TURNS) return false;
  return s.lastAsk === null || now - s.lastAsk >= REASK_MS;
}

/** The prompt is on screen: counts as asked whatever happens next, even if it is ignored. */
export function noteAsked(s: ReviewState, now: number): ReviewState {
  return { ...s, asked: s.asked + 1, lastAsk: now };
}

export function noteAnswer(s: ReviewState, answer: ReviewAnswer | undefined): ReviewState {
  return answer === 'rate' || answer === 'never' ? { ...s, done: true } : s;
}
