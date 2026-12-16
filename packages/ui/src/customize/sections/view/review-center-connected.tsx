'use client';

import { useReviewSessionSummary } from '../../../internal/hooks/use-review-session-summary';
import { GrantRequestsSection } from '../../../access/grant-requests/grant-requests-section';
import { useTranslations } from '../../../i18n';
/**
 * Review Center wired to live data: fetches the project's review items, maps the
 * API rows into the inbox view model, and routes the inbox's actions to the right
 * backend flow. Native items go through the `/act` and `/bulk` mutations; adapted
 * items act through THEIR OWN source flow — a Change Request ships via merge,
 * is dismissed via close, and "request changes" persists the feedback + delivers
 * it to the change's agent (the review `/act` endpoint 409s on adapted ids by
 * design). Connector approvals (`call:`) open the shared full-parameter review
 * component. That component resolves one exact call through `resolveApproval`.
 * The presentational inbox (review-center.tsx) is shared with the mock
 * prototype.
 */

import { errorToast, infoToast, successToast, undoToast } from '../../../primitives/toast';
import { useProjectContext } from '../../../files/project/context';
import { useChangeRequestRecovery } from '../../../files/project/hooks/use-change-request-recovery';
import {
  changeRequestKeys,
  invalidateAfterChangeRequestWrite,
  useMergeChangeRequest,
  usePrefetchChangeRequest,
  useReopenChangeRequest,
  useRequestChangesOnChangeRequest,
  useUpdateChangeRequestBranch,
} from '../../../files/project/hooks/use-change-requests';
import { fetchChangeRequest, performMerge } from '../../../files/project/api/change-requests';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { useSettingsPanelStore } from '../../../internal/stores/settings-panel-store';
import {
  type ChangeRequestDismissInput,
  type ReviewSegment,
  type ReviewVerdict,
  closeChangeRequest,
  listProjectSessions,
  listReviewItems,
  PROJECT_SESSION_NAME_LOOKUP_LIMIT,
  REVIEW_CONTROL_ACTIONS,
  replyToChangeRequest,
  isSuggestionReviewStale,
  reviewVerdictAllowed,
  setChangeRequestRisk,
} from '@kortix/sdk';
import { clearStartStash, contract, qk, reviewItemsOf, useFeatureFlag, useSessionAsks } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useUiRouter, useUiSearchParams } from '../../../providers/ui-provider';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  invalidateReviewInbox,
  useActReviewItem,
  useBulkActReviewItems,
  useResolveReviewApproval,
  useReviewItemById,
  useReviewItems,
  withFreshApprovalDetail,
} from '../../../workspace/review/hooks/use-review-items';
import { mapApiReviewItem } from '../../../workspace/review/map';
import {
  connectorCallId,
  crChangeRequestId,
  isApprovalExpiredError,
  itemDeepLink,
} from '../../../workspace/review/review-actions';
import { DECK_KINDS, deckOrder } from '../../../session/prompts/ask-deck-model';
import { ReviewCenter } from '../../../workspace/review/review-center';
import { readMergeError, isStillMerging } from '../../../files/project/merge-failure';
import {
  useMergeFeedback,
  useUndoMerge,
  waitForChangeRequest,
} from '../../../files/project/merge-feedback';

const AskDeck = lazy(() =>
  import('../../../session/prompts/ask-deck').then((mod) => ({ default: mod.AskDeck })),
);
import { REVIEW_VERDICT_ANNOUNCED } from '../../../workspace/review/review-reducer';
import type { ReviewedAccept } from '../../../workspace/review/types';
import { isEasyApply } from '../../../files/project/risk-copy';

/** Pages Merge all reads at most (200 items each): a bound on a runaway walk. */
const MERGE_ALL_MAX_PAGES = 20;
const CONFLICT_TOAST_MS = 10_000;

/**
 * How many session deep links the inbox warms up front. A page holds up to 50
 * items, and each prefetch is a real dynamic RSC render. Eight covers the rows
 * a user can see and click without scrolling.
 */
const PREFETCH_LIMIT = 8;

/** A handler that ignores the inbox's verdict callbacks: a toast's retry reports for itself. */
const noop = () => undefined;

