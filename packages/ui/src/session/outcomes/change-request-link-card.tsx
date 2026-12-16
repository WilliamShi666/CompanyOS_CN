'use client';

/**
 * The change request an agent's reply links to, as a card under the reply:
 * a state chip and its number, the title, when it opened and where it lands;
 * then a footer with what it changes and the decision itself. Open and clean: Merge,
 * with Dismiss in the menu beside it. Open with conflicts: Resolve conflict
 * (starts a session that fixes them, the Review page's same action), with
 * Dismiss in the menu. Merged or closed: the state, no actions. Each control
 * shows only to a person the API would let use it (`changeRequestControlsFrom`).
 *
 * The reply's link is enough to find it (`linkedChangeRequestIds`); the card
 * reads the request itself, so it shows the live state, not the reply's.
 */

import { CaretDownIcon, GitMergeIcon, GitPullRequestIcon } from '@phosphor-icons/react';
import { REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom, isSuggestionReviewStale } from '@kortix/sdk';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { useChangeRequestRecovery } from '../../files/project/hooks/use-change-request-recovery';
import {
  useChangeRequest,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
  useCloseChangeRequest,
  useMergeChangeRequest,
  useReopenChangeRequest,
} from '../../files/project/hooks/use-change-requests';
import { changeRequestOutcome, heldMessageKey, shortCommitSha } from '../../files/project/change-request-outcome';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { useProjectCans } from '../../internal/lib/use-project-can';
import { outcomeTint } from '../../internal/outcomes/outcome-vocabulary';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { errorToast, infoToast, successToast, undoToast } from '../../primitives/toast';
import { UiLink } from '../../providers/ui-provider';
import { FAILURE_TOAST_MS, useMergeFeedback, useUndoMerge } from '../../files/project/merge-feedback';
import { RiskBadge } from '../../files/project/components/risk-badge';
import { changeRequestRisk, riskReasonLines } from '../../files/project/risk-copy';
import { autoDismissedAfterDays } from '../../files/project/undo-copy';

/** The two halves of the split button: square inner corners (`--radius` − 6px, the button group's), a 1px seam. */
const JOIN_LEFT = 'rounded-r-sm';
const JOIN_RIGHT = 'ml-px rounded-l-sm';

