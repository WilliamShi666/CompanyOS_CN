/**
 * review-meta — the Review page's copy and rules.
 *
 * Pure data: unit-tested under `bun test`, so no icons here. Kind icons are
 * resolved in `components/review/review-icons.ts`.
 */
import {
  isSuggestionReviewStale,
  type ReviewItemKind,
  type ReviewItemStatus,
  type ReviewSegment,
  type ReviewVerdict,
} from '@kortix/sdk';

import { mergeNeedsConfirm } from './review-v2';

export const REVIEW_SEGMENTS: { key: ReviewSegment; label: string }[] = [
  { key: 'needs_you', label: 'Needs you' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'done', label: 'Done' },
];

/** A `THEME.accent` key, or `muted` for the muted foreground. */
export type ReviewTone = 'blue' | 'orange' | 'purple' | 'yellow' | 'green' | 'red' | 'muted';

/** Web's colour per kind (`review-center/review-meta.ts`). */
const KIND_TONE: Record<ReviewItemKind, ReviewTone> = {
  change: 'blue',
  approval: 'orange',
  output: 'purple',
  decision: 'yellow',
  batch: 'green',
};

/**
 * The row icon's colour. An open item takes its kind colour, so the kinds read
 * apart in one list. A finished item takes the colour of its outcome.
 */
export function reviewItemTone(kind: ReviewItemKind, status: ReviewItemStatus): ReviewTone {
  switch (status) {
    case 'approved':
    case 'done':
      return 'green';
    case 'rejected':
      return 'red';
    case 'changes_requested':
      return 'orange';
    case 'dismissed':
    case 'expired':
      return 'muted';
    default:
      return KIND_TONE[kind];
  }
}

export type ReviewTranslateFn = (key: string, options?: any) => string;

function tr(t: ReviewTranslateFn | undefined, key: string, defaultValue: string, vars?: Record<string, unknown>): string {
  if (!t) {
    if (!vars) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''));
  }
  return vars ? t(key, { defaultValue, ...vars }) : t(key, defaultValue);
}

const KIND_LABEL: Record<ReviewItemKind, string> = {
  change: 'Change',
  approval: 'Approval',
  output: 'Output',
  decision: 'Decision',
  batch: 'Batch',
};

export function reviewKindLabel(kind: ReviewItemKind, t?: ReviewTranslateFn): string {
  return tr(t, `review.kind.${kind}`, KIND_LABEL[kind]);
}

const VERDICT_LABEL: Record<ReviewVerdict, string> = {
  approve: 'Approve',
  reject: 'Reject',
  changes: 'Request changes',
  answer: 'Answer',
  dismiss: 'Dismiss',
};

/**
 * A verdict names the action it performs: approving a change merges it. A
 * change's dismiss reads Dismiss, as on web: it is undoable (the toast's Undo
 * reopens it), so it is neither red nor confirmed.
 */
const VERDICT_LABEL_BY_KIND: Partial<Record<ReviewItemKind, Partial<Record<ReviewVerdict, string>>>> = {
  change: { approve: 'Merge', dismiss: 'Dismiss' },
  approval: { reject: 'Deny' },
  batch: { approve: 'Approve all' },
};

const VERDICT_KEY_BY_KIND: Partial<Record<ReviewItemKind, Partial<Record<ReviewVerdict, string>>>> = {
  change: { approve: 'review.verdict.merge', dismiss: 'review.verdict.dismiss' },
  approval: { reject: 'review.verdict.deny' },
  batch: { approve: 'review.verdict.approveAll' },
};

export function reviewVerdictLabel(kind: ReviewItemKind, verdict: ReviewVerdict, t?: ReviewTranslateFn): string {
  const key = VERDICT_KEY_BY_KIND[kind]?.[verdict] ?? `review.verdict.${verdict}`;
  const fallback = VERDICT_LABEL_BY_KIND[kind]?.[verdict] ?? VERDICT_LABEL[verdict];
  return tr(t, key, fallback);
}

const VERDICT_TOAST: Record<ReviewVerdict, string> = {
  approve: 'Approved',
  reject: 'Denied',
  changes: 'Changes requested',
  answer: 'Answered',
  dismiss: 'Dismissed',
};