export function ReviewCenterConnected({ projectName }: { projectName: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tUndo = useTranslations('hardcodedUi.reviewUndo');
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  // Which verdicts this viewer gets (KRTX-1720): the leaves each verdict's
  // route asserts, mapped once in `@kortix/sdk` for web and mobile. A read-only
  // role still sees the inbox, with no verdict control. The inbox stays live
  // for every viewer: an unresolved probe offers no verdict.
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const deckFlag = useFeatureFlag(projectId, 'review_swipe');
  const deckEnabled = deckFlag.enabled;
  // The deck claims the inbox's empty pane only while an agent asks something
  // (or the asks still load). With none, its own "Nothing waits on you" would
  // sit beside rows that do wait, so the pane shows "Select an item" instead.
  // Same query as the deck's own: a cache hit, not a second request.
  const asks = useSessionAsks(projectId, { enabled: Boolean(projectId) });
  const [selectedAskId, setSelectedAskId] = useState<string | null>(null);
  const [currentAskId, setCurrentAskId] = useState<string | null>(null);
  const [hiddenAskIds, setHiddenAskIds] = useState<ReadonlySet<string>>(() => new Set());
  const deckAsks = deckOrder((asks.data?.asks ?? []).filter((ask) => DECK_KINDS.has(ask.kind)), [], hiddenAskIds);
  const deckShows =
    asks.isLoading || asks.isError || (asks.data?.asks ?? []).some((ask) => DECK_KINDS.has(ask.kind));
  const qc = useQueryClient();
  const router = useUiRouter();
  const closeCustomize = useSettingsPanelStore((s) => s.close);
  // The segment is a server filter: each one is its own paged read (KRTX-2316).
  const [segment, setSegment] = useState<ReviewSegment>('needs_you');
  const {
    data,
    isLoading,
    isFetching,
    isFetched,
    isError,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useReviewItems(segment);
  const rows = useMemo(() => reviewItemsOf(data), [data]);
  // Every page's low-risk total, from the first page's answer (Needs you only).
  const lowRiskReadyTotal = segment === 'needs_you' ? data?.pages[0]?.low_risk_ready_total : undefined;
  // A link names one item (`?id=cr:…` from a session's change list). It may be
  // in another segment or past the loaded pages: read it by id.
  const idParam = useUiSearchParams()?.get('id') ?? null;
  const linkedMissing = Boolean(
    idParam && isFetched && !rows.some((row) => row.review_item_id === idParam),
  );
  // An opened connector approval is read by id too, even when it is on the
  // page: that read loads its content once (a legacy row's draft or pull
  // request). The list item shows until it answers, then its detail swaps in.
  const openedCall = Boolean(idParam?.startsWith('call:'));
  const linked = useReviewItemById(projectId, idParam, linkedMissing || openedCall);
  const linkedRow = linkedMissing ? linked.data : undefined;
  const act = useActReviewItem();
  const bulk = useBulkActReviewItems();
  const resolve = useResolveReviewApproval();
  const merge = useMergeChangeRequest();
  const updateBranchMutation = useUpdateChangeRequestBranch();
  const reopen = useReopenChangeRequest();
  const requestChanges = useRequestChangesOnChangeRequest();
  const { startRecovery, startingCrId } = useChangeRequestRecovery();
  const [updatingBranchCrId, setUpdatingBranchCrId] = useState<string | null>(null);
  const mergeFeedback = useMergeFeedback();
  const undo = useUndoMerge({ onChanged: () => invalidateReviewInbox(qc, projectId) });

  // Session names for the per-session filter + group headers (sessionId → label).
  // Also names the originating session in each approval's description.
  const { data: sessions } = useQuery({
    queryKey: qk.project.sessions(projectId),
    queryFn: () => listProjectSessions(projectId, { limit: PROJECT_SESSION_NAME_LOOKUP_LIMIT }),
    enabled: !!projectId,
    ...contract('inventory'),
  });
  const sessionLabels = useMemo(() => {
    const m: Record<string, string> = {};
    for (const s of sessions ?? []) {
      if (s.name) m[s.session_id] = s.name;
    }
    return m;
  }, [sessions]);

  const items = useMemo(
    () =>
      withFreshApprovalDetail(linkedRow ? [...rows, linkedRow] : rows, linked.data).map((row) =>
        mapApiReviewItem(row, projectName, sessionLabels),
      ),
    [rows, linkedRow, linked.data, projectName, sessionLabels],
  );

  // The inbox's "Open session" and "See it in the session" controls are buttons
  // inside the presentational inbox, which is shared with the mock prototype and
  // takes an opaque `onOpenSession`. They therefore cannot be anchors from here.
  // Warm the sessions they can reach so the click is served from the segment
  // cache instead of running the RSC fetch cold.
  //
  // Capped, and keyed by the hrefs rather than by `items`. Two reasons, both
  // measured against how this screen actually behaves:
  //  - `/workspaces/[id]/sessions/[sessionId]` has a `loading.tsx`, so each
  //    prefetch is a real dynamic RSC render on the server, not a no-op.
  //  - `useReviewItems` polls on an 8s `refetchInterval`, so `items` takes a new
  //    identity on every material change. Depending on it re-fired the whole
  //    batch every poll; an inbox with dozens of reviewed sessions turned that
  //    into a standing background load.
  // The join key changes only when the actual destination set changes, and the
  // cap keeps the burst bounded to what a user can plausibly click next.
  const warmHrefs = useMemo(() => {
    const seen = new Set<string>();
    for (const item of items) {
      const href = itemDeepLink(projectId, item.sessionId);
      if (href) seen.add(href);
      if (seen.size >= PREFETCH_LIMIT) break;
    }
    return [...seen];
  }, [items, projectId]);
  const warmKey = warmHrefs.join('|');
  useEffect(() => {
    for (const href of warmKey ? warmKey.split('|') : []) router.prefetch(href);
  }, [warmKey, router]);

  const refreshInbox = () => invalidateReviewInbox(qc, projectId);
  // Hover or focus on a row: the pane's change, diff and merge check load before the click.
  const prefetchChange = usePrefetchChangeRequest();

  function updateChangeBranch(
    item: Extract<(typeof items)[number], { kind: 'change' }>,
  ) {
    const crId = item.detail.crId;
    if (!crId || updatingBranchCrId) return;
    setUpdatingBranchCrId(crId);
    updateBranchMutation
      .mutateAsync(crId)
      .then(
        (res) => {
          successToast(
            res.update.up_to_date
              ? 'Branch is already up to date with base'
              : 'Branch updated with latest base changes',
          );
          refreshInbox();
        },
        (e: Error) => {
          const code = (e as { code?: string }).code;
          if (code === 'MERGE_CONFLICT') {
            const conflicts = (e as { data?: { conflicts?: string[] } }).data?.conflicts ?? [];
            refreshInbox();
            errorToast(tI18nComplete.raw('text3923e8556e27'), {
              description: tI18nComplete.raw('text3d33bdd92001'),
              duration: CONFLICT_TOAST_MS,
              actions: [
                {
                  label: tI18nComplete.raw('texte8a1fa10c8d2'),
                  onClick: () => recoverChange(item, conflicts),
                },
              ],
            });
            return;
          }
          errorToast(e.message);
        },
      )
      .finally(() => setUpdatingBranchCrId((curr) => (curr === crId ? null : curr)));
  }

  function recoverChange(
    item: Extract<(typeof items)[number], { kind: 'change' }>,
    conflicts: string[],
  ) {
    const detail = item.detail;
    if (!detail.crId || detail.number == null) return;
    void startRecovery(
      {
        crId: detail.crId,
        number: detail.number,
        title: item.title,
        headRef: detail.advanced.headRef,
        baseRef: detail.advanced.baseRef,
        // The change's own session fixes it when it still runs; else a new one does.
        ...(item.sessionId ? { originSessionId: item.sessionId } : {}),
      },
      {
        kind: 'merge_conflict',
        conflicts,
      },
      closeCustomize,
      // The Review page stays put: the prompt goes to the session, a toast links to it.
      true,
    );
  }

  // Each branch resolves when the server accepted the verdict and rejects when
  // it refused, so the inbox can roll its optimistic status back. A branch
  // that shows its own success toast resolves `REVIEW_VERDICT_ANNOUNCED`.
  function handleAct(
    id: string,
    verdict: ReviewVerdict,
    feedback?: string,
    reviewed?: ReviewedAccept,
  ): Promise<unknown> {
    return new Promise<unknown>((settle, refuse) => {
      actOnItem(id, verdict, feedback, () => settle(REVIEW_VERDICT_ANNOUNCED), () => settle(undefined), refuse, reviewed);
    });
  }

  /**
   * Dismiss closes the change request, with the reason when the person gave
   * one. The work is kept, so Undo reopens it. Resolves with the server's
   * answer.
   */
  async function closeWithUndo(crId: string, entity: { label: string } | undefined, input?: ChangeRequestDismissInput) {
    try {
      const result = await closeChangeRequest(projectId, crId, input);
      invalidateAfterChangeRequestWrite(qc, projectId);
      undoToast(tI18nComplete.raw('text5280b011dd29'), {
        undoLabel: tI18nComplete.raw('texta8283ade3185'),
        onUndo: () => {
          reopen.mutateAsync(crId).then(
            () => {
              infoToast(tI18nComplete.raw('text5d561a1e3f17'));
              refreshInbox();
            },
            () => errorToast(tChange('reopenFailed'), { entity }),
          );
        },
      });
      refreshInbox();
      return result;
    } catch (e) {
      errorToast(tChange('closeFailed'), { entity });
      throw e;
    }
  }

  function entityOf(id: string) {
    const item = items.find((candidate) => candidate.id === id);
    const number = item?.kind === 'change' ? item.detail.number : undefined;
    return item ? { label: number != null ? `#${number} ${item.title}` : item.title } : undefined;
  }

  /** Every open change Merge all may merge, read through every page (the list holds only the loaded ones). */
  async function listLowRiskReady(): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MERGE_ALL_MAX_PAGES; page += 1) {
      const res = await listReviewItems(projectId, { segment: 'needs_you', limit: 200, cursor });
      for (const row of res.review_items) {
        const item = mapApiReviewItem(row, projectName, sessionLabels);
        if (isEasyApply(item) && reviewVerdictAllowed(item, 'approve', cans)) ids.push(item.id);
      }
      if (!res.next_cursor) break;
      cursor = res.next_cursor;
    }
    return ids;
  }

  function actOnItem(
    id: string,
    verdict: ReviewVerdict,
    feedback: string | undefined,
    announced: () => void,
    accepted: () => void,
    refused: (error: unknown) => void,
    reviewed?: ReviewedAccept,
  ) {
    // Each call awaits its own promise: per-call `mutate` callbacks fire only
    // for an observer's latest call, so two verdicts flushed together (the
    // swipe deck's Undo windows) would drop the first one's result.
    // The shared parameter-review component calls this for one exact action.
    const executionId = connectorCallId(id);
    if (executionId) {
      resolve
        .mutateAsync({ executionId, decision: verdict === 'approve' ? 'approve' : 'deny', note: feedback })
        .then(
          () => {
            if (verdict === 'approve') successToast(tI18nComplete.raw('text2b2b0a697042'));
            else infoToast(tI18nComplete.raw('textda404deb110f'));
            announced();
          },
          (e: Error) => {
            refused(e);
            if (!isApprovalExpiredError(e)) return errorToast(e.message);
            errorToast(tHardcodedUi('approvalPage.expiredHint'));
            refreshInbox();
          },
        );
      return;
    }
    // Change Requests ship/close through their own flow — the review `/act`
    // endpoint 409s on `cr:` ids ("act on this item from its source view").
    const crId = crChangeRequestId(id);
    if (crId) {
      // A failure toast names its change: the pane has already moved on to the
      // next item when the server answers.
      const item = items.find((candidate) => candidate.id === id);
      const number = item?.kind === 'change' ? item.detail.number : undefined;
      const entity = item
        ? { label: number != null ? `#${number} ${item.title}` : item.title }
        : undefined;
      if (verdict === 'approve') {
        const target = { crId, number, title: item?.title };
        // The swipe deck names the revision it captured at the swipe; every
        // other control merges at the revision of the diff on screen.
        merge.mutateAsync(reviewed ? { crId, expectedRevision: reviewed.expectedRevision } : crId).then(
          () => {
            successToast(
              number != null
                ? tChange('mergedToast', { number })
                : tUndo('mergedToastUnnumbered'),
              { entity, actions: [undo.undoAction(target)] },
            );
            refreshInbox();
            announced();
          },
          (e: unknown) => {
            // Not the suggestion the person reviewed: nothing merged. The merge hook reads it
            // and its diff again; the item is back in the list to review again.
            if (isSuggestionReviewStale(e)) {
              refused(e);
              refreshInbox();
              errorToast(tChange('suggestionChanged'), { entity });
              return;
            }
            const mergeErr = readMergeError(e);
            if (mergeErr.code === 'MERGE_CONFLICT') {
              qc.invalidateQueries({ queryKey: changeRequestKeys.preview(projectId, crId) });
            }
            // The list may be stale (already merged, a new push): read it again.
            refreshInbox();
            const conflicts = mergeErr.data.conflicts;
            const { failure, settled } = mergeFeedback.report(e, {
              target,
              onSettled: refreshInbox,
              handlers: {
                solve_with_agent:
                  item?.kind === 'change'
                    ? () => recoverChange(item, Array.isArray(conflicts) ? (conflicts as string[]) : [])
                    : undefined,
                try_again: () => actOnItem(id, 'approve', undefined, noop, noop, noop),
                dismiss: () => actOnItem(id, 'dismiss', undefined, noop, noop, noop),
              },
            });
            // A merge that already landed is a success. One that ran out of
            // time keeps its row "Merging" until the change settles.
            if (failure.kind === 'landed') announced();
            else if (settled) void settled.then((done) => (done ? announced() : refused(e)));
            else refused(e);
          },
        );
      } else if (verdict === 'reject' || verdict === 'dismiss') {
        // Dismiss closes the change request. The work is kept, so Undo reopens it.
        closeWithUndo(crId, entity).then(announced, refused);
      } else {
        // "Request changes" → persist the note on the change AND deliver it to the
        // agent that opened it (backend boots the sandbox + sends the prompt). No
        // navigation; the item moves to Waiting once the note lands.
        const note = (feedback ?? '').trim();
        if (!note) {
          infoToast(tI18nComplete.raw('text8918eace1b87'));
          refused(new Error('A change request needs a note.'));
          return;
        }
        requestChanges.mutateAsync({ crId, feedback: note }).then(
          (res) => {
            successToast(
              res.delivering
                ? tI18nComplete.raw('text99764404a562')
                : tI18nComplete.raw('text871f77182091'),
            );
            refreshInbox();
            announced();
          },
          (e: Error) => {
            refused(e);
            errorToast(e.message);
          },
        );
      }
      return;
    }
    act.mutateAsync({ id, verdict, feedback }).then(accepted, (e: Error) => {
      refused(e);
      errorToast(e.message);
    });
  }

  // Bulk verdicts send every id the inbox chose: native, and `call:` for
  // Approve and Deny. The server decides each one and answers one result per
  // id, which the inbox reads for its optimistic update and its toast.
  async function handleBulkAct(ids: string[], verdict: ReviewVerdict) {
    const res = await bulk.mutateAsync({ ids, verdict });
    return res.results;
  }

  function openSession(sessionId: string) {
    // "See progress" only VIEWS the session — feedback delivery goes through
    // the backend now. Clear any stale queued prompt so navigating can't
    // auto-send a leftover message (e.g. from an earlier client-side attempt).
    const href = itemDeepLink(projectId, sessionId);
    if (!href) return;
    clearStartStash(sessionId);
    closeCustomize();
    // nav-contract: prefetch-only — the shared inbox hands back only a
    // sessionId through `onOpenSession`, so the control is a button there.
    // The effect above has already warmed this href.
    router.push(href);
  }

  // The Needs you tab's count: review items waiting on the viewer (the server's total, every page).
  const { totalNeedsYou: needsYouTotal, segmentTotals } = useReviewSessionSummary(projectId, {
    enabled: !!projectId,
  });
  return (
    <>
    {undo.confirm}
    <ReviewCenter
      sessionAsks={deckAsks}
      needsYouRequests={projectId ? <GrantRequestsSection workspaceId={projectId} sessionlessOnly /> : undefined}
      selectedAskId={currentAskId}
      onSelectAsk={setSelectedAskId}
      needsYouDeck={
        projectId && deckShows
          ? ({ paused }) => (
              // `empty={null}`: in the 5 s Undo window after the last card,
              // the deck draws nothing (the inbox shows its own empty state)
              // rather than "Nothing waits on you" beside rows that do.
              <Suspense fallback={null}>
                <AskDeck
                  projectId={projectId}
                  onOpenSession={openSession}
                  empty={null}
                  paused={paused}
                  onCurrentAskChange={setCurrentAskId}
                  onHiddenAskIdsChange={setHiddenAskIds}
                  selectedAskId={selectedAskId}
                  onClearSelection={() => setSelectedAskId(null)}
                />
              </Suspense>
            )
          : undefined
      }
      initialItems={items}
      // Behind `review_swipe`: Needs you opens on the swipe deck.
      deckEnabled={deckEnabled}
      // The Review page shows one item at a time, the first one open (or the cards).
      layout="focus"
      defaultView={deckEnabled ? 'cards' : 'list'}
      segment={segment}
      onSegmentChange={setSegment}
      loadMore={
        hasNextPage
          ? {
              onLoadMore: () => void fetchNextPage(),
              isLoading: isFetchingNextPage,
              isError: isFetchNextPageError,
            }
          : undefined
      }
      isLoading={isLoading}
      isFetching={isFetching}
      // A linked item outside the pages holds the skeleton until its own read settles.
      // The Cards flag settles first too: Cards opens on the deck, not on the first item.
      isFetched={isFetched && !deckFlag.isLoading && (!linkedMissing || linked.isFetched)}
      isError={isError}
      sessionLabels={sessionLabels}
      onAct={handleAct}
      onBulkAct={handleBulkAct}
      // Merge all in the Low risk section: one merge per change, low risk only.
      // The server rates each one again on the commits it lands.
      onMergeLowRisk={async (id) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        try {
          await performMerge(projectId, crId, undefined, { max_risk: 'low' });
        } catch (e) {
          // Already in the workspace: merged. Out of time: the merge may still
          // land, so read the change until it settles.
          if (readMergeError(e).code === 'CR_NOTHING_TO_MERGE') return;
          if (
            isStillMerging(e) &&
            (await waitForChangeRequest(
              () => fetchChangeRequest(projectId, crId),
              (cr) => cr.status === 'merged',
            ))
          ) {
            return;
          }
          throw e;
        }
      }}
      onMergeLowRiskDone={refreshInbox}
      verdictAllowed={(item, verdict) => reviewVerdictAllowed(item, verdict, cans)}
      onRefresh={() => void refetch()}
      recoveringCrId={startingCrId}
      onRecoverChange={recoverChange}
      updatingBranchCrId={updatingBranchCrId}
      onUpdateBranch={updateChangeBranch}
      onOpenSession={openSession}
      lowRiskReadyTotal={lowRiskReadyTotal}
      needsYouTotal={needsYouTotal}
      segmentTotals={segmentTotals}
      listLowRiskReady={listLowRiskReady}
      onPrefetch={(item) => {
        const crId = crChangeRequestId(item.id);
        if (crId) prefetchChange(crId, { mergePreview: item.status === 'needs_you' });
      }}
      onReply={async (id, input) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        const result = await replyToChangeRequest(projectId, crId, input);
        refreshInbox();
        return result;
      }}
      onSetRisk={async (id, level) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        await setChangeRequestRisk(projectId, crId, { level });
        invalidateAfterChangeRequestWrite(qc, projectId);
        refreshInbox();
      }}
      onDismissChange={async (id, input) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        await closeWithUndo(crId, entityOf(id), input);
      }}
    />
    </>
  );
}