export function ChangeRequestLinkCard({ projectId, crId }: { projectId: string; crId: string }) {
  const t = useTranslations('sessionUi.changeRequest');
  const tCommon = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const detail = useChangeRequest(crId);
  const cr = detail.data?.change_request ?? null;
  const open = cr?.status === 'open';
  const preview = useChangeRequestMergePreview(crId, open);
  // What it changes: files and lines, the facts a merge decision needs.
  const diff = useChangeRequestDiff(crId);
  const merge = useMergeChangeRequest();
  const close = useCloseChangeRequest();
  const reopen = useReopenChangeRequest();
  // The same leaves the dialog and the Review Center read: without them a
  // click would only earn a 403 that reads as a failed merge.
  const controls = changeRequestControlsFrom(useProjectCans(projectId, REVIEW_CONTROL_ACTIONS));
  const { startRecovery, startingCrId } = useChangeRequestRecovery();
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const mergeFeedback = useMergeFeedback();
  const undo = useUndoMerge();

  // Not found, or not readable by this person: the reply's link still works.
  if (!cr) return null;

  const conflicts =
    open && preview.data && !preview.data.is_up_to_date && !preview.data.can_merge ? preview.data.conflicts : [];
  const hasConflicts = conflicts.length > 0;
  const busy = merge.isPending || close.isPending || startingCrId === crId;
  const outcome = changeRequestOutcome(cr);
  const state =
    outcome.kind === 'reverted'
      ? t('reverted')
      : outcome.kind === 'merged'
        ? outcome.auto ? t('mergedAutomatically') : t('merged')
        : outcome.kind === 'closed'
          ? t('closed')
          : hasConflicts
            ? t('conflicts', { count: conflicts.length })
            : outcome.kind === 'checking'
              ? t('checking')
              : t('open');
  const review = reviewHref(projectId);
  const href = review ? `${review.split('?')[0]}?id=cr:${encodeURIComponent(cr.cr_id)}` : null;

  // A failure names its change and stays long enough to read.
  const entity = { label: `#${cr.number} ${cr.title}` };
  const target = { crId: cr.cr_id, number: cr.number, title: cr.title };
  const onMerge = () =>
    merge.mutate(cr.cr_id, {
      onSuccess: () => successToast(t('mergedToast', { number: cr.number }), { actions: [undo.undoAction(target)] }),
      // Not the suggestion this card showed: nothing merged, and the hook reads it again.
      onError: (error) =>
        isSuggestionReviewStale(error)
          ? errorToast(t('suggestionChanged'), { entity })
          : mergeFeedback.report(error, {
              target,
              handlers: { solve_with_agent: onResolve, try_again: onMerge, dismiss: onClose },
            }),
    });
  // Dismiss closes the request and keeps the work: Undo reopens it.
  const onClose = () =>
    close.mutate(cr.cr_id, {
      onSuccess: () =>
        undoToast(t('closedToast', { number: cr.number }), {
          undoLabel: tCommon.raw('texta8283ade3185'),
          onUndo: () =>
            reopen.mutate(cr.cr_id, {
              onSuccess: () => infoToast(tCommon.raw('text5d561a1e3f17')),
              onError: () => errorToast(t('reopenFailed'), { entity }),
            }),
        }),
      onError: () => errorToast(t('closeFailed'), { entity, duration: FAILURE_TOAST_MS }),
    });
  const onResolve = () =>
    void startRecovery(
      { crId: cr.cr_id, number: cr.number, title: cr.title, headRef: cr.head_ref, baseRef: cr.base_ref },
      { kind: 'merge_conflict', conflicts },
    );

  const settled = cr.status === 'merged' || cr.status === 'closed';
  // The stored risk rating, when the server has one for this head. A high-risk
  // change does not merge from the card: its button opens Review.
  const risk = open ? changeRequestRisk(cr) : null;
  const highRisk = risk?.level === 'high';
  const chip = outcomeTint(
    outcome.kind === 'closed' || outcome.kind === 'reverted'
      ? 'neutral'
      : hasConflicts
        ? 'warning'
        : outcome.kind === 'checking'
          ? 'neutral'
          : 'success',
  );
  const facts = [
    t('openedAgo', { time: relativeTime(cr.created_at, locale, undefined, { style: 'long' }) }),
    diff.data ? t('files', { count: diff.data.files_changed }) : null,
    t('into', { branch: cr.base_ref }),
  ].filter(Boolean);
  const footerNote =
    outcome.kind === 'reverted'
      ? t('revertedIn', { sha: shortCommitSha(outcome.commitSha) })
      : cr.status === 'merged'
      ? t('mergedInto', { branch: cr.base_ref })
      : outcome.kind === 'held'
        ? [t(heldMessageKey(outcome)), outcome.reason].filter(Boolean).join(' ')
      : cr.status === 'closed'
        ? (autoDismissedAfterDays(cr) != null
          ? t('autoDismissed', { days: autoDismissedAfterDays(cr) as number })
          : t('closedNote'))
        : hasConflicts
          ? t('conflicts', { count: conflicts.length })
          : preview.data?.can_merge
            ? t('readyToMerge')
            : null;

  return (
    <div
      data-testid="change-request-link-card"
      data-cr-id={cr.cr_id}
      aria-busy={busy || undefined}
      className="bg-card mt-2 border flex flex-col overflow-hidden rounded-xl"
    >
      {/* What it is: its state and number, then the title with where it lands under it (one group, tight). */}
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className={cn('inline-flex h-5 items-center gap-1 rounded-full px-1.5 text-xs font-medium', chip.bg, chip.fg)}>
            {cr.status === 'merged' ? <GitMergeIcon weight="fill" className="size-3" /> : <GitPullRequestIcon weight="fill" className="size-3" />}
            {state}
          </span>
          <span className="text-muted-foreground text-xs tabular-nums">{t('number', { number: cr.number })}</span>
        </div>
        {/* The reply's own `text-sm`: the card sits under it and reads as part of it, not as a second headline. */}
        <div className="flex min-w-0 flex-col gap-0.5">
          {href ? (
            <UiLink href={href} prefetch className="text-foreground text-sm leading-snug font-medium text-pretty hover:underline">
              {cr.title}
            </UiLink>
          ) : (
            <span className="text-foreground text-sm leading-snug font-medium text-pretty">{cr.title}</span>
          )}
          <p className="text-muted-foreground truncate text-xs">{facts.join(' · ')}</p>
          {risk ? (
            <RiskBadge
              className="mt-1"
              risk={risk.level}
              reason={riskReasonLines(risk, (key, values) => tRisk(key as never, values as never))[0]}
            />
          ) : null}
        </div>
      </div>
      {/* The decision: what it changes on the left, the action on the right. */}
      <div className="bg-muted flex items-center justify-between gap-3 border-t px-3 py-2">
        <p className="text-muted-foreground flex min-w-0 items-center gap-1.5 truncate text-xs tabular-nums">
          {diff.data ? (
            <>
              <span className="text-kortix-green">+{diff.data.additions}</span>
              <span className="text-kortix-red">−{diff.data.deletions}</span>
            </>
          ) : null}
          {diff.data && footerNote ? <span aria-hidden>·</span> : null}
          {footerNote ? <span className="truncate">{footerNote}</span> : null}
        </p>
        {settled || !(controls.canMerge || controls.canClose) ? null : (
          // Not `ButtonGroup`: an open menu adds a hidden element beside its trigger, and the group's `gap-px`
          // and first/last-child corners then shifted the arrow. A fixed 1px seam and set corners hold it still.
          <div role="group" className="flex shrink-0 items-stretch">
            {!controls.canMerge ? null : hasConflicts ? (
              <Button disabled={busy} onClick={onResolve} className={JOIN_LEFT}>
                {t('resolveConflict')}
              </Button>
            ) : highRisk && href ? (
              <Button asChild className={JOIN_LEFT}>
                <UiLink href={href}>{tOutcome('review')}</UiLink>
              </Button>
            ) : (
              <Button disabled={busy || !preview.data?.can_merge} onClick={onMerge} className={JOIN_LEFT}>
                {merge.isPending ? t('merging') : t('merge')}
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                {/* The action's own height: one control in two parts. */}
                <Button
                  disabled={busy}
                  aria-label={t('moreActions')}
                  className={cn(controls.canMerge && JOIN_RIGHT, 'px-2')}
                >
                  <CaretDownIcon weight="bold" className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {href ? (
                  <DropdownMenuItem asChild>
                    <UiLink href={href}>{t('openInReview')}</UiLink>
                  </DropdownMenuItem>
                ) : null}
                {controls.canClose ? (
                  <DropdownMenuItem onSelect={onClose}>{t('close')}</DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {undo.confirm}
    </div>
  );
}