const VERDICT_TOAST_KEY: Record<ReviewVerdict, string> = {
  approve: 'review.toast.approved',
  reject: 'review.toast.denied',
  changes: 'review.toast.changesRequested',
  answer: 'review.toast.answered',
  dismiss: 'review.toast.dismissed',
};

/**
 * The success toast once a verdict lands. A change names its number: a merge
 * is the one verdict the server takes seconds on, so the toast is the proof.
 */
export function reviewVerdictToast(
  kind: ReviewItemKind,
  verdict: ReviewVerdict,
  number?: number,
  t?: ReviewTranslateFn,
): string {
  if (kind === 'change') {
    if (verdict === 'approve') {
      return number != null
        ? tr(t, 'review.toast.crMerged', 'Change request #{{number}} merged', { number })
        : tr(t, 'review.toast.crMergedUnnamed', 'Change request merged');
    }
    if (verdict === 'dismiss' || verdict === 'reject') {
      return number != null
        ? tr(t, 'review.toast.crDismissed', 'Change request #{{number}} dismissed', { number })
        : tr(t, 'review.toast.crDismissedUnnamed', 'Change request dismissed');
    }
    if (verdict === 'changes') {
      return number != null
        ? tr(t, 'review.toast.crChangesRequested', 'Changes requested on #{{number}}', { number })
        : tr(t, 'review.toast.changesRequested', 'Changes requested');
    }
  }
  return tr(t, VERDICT_TOAST_KEY[verdict], VERDICT_TOAST[verdict]);
}

/**
 * The toast for a verdict the server refused. A suggestion that changed after
 * the person read it (409 `suggestion_changed`; 400
 * `expected_revision_required`) merged nothing and is read again: say so in
 * one sentence. Any other refusal shows the server's sentence.
 */
export function reviewVerdictError(error: unknown, t?: ReviewTranslateFn): string {
  if (isSuggestionReviewStale(error)) {
    return tr(t, 'review.toast.suggestionStale', 'This suggestion changed: review it again before you accept it.');
  }
  return (error as Error | undefined)?.message ?? tr(t, 'review.page.actionFailed', 'The review action failed');
}

/** Requesting changes sends text back to the agent, so it needs that text. */
export function verdictNeedsFeedback(verdict: ReviewVerdict): boolean {
  return verdict === 'changes';
}

/**
 * A verdict that confirms first: merging a change rated high or not rated
 * yet (web parity: a low or medium risk merge goes at once and its toast
 * offers Undo merge), and
 * running or denying a connector call. Dismissing a change does not: its
 * toast carries Undo.
 */
export function verdictNeedsConfirm(
  kind: ReviewItemKind,
  verdict: ReviewVerdict,
  risk?: string,
  unrated = false,
): boolean {
  if (kind === 'change') return verdict === 'approve' && mergeNeedsConfirm(risk, unrated);
  if (kind === 'approval') return verdict === 'approve' || verdict === 'reject';
  return false;
}

/** Compact age: `5m`, `3h`, `2d`. Floors at one minute. */
export function formatReviewAge(iso: string, now = Date.now(), t?: ReviewTranslateFn): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  return compactMinutes(Math.floor((now - then) / 60_000), t);
}

function compactMinutes(value: number, t?: ReviewTranslateFn): string {
  const minutes = Math.max(1, value);
  if (minutes < 60) return tr(t, 'common.units.minutes', '{{count}}m', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr(t, 'common.units.hours', '{{count}}h', { count: hours });
  return tr(t, 'common.units.days', '{{count}}d', { count: Math.floor(hours / 24) });
}

/** Time left on a pending approval (`3h`), and whether it is under one hour.
 *  Null when it has no expiry or the time already passed. */
export function formatApprovalExpiresIn(
  iso: string | undefined,
  now = Date.now(),
  t?: ReviewTranslateFn,
): { time: string; soon: boolean } | null {
  const left = iso ? Date.parse(iso) - now : Number.NaN;
  if (!(left > 0)) return null;
  return { time: compactMinutes(Math.floor(left / 60_000), t), soon: left < 3_600_000 };
}
