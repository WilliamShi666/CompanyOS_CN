'use client';

import { createPortal } from 'react-dom';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { useTranslations } from '../../i18n';
/**
 * Review Center — one item, in the inbox's detail pane (`ReviewDetail`): a
 * toolbar with the kind, state and verdicts, then the title, the facts, the
 * kind's body and, for a change, the live file diffs.
 *
 * Actions mutate parent state optimistically via the passed handlers.
 */

import type {
  ChangeRequestDismissInput,
  ChangeRequestReplyAnchor,
  ChangeRequestReplyInput,
  ChangeRequestReplyMode,
  ReviewVerdict,
} from '@kortix/sdk';
import {
  ArrowLeftIcon as ArrowLeft,
  ArrowUpRightIcon as ArrowUpRight,
  CaretDownIcon as CaretDown,
  CaretUpIcon as CaretUp,
  CheckIcon as Check,
  CheckCircleIcon as CheckCircleSolid,
  DotsThreeIcon as DotsThree,
  EyeIcon as Eye,
  EyeSlashIcon as EyeSlash,
  LinkSimpleIcon as LinkSimple,
  SparkleIcon as SparklesSolid,
  WarningCircleIcon as WarningCircle,
  XIcon as X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { splitPath } from '../../changes';
import { canRevertChangeRequest, changeRequestOutcome } from '../../files/project/change-request-outcome';
import { ChangeFiles, type ChangeFileFocus } from '../../files/project/components/change-files';
import { ChangeRequestOutcomeNote } from '../../files/project/components/change-request-outcome-note';
import { ChangeRequestRevertButton } from '../../files/project/components/change-request-revert-button';
import { getFileIcon } from '../../files/project/components/file-icon';
import { SuggestionFacts } from '../../files/project/components/suggestion-facts';
import { useProjectContext } from '../../files/project/context';
import {
  useChangeRequest,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
} from '../../files/project/hooks/use-change-requests';
import { ShowContentRenderer } from '../../files/renderers/show-content-renderer';
import { getShowFileCategory } from '../../files/renderers/show-type-utils';
import { Copy } from '../../icons/copy';
import { FileTypeIcon } from '../../icons/file-type-icon';
import { AgentMark } from '../../internal/components/agent-mark';
import { SessionDriveFilesScope, sessionDriveMountPath } from '../../internal/files/session-drive-files';
import { cn } from '../../internal/lib/utils';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Hint } from '../../primitives/hint';
import { Kbd } from '../../primitives/kbd';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import Loading from '../../primitives/loading';
import { DiffStat } from '../../primitives/status';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { ChangeOutputPreview } from './change-output-preview';
import { isPreviewableOutput } from './change-output-tiles';
import { ChangeOutputs, type ChangeOutputFile } from './change-outputs';
import { DismissReasonPopover } from './dismiss-reason-popover';
import { isSuggestionItem, isSuggestionRef } from './map';
import { readMergeError } from '../../files/project/merge-failure';
import { commentAnchors, useOutputComments } from './output-comments';
import { outputKind, outputShape } from './output-shape';
import { ReviewActionPill, type PillPrimary } from './review-action-pill';
import { formatItemAgeLong } from './review-actions';
import { ReviewChoices } from './review-choices';
import { KeyCap, ReviewComposer } from './review-composer';
import { APPROVAL_ACTION_ICON, reviewStatusLabel, ROW_STATUS_GLYPH, ROW_TILE } from './review-meta';
import { ReviewOutputsSkeleton } from './review-skeleton';
import {
  askedAnchorLine,
  canReplyOn,
  changeChoices,
  isMergeChoice,
  isUnrated,
  mergeNeedsConfirm,
  riskRefusalKey,
} from './review-v2';
import { PROPERTY } from '../../files/project/components/risk-badge';
import { riskReasonLines } from '../../files/project/risk-copy';
import { RiskMenu, type SettableRisk } from './risk-menu';
import {
  isSafeRisk,
  type ApprovalAction,
  type ReviewedAccept,
  type ReviewItem,
  type ReviewStatus,
} from './types';
import { mergeNote } from '../../files/project/undo-copy';
import { parseOutcomeLine, type OutcomeFileLine } from '@kortix/shared/outcome-line';

export interface ReviewActions {
  /** `reviewed`: a change's Merge, the revision captured when the person decided. */
  resolve: (id: string, status: ReviewStatus, toast?: string, feedback?: string, reviewed?: ReviewedAccept) => void;
  decideAction: (itemId: string, actionId: string, decision: 'approved' | 'denied') => void;
  /** Open the item's originating session (e.g. to watch the agent revise). */
  openSession?: (sessionId: string) => void;
  /** Live-data mode: verdicts go to the server through `resolve()`. */
  connected?: boolean;
  /** The review item id currently mid-mutation, if any — drives the
   *  per-item `Loading` state on Approve/Deny while connected. */
  pendingId?: string | null;
  /** Which verdict `pendingId`'s in-flight mutation is — so Approve and Deny
   *  don't both show `Loading` at once. */
  pendingDecision?: 'approve' | 'deny' | null;
  /** Start a real session from the blocked Change Request head branch. */
  recoverChange?: (item: Extract<ReviewItem, { kind: 'change' }>, conflicts: string[]) => void;
  recoveringCrId?: string | null;
  /** Sync an open Change Request branch with the latest base branch tip. */
  updateBranch?: (item: Extract<ReviewItem, { kind: 'change' }>) => void;
  updatingBranchCrId?: string | null;
  /** Whether this viewer may give `verdict` on `item` (KRTX-1720): the inbox's
   *  `reviewVerdictAllowed` over the viewer's leaves. A control for a verdict
   *  it refuses does not render. */
  allows: (item: ReviewItem, verdict: ReviewVerdict) => boolean;
  /**
   * Send one reply to a change's origin session (`replyToChangeRequest`).
   * Rejects with the API error; the pane names it. Absent: no composer.
   */
  reply?: (item: Extract<ReviewItem, { kind: 'change' }>, input: ChangeRequestReplyInput) => Promise<unknown>;
  /** Set a change's risk level (`setChangeRequestRisk`). Rejects with the API error. Absent: no risk menu. */
  setRisk?: (item: Extract<ReviewItem, { kind: 'change' }>, level: SettableRisk) => Promise<unknown>;
  /** Dismiss a change with an optional reason and note. Absent: Dismiss asks no question. */
  dismissChange?: (item: Extract<ReviewItem, { kind: 'change' }>, input: ChangeRequestDismissInput) => void;
}

/** What the inbox's keys do in the open pane: a composer mode, Dismiss, a choice. */
export interface PaneHandle {
  compose: (mode: ChangeRequestReplyMode) => void;
  dismiss: () => void;
  choose: (index: number) => void;
  /** The pane's Merge, as its button would. False when Merge cannot run now. */
  merge: () => boolean;
}

/** A muted bordered panel — the friendly content surface. */
function Panel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('bg-popover rounded-lg border px-4 py-3.5', className)}>{children}</div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="text-muted-foreground mb-2 text-sm font-semibold">{children}</div>;
}

// ── change ────────────────────────────────────────────────────────────────
/** A diff file, as the pane reads it: the live diff's list, else the item's own. */
type DiffFile = { path: string; status: string };

export { parseOutcomeLine, type OutcomeFileLine };

/** How many output paths a list row reads. */
const ROW_OUTPUTS = 6;

/**
 * The outputs a change's list row shows as type icons: the files its agent
 * reported (`path: description` lines) that What changed draws as pictures
 * or text, at most six. Empty when the agent named none.
 */
export function changeOutputPaths(item: Extract<ReviewItem, { kind: 'change' }>): string[] {
  const d = item.detail;
  const summary = `#${d.number} · ${d.advanced.headRef} → ${d.advanced.baseRef}`;
  const paths: string[] = [];
  for (const line of d.whatChanged ?? []) {
    if (line === summary) continue;
    const file = parseOutcomeLine(line);
    if (file && isPreviewableOutput(file.path) && !paths.includes(file.path)) paths.push(file.path);
    if (paths.length === ROW_OUTPUTS) break;
  }
  return paths;
}

/** The diff file an outcome path names: the same path, or the one it is a tail of. */
function matchDiffFile(path: string, files: DiffFile[]): string | null {
  const clean = path.replace(/^\.?\//, '');
  const hit =
    files.find((f) => f.path === clean) ??
    files.find((f) => f.path.endsWith(`/${clean}`) || clean.endsWith(`/${f.path}`));
  return hit?.path ?? null;
}

/**
 * A change, outcome first (contract C3): the risk and what to do about it,
 * what it made, any warning it raised, then Changes, the diff list. The
 * title, refs, counts and properties sit above it in `ReviewDetail`.
 */
/** What the pane adds to a change in Review v2: the agent's choices and comments on outputs. */
interface ChangeTalk {
  choices: { label: string; recommended: boolean }[];
  onChoose: (index: number) => void;
  /** Comments on outputs can be sent: the change has a session to reply to. */
  canComment: boolean;
  sendComments: (anchors: ChangeRequestReplyAnchor[]) => Promise<unknown>;
}

function ChangeBody({
  item,
  actions,
  conflicts,
  conflictingKeys = [],
  previewFailed = false,
  onRetryPreview,
  nothingToMerge,
  mergeLine,
  talk,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  actions: ReviewActions;
  conflicts: string[];
  conflictingKeys?: string[];
  previewFailed?: boolean;
  onRetryPreview?: () => void;
  nothingToMerge: boolean;
  /** How the merge landed, for a merged change ("Merged into main"). */
  mergeLine: string | null;
  talk?: ChangeTalk;
}) {
  const tComments = useTranslations('hardcodedUi.reviewV2.comments');
  const comments = useOutputComments();
  const [sendingComments, setSendingComments] = useState(false);
  const sendComments = () => {
    if (!talk) return;
    const anchors = commentAnchors(comments.comments);
    if (anchors.length === 0) return;
    // Optimistic: the drafts leave the rail now and come back if the send fails.
    const drafts = comments.comments;
    comments.clear();
    setSendingComments(true);
    talk
      .sendComments(anchors)
      .then(
        () => successToast(tComments('sent', { count: anchors.length })),
        () => comments.restore(drafts),
      )
      .finally(() => setSendingComments(false));
  };
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const tAsked = useTranslations('hardcodedUi.reviewV2');
  const d = item.detail;
  const recovering = actions.recoveringCrId === d.crId;
  const updatingBranch = Boolean(d.crId && actions.updatingBranchCrId === d.crId);
  const warnings = (d.verification ?? []).filter((v) => v.tone === 'warning');
  const translate = (key: string, values?: Record<string, string | number>) =>
    tRisk(key as never, values as never);
  // Shared with the counts and `ChangeFiles` (same query key): no extra request.
  const diff = useChangeRequestDiff(d.crId ?? null);
  const diffFiles = diff.data?.files ?? d.advanced.files;
  // Files the change reports before its diff arrives: they hold a skeleton in
  // the outputs' shape. A text-only change reports none and shows none.
  const expectedFiles = d.filesChanged ?? 0;
  const outputsLoading =
    !diff.data && diff.isPending && Boolean(d.crId) && diffFiles.length === 0 && expectedFiles > 0;
  // The outputs fade in only when they replace a skeleton, never on a warm open.
  const [revealOutputs, setRevealOutputs] = useState(false);
  if (outputsLoading && !revealOutputs) setRevealOutputs(true);
  const [focus, setFocus] = useState<ChangeFileFocus | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const projectId = useProjectContext()?.projectId ?? '';
  const headRef = diff.data?.head_sha || d.advanced.headSha || d.advanced.headRef;

  // The agent's report: file lines describe outputs, the rest is text.
  const summaryLine = `#${d.number} · ${d.advanced.headRef} → ${d.advanced.baseRef}`;
  const lines = (d.whatChanged ?? []).filter((line) => line !== summaryLine);
  const text: string[] = [];
  const notes = new Map<string, string>();
  const reportedOrder: string[] = [];
  for (const line of lines) {
    const file = parseOutcomeLine(line);
    const target = file ? matchDiffFile(file.path, diffFiles) : null;
    if (file && target) {
      if (file.description) notes.set(target, file.description);
      reportedOrder.push(target);
    } else if (!file) {
      text.push(line);
    }
  }
  const isDeleted = (f: { status: string }) => f.status === 'deleted' || f.status === 'D';
  // Every file the change leaves at its head, the ones the agent reported first.
  const outputs: ChangeOutputFile[] = useMemo(() => {
    const live = diffFiles.filter((f) => !isDeleted(f));
    const rank = (path: string) => {
      const at = reportedOrder.indexOf(path);
      return at < 0 ? Number.MAX_SAFE_INTEGER : at;
    };
    return [...live]
      .sort((a, b) => rank(a.path) - rank(b.path))
      .map((f) => ({
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
        description: notes.get(f.path),
      }));
    // `notes` and `reportedOrder` derive from the same inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diffFiles, d.whatChanged]);
  const deleted = diffFiles.filter(isDeleted);
  // A file the server rated risky, with why: read it before merging.
  const readFirst = useMemo(() => {
    const map = new Map<string, string>();
    for (const reason of d.riskReasons ?? []) {
      if (reason.code === 'large') continue;
      for (const path of reason.paths) {
        if (!map.has(path)) map.set(path, translate(`reason.${reason.code}`, { count: reason.paths.length }));
      }
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.riskReasons]);
  const shape = useMemo(() => outputShape(outputs), [outputs]);
  const codeShape = shape.kind === 'code-small' || shape.kind === 'code-large';
  // A code change shows every file as a diff; otherwise only code and deletions do.
  const include = codeShape
    ? undefined
    : (file: { path: string; status: string }) => outputKind(file.path) === 'code' || isDeleted(file);

  const [preview, setPreview] = useState<{
    paths: string[];
    index: number;
  } | null>(null);
  const previewable = outputs.map((f) => f.path).filter((path) => outputKind(path) !== 'code');
  const openPreview =
    projectId && headRef
      ? (path: string) => {
          const paths = previewable.includes(path) ? previewable : [path, ...previewable];
          setPreview({ paths, index: paths.indexOf(path) });
        }
      : undefined;
  const showDiff = (path: string) => {
    setDiffOpen(true);
    setFocus((prev) => ({ path, seq: (prev?.seq ?? 0) + 1 }));
  };
  const diffNode = d.crId ? (
    <ChangeFiles crId={d.crId} focus={focus} onPreviewFile={openPreview} include={include} />
  ) : null;

  const question = changeQuestion({
    item,
    conflicts,
    nothingToMerge,
    readFirst: readFirst.size,
    t: tPage,
  });
  const why =
    item.status === 'approved' || mergeLine
      ? mergeLine
      : conflicts.length > 0
        ? tPage('why.conflicts', { base: d.advanced.baseRef || 'main' })
        : nothingToMerge
          ? tPage('why.nothingToMerge')
          : d.outcomeSummary && d.outcomeSummary !== item.title
            ? d.outcomeSummary
            : d.impact || null;
  const rounds = d.requestedChanges ?? [];
  const previewUrl = httpUrl(d.previewUrl);
  const fullTime = formatFullTimestamp(item.createdAt);

  return (
    <>
      <ChangeOutputPreview
        projectId={projectId}
        headRef={headRef}
        paths={preview?.paths ?? []}
        index={preview?.index ?? null}
        onIndexChange={(index) => setPreview((prev) => (prev ? { ...prev, index } : prev))}
        onClose={() => setPreview(null)}
        comments={
          talk?.canComment
            ? {
                state: comments,
                onSend: sendComments,
                sending: sendingComments,
              }
            : undefined
        }
      />

      {rounds.length > 0 ? (
        // Asking for changes makes a new round of the same change: the
        // earlier asks read as a short history above the agent's answer.
        <ol data-pane-part="rounds" className="relative space-y-3 pl-5">
          <span aria-hidden className="bg-border absolute top-1.5 bottom-1.5 left-[3px] w-px" />
          {rounds.map((round, i) => (
            <li key={round.at ?? `${i}-${round.text}`} data-testid="asked-change" className="relative text-sm">
              <span
                aria-hidden
                className="bg-muted-foreground/50 absolute top-1.5 -left-5 size-[7px] rounded-full"
              />
              <span className="text-foreground font-medium">{tPage('youAsked')}</span>
              {round.at ? (
                <span className="text-muted-foreground"> · {formatItemAgeLong(round.at)}</span>
              ) : null}
              <p className="text-muted-foreground mt-0.5 text-pretty">
                “<span data-testid="asked-text">{round.text}</span>”
              </p>
              {round.anchors && round.anchors.length > 0 ? (
                <ul className="mt-1 space-y-0.5">
                  {round.anchors.map((anchor, index) => (
                    <li key={index} data-testid="asked-anchor" className="text-muted-foreground text-xs">
                      <span className="text-foreground" title={anchor.path}>
                        {askedAnchorLine(anchor, (key, values) => tAsked(key, values))}
                      </span>
                      <span className="block">{anchor.note}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}

      <article data-pane-part="message" className="space-y-4">
        <div className="flex items-center gap-2 text-sm">
          <AgentMark slug={item.agent} hint={false} />
          <span className="text-foreground font-medium">{item.agent}</span>
          {fullTime ? (
            <Hint label={fullTime} side="bottom" align="start" sideOffset={6} alignOffset={0}>
              <time
                data-testid="change-time"
                dateTime={item.createdAt}
                tabIndex={0}
                className="text-muted-foreground focus-visible:ring-ring rounded-sm focus-visible:ring-2 focus-visible:outline-none"
              >
                {formatItemAgeLong(item.createdAt)}
              </time>
            </Hint>
          ) : (
            <span data-testid="change-time" className="text-muted-foreground">
              {formatItemAgeLong(item.createdAt)}
            </span>
          )}
          {rounds.length > 0 ? (
            <span className="text-muted-foreground">· {tPage('round', { count: rounds.length + 1 })}</span>
          ) : null}
        </div>

        <div className="space-y-1.5">
          {question ? (
            <p data-testid="change-question" className="text-foreground text-base font-semibold text-pretty">
              {question}
            </p>
          ) : null}
          {why ? (
            <p
              data-testid={item.status === 'approved' ? 'merge-note' : undefined}
              className="text-foreground/80 text-sm text-pretty"
            >
              {why}
            </p>
          ) : null}
          {text.length > 0 ? (
            <ul className="text-foreground/80 space-y-1 text-sm">
              {text.map((line) => (
                <li key={line} className="text-pretty">
                  {line}
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {previewFailed && conflicts.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-sm">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-foreground font-medium">Could not verify merge conflicts</p>
              <p className="text-muted-foreground text-xs">
                The conflict check failed or timed out. Retry the check or try shipping directly.
              </p>
            </div>
            {onRetryPreview ? (
              <Button variant="outline" onClick={onRetryPreview}>
                Retry check
              </Button>
            ) : null}
          </div>
        ) : null}

        {conflicts.length > 0 ? (
          <div data-pane-part="conflicts" className="overflow-hidden rounded-xl border">
            <ul>
              {conflicts.map((path) => (
                <li
                  key={path}
                  className="flex items-center gap-2.5 border-t px-3 py-2 text-sm first:border-t-0"
                >
                  <FileTypeIcon name={splitPath(path).name} className="size-4 shrink-0" />
                  <span className="text-foreground min-w-0 flex-1 truncate">{path}</span>
                  <span className="text-kortix-orange shrink-0 text-xs font-medium">{tPage('conflict')}</span>
                </li>
              ))}
            </ul>
            {conflictingKeys.length > 0 || (actions.allows(item, 'approve') && actions.updateBranch && d.crId) ? (
              <div className="border-t flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                {conflictingKeys.length > 0 ? (
                  <p className="text-muted-foreground text-xs">
                    Conflicting config keys:{' '}
                    <span className="font-mono">{conflictingKeys.join(', ')}</span>
                  </p>
                ) : <span />}
                {actions.allows(item, 'approve') && actions.updateBranch && d.crId ? (
                  <Button
                    variant="outline"
                    disabled={updatingBranch || recovering}
                    onClick={() => actions.updateBranch?.(item)}
                  >
                    {updatingBranch ? <Loading className="size-3.5 shrink-0" /> : null}
                    {updatingBranch ? 'Updating branch…' : 'Update branch'}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {outputsLoading ? (
          <ReviewOutputsSkeleton count={expectedFiles} />
        ) : (
          <div
            className={cn(
              revealOutputs && 'motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300',
            )}
          >
            <ChangeOutputs
              files={outputs}
              readFirst={readFirst}
              projectId={projectId}
              headRef={headRef ?? ''}
              onPreview={openPreview}
              onShowDiff={showDiff}
              diff={diffNode}
              diffOpen={diffOpen}
              onDiffOpenChange={setDiffOpen}
            />
          </div>
        )}

        {deleted.length > 0 && !codeShape ? (
          <button
            type="button"
            onClick={() => setDiffOpen((open) => !open)}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast rounded-sm text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            {tPage('deletes', { count: deleted.length })}
          </button>
        ) : null}
        {diffOpen && !codeShape && shape.kind !== 'mixed' ? (
          <div data-pane-part="changes">{diffNode}</div>
        ) : null}

        {previewUrl ? (
          <a
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-foreground hover:bg-hover focus-visible:ring-ring duration-fast inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            <LinkSimple aria-hidden className="text-muted-foreground size-4" />
            {new URL(previewUrl).host}
            <ArrowUpRight aria-hidden className="text-muted-foreground size-3.5" />
          </a>
        ) : null}

        {/* What the agent checked stays off the page; a warning it raised
            still shows, since it can change the decision. */}
        {warnings.length > 0 ? (
          <ul data-pane-part="warnings" className="space-y-1">
            {warnings.map((v) => (
              <li key={v.label} className="text-muted-foreground flex items-start gap-2 text-sm">
                <WarningCircle aria-hidden className="text-kortix-orange mt-0.5 size-4 shrink-0" />
                <span className="text-pretty">{v.label}</span>
              </li>
            ))}
          </ul>
        ) : null}

      </article>
    </>
  );
}

/**
 * The one bold line of the agent's message: the decision, asked plainly.
 * "Ready. Merge it?", "2 files conflict with main. Fix them first?",
 * "Read 3 files, then merge?", "Pilot is making your changes."
 */
function changeQuestion({
  item,
  conflicts,
  nothingToMerge,
  readFirst,
  t,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  conflicts: string[];
  nothingToMerge: boolean;
  readFirst: number;
  t: (key: never, values?: never) => string;
}): string | null {
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const base = item.detail.advanced.baseRef || 'main';
  switch (item.status) {
    case 'approved':
      return item.detail.revertedAt ? tr('q.reverted') : tr('q.merged', { base });
    case 'dismissed':
    case 'rejected':
      return tr('q.dismissed');
    case 'waiting':
    case 'changes_requested':
      return tr('q.revising', { agent: item.agent });
    case 'needs_you':
      if (conflicts.length > 0) return tr('q.conflicts', { count: conflicts.length, base });
      if (nothingToMerge) return tr('q.nothingToMerge', { base });
      if (readFirst > 0 && (item.risk === 'high' || item.risk === 'medium')) {
        return tr('q.readFirst', { count: readFirst });
      }
      // Most changes are simply ready: say nothing then. Speak only when
      // something needs a look (conflicts, nothing to merge, risky files).
      return null;
    default:
      return item.title;
  }
}

// ── approval ──────────────────────────────────────────────────────────────
// Connector calls never reach this page: the inbox opens them in
// `ApprovalDecisionPane`. What is left here is the native multi-action approval.
function ApprovalActionRow({
  action,
  connected,
  pending,
  readOnly,
  onApprove,
  onDeny,
  onOpenSession,
}: {
  action: ApprovalAction;
  connected?: boolean;
  /** 'approve' | 'deny' while this row's own mutation is in flight. */
  pending?: 'approve' | 'deny' | null;
  /** Display-only row — the decision lives elsewhere (the whole-item bar for
   *  connected multi-action approvals, where one verdict covers every row). */
  readOnly?: boolean;
  onApprove: () => void;
  onDeny: () => void;
  onOpenSession?: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const Icon = APPROVAL_ACTION_ICON[action.icon];
  const safe = isSafeRisk(action.risk);
  const args = action.argsPreview ?? [];
  const busy = !!pending;
  return (
    <div className="bg-popover rounded-lg border px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-md',
            safe ? 'bg-kortix-green/15' : 'bg-kortix-orange/15',
          )}
        >
          <Icon className={cn('size-5', safe ? 'text-kortix-green' : 'text-kortix-orange')} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-foreground text-sm font-medium">{action.title}</span>
          </div>
          <div className="text-muted-foreground mt-0.5 text-sm text-pretty">
            {action.consequence}
          </div>
          {/* The concrete arguments — recipients, amount, command — so the human
              decides on the real thing, not just the verb. */}
          {args.length > 0 && (
            <dl className="border-border mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t pt-2 text-xs">
              {args.map((a) => (
                <div key={a.key} className="col-span-2 grid grid-cols-subgrid">
                  <dt className="text-muted-foreground font-mono">{a.key}</dt>
                  <dd className="text-foreground truncate font-mono" title={a.value}>
                    {a.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <div className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-mono">
              {action.connector} · {action.action}
            </span>
            <span>{tI18nComplete.raw('text3b9453dad42b')}</span>
            <span>{action.policySource}</span>
          </div>
        </div>
        <div className="shrink-0">
          {action.decided ? (
            <Badge variant={action.decided === 'approved' ? 'success' : 'destructive'}>
              {action.decided === 'approved' ? 'Approved' : 'Denied'}
            </Badge>
          ) : readOnly ? null : (
            <div className="flex flex-col items-end gap-1.5">
              <div className="flex items-center gap-1.5">
                <Button variant="ghost" disabled={busy} onClick={onDeny}>
                  {pending === 'deny' ? <Loading className="size-3.5 shrink-0" /> : null}
                  {tI18nComplete.raw('text05a2d7332eb9')}
                </Button>
                <Button disabled={busy} onClick={onApprove}>
                  {pending === 'approve' ? (
                    <Loading className="size-3.5 shrink-0" />
                  ) : (
                    <Check className="size-3.5" />
                  )}
                  {tI18nComplete.raw('text6007acbe30b2')}
                </Button>
              </div>
              {connected && onOpenSession ? (
                <button
                  type="button"
                  onClick={onOpenSession}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs underline-offset-2 hover:underline"
                >
                  {tI18nComplete.raw('textf42e280577fb')}
                  <ArrowUpRight className="size-3" />
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ApprovalBody({
  item,
  actions,
  onResolved,
}: {
  item: Extract<ReviewItem, { kind: 'approval' }>;
  actions: ReviewActions;
  /** The item got its verdict: the inbox moves on to the next row. */
  onResolved: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const list = item.detail.actions ?? [];
  const openSession =
    actions.openSession && item.sessionId
      ? () => actions.openSession?.(item.sessionId as string)
      : undefined;
  return (
    <>
      {/* Native multi-action approvals resolve as one item. */}
      {(() => {
        const wholeItem = !!actions.connected && list.filter((a) => !a.decided).length > 1;
        const busy = actions.connected && actions.pendingId === item.id;
        // Approve and deny assert the same leaves on a native item.
        const decides = actions.allows(item, 'approve');
        return (
          <>
            <div className="space-y-2">
              {list.map((a) => (
                <ApprovalActionRow
                  key={a.id}
                  action={a}
                  connected={actions.connected}
                  readOnly={wholeItem || !decides}
                  pending={busy && !wholeItem ? (actions.pendingDecision ?? 'approve') : null}
                  onOpenSession={openSession}
                  onApprove={() => {
                    if (actions.connected) {
                      actions.resolve(item.id, 'approved', `Approved · ${a.title}`);
                      onResolved();
                      return;
                    }
                    actions.decideAction(item.id, a.id, 'approved');
                    successToast(tI18nComplete('text6ef671b81187', { value0: a.title }));
                  }}
                  onDeny={() => {
                    if (actions.connected) {
                      actions.resolve(item.id, 'rejected', `Denied · ${a.title}`);
                      onResolved();
                      return;
                    }
                    actions.decideAction(item.id, a.id, 'denied');
                    infoToast(tI18nComplete('text6ef671b81187', { value0: a.title }));
                  }}
                />
              ))}
            </div>
            {wholeItem && decides && (
              <div className="bg-popover flex items-center justify-between gap-3 rounded-lg border px-4 py-3">
                <p className="text-muted-foreground min-w-0 text-sm text-pretty">
                  {tI18nComplete.raw('text91273d498d36')} {list.length}{' '}
                  {tI18nComplete.raw('text9a24d7803caa')}
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      actions.resolve(item.id, 'rejected', `Denied all ${list.length} actions`);
                      onResolved();
                    }}
                  >
                    {busy && actions.pendingDecision === 'deny' ? (
                      <Loading className="size-3.5 shrink-0" />
                    ) : null}
                    {tI18nComplete.raw('text5a41803b2dd1')}
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      actions.resolve(item.id, 'approved', `Approved all ${list.length} actions`);
                      onResolved();
                    }}
                  >
                    {busy && actions.pendingDecision === 'approve' ? (
                      <Loading className="size-3.5 shrink-0" />
                    ) : (
                      <Check className="size-3.5" />
                    )}
                    {tI18nComplete.raw('textae067b687107')}
                  </Button>
                </div>
              </div>
            )}
          </>
        );
      })()}
    </>
  );
}

/**
 * An agent-supplied link, only when it is http(s). A `javascript:` or `data:`
 * URL in a review item's detail must never become a clickable href.
 */
export function httpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

// ── output ────────────────────────────────────────────────────────────────
/** File kinds an output draws inline. Everything else is a row that opens it. */
const INLINE_MEDIA = new Set(['image', 'video', 'audio']);

/** One file of an output: its label and name, and when it can be read, a
 *  button that opens it in the file preview. */
function OutputFileRow({
  file,
  readable,
}: {
  file: { path: string; note?: string };
  readable: boolean;
}) {
  const name = file.path.split('/').pop() || file.path;
  const body = (
    <>
      {getFileIcon(name, {
        className: 'text-muted-foreground size-4 shrink-0',
      })}
      <span className="text-foreground truncate text-sm">{file.note ?? name}</span>
      {file.note ? (
        <span className="text-muted-foreground truncate font-mono text-xs">{name}</span>
      ) : null}
    </>
  );
  return (
    <li title={file.path}>
      {readable ? (
        <button
          type="button"
          onClick={() => useFilePreviewStore.getState().openPreview(file.path)}
          className="hover:bg-hover duration-fast focus-visible:ring-ring flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
        >
          {body}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2.5 px-2 py-1.5">{body}</div>
      )}
    </li>
  );
}

/**
 * The agent's note, then what it made: the first image, video or sound drawn
 * inline, its text, and every other file as a row. Nothing it made, no section.
 *
 * A `/drives/…` path reads through the item's session: its mounts name the
 * drive behind each path (`SessionDriveFilesScope`), exactly as in the
 * session. A workspace path needs a running box, which the inbox does not
 * have, so it is listed and not opened.
 */
export function OutputBody({ item }: { item: Extract<ReviewItem, { kind: 'output' }> }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const projectId = useProjectContext()?.projectId;
  const sessionId = item.sessionId;
  const d = item.detail;
  const files = d.files ?? [];
  const readable = (path: string) =>
    !!projectId && !!sessionId && sessionDriveMountPath(path) !== null;
  const media = files.find(
    (f) => readable(f.path) && INLINE_MEDIA.has(getShowFileCategory(f.path)),
  );
  const rest = files.filter((f) => f !== media);
  const video = !!media && getShowFileCategory(media.path) === 'video';
  return (
    <>
      {projectId && sessionId ? (
        <SessionDriveFilesScope projectId={projectId} sessionId={sessionId} />
      ) : null}
      {d.note ? (
        <p className="text-foreground text-sm whitespace-pre-wrap text-pretty">{d.note}</p>
      ) : null}
      {media ? (
        // A video takes a 16:9 box: the inline card's fixed height bars a
        // landscape cut top and bottom, worst on a phone.
        <div className={cn('overflow-hidden rounded-lg border', video && 'aspect-video')}>
          <ShowContentRenderer type="file" path={media.path} fill={video} />
        </div>
      ) : null}
      {d.preview ? (
        <section>
          <SectionLabel>{tI18nComplete.raw('text526e0087cc3f')}</SectionLabel>
          <p className="text-foreground text-sm whitespace-pre-wrap text-pretty">{d.preview}</p>
        </section>
      ) : null}
      {rest.length > 0 ? (
        <section>
          <SectionLabel>{tI18nComplete.raw('textabc7e9892806')}</SectionLabel>
          <ul className="-mx-2 space-y-0.5">
            {rest.map((f) => (
              <OutputFileRow key={f.path} file={f} readable={readable(f.path)} />
            ))}
          </ul>
        </section>
      ) : null}
      {httpUrl(d.previewUrl) ? (
        <Button variant="outline" className="gap-1.5" asChild>
          <a href={httpUrl(d.previewUrl)} target="_blank" rel="noopener noreferrer">
            {tI18nComplete.raw('textf7afe3dde18c')}
            <ArrowUpRight className="size-3.5 shrink-0" />
          </a>
        </Button>
      ) : null}
    </>
  );
}

// ── decision ──────────────────────────────────────────────────────────────
function DecisionBody({
  item,
  actions,
  onClose,
}: {
  item: Extract<ReviewItem, { kind: 'decision' }>;
  actions: ReviewActions;
  onClose: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const d = item.detail;
  // Answered already, or this viewer may not answer: the options only read.
  const locked = item.status !== 'needs_you' || !actions.allows(item, 'answer');
  return (
    <>
      <Panel>
        <div className="text-foreground text-sm font-medium">{d.question}</div>
        {d.context && (
          <div className="text-muted-foreground mt-1.5 text-sm text-pretty">{d.context}</div>
        )}
      </Panel>
      <div className="space-y-2">
        {[...(d.options ?? [])]
          .sort((a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0))
          .map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={locked}
              onClick={() => {
                actions.resolve(item.id, 'done', `Answered · ${opt.label} — agent resumed`);
                onClose();
              }}
              className={cn(
                'focus-visible:ring-kortix-blue w-full rounded-lg border px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none',
                opt.recommended ? 'border-primary/40 bg-primary/[0.03]' : 'bg-popover',
                !locked && 'hover:border-primary/40 hover:bg-primary/[0.05] active:scale-[0.99]',
                locked && 'opacity-60',
              )}
            >
              <div className="flex items-center gap-2">
                <span className="text-foreground text-sm font-medium">{opt.label}</span>
                {opt.recommended && (
                  <Badge variant="kortix">
                    {tI18nComplete.raw('textd70604e84304')}
                  </Badge>
                )}
              </div>
              {opt.description && (
                <div className="text-muted-foreground mt-0.5 text-sm text-pretty">
                  {opt.description}
                </div>
              )}
            </button>
          ))}
      </div>
    </>
  );
}

// ── batch ─────────────────────────────────────────────────────────────────
function BatchBody({ item }: { item: Extract<ReviewItem, { kind: 'batch' }> }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const d = item.detail;
  const children = d.children ?? [];
  const needsReview = children.filter((c) => c.status === 'needs_review').length;
  return (
    <>
      <Panel>
        <div className="text-foreground text-sm text-pretty">{d.note}</div>
      </Panel>
      <div>
        <SectionLabel>
          {children.length} {tI18nComplete.raw('texte97caf2c8a6f')} {needsReview}{' '}
          {tI18nComplete.raw('text967458798444')}
        </SectionLabel>
        <ul className="bg-popover divide-border max-h-72 divide-y overflow-y-auto rounded-lg border">
          {children.map((c) => (
            <li key={c.id} className="flex items-center gap-2.5 px-4 py-2">
              {c.status === 'done' ? (
                <CheckCircleSolid weight="fill" className="text-kortix-green size-4 shrink-0" />
              ) : (
                <Eye className="text-kortix-yellow size-4 shrink-0" />
              )}
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{c.title}</span>
              {c.status === 'needs_review' && (
                <Badge variant="warning">
                  {tI18nComplete.raw('texta0de5719f595')}
                </Badge>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

// ── actions ─────────────────────────────────────────────────────────────────
/** Optional free-text feedback returned to the agent when asking for changes. */
function FeedbackComposer({
  onCancel,
  onSend,
}: {
  onCancel: () => void;
  onSend: (text: string) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className="bg-popover space-y-2 rounded-lg border px-4 py-3">
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            onSend(text.trim());
          }
        }}
        rows={3}
        aria-label={tI18nComplete.raw('text2534e74d5120')}
        placeholder={tI18nComplete.raw('text2534e74d5120')}
        className="placeholder:text-muted-foreground w-full resize-none bg-transparent text-sm outline-none"
      />
      <div className="flex items-center justify-end gap-2">
        <span className="text-muted-foreground mr-auto text-xs">
          <Kbd>⌘</Kbd>
          <Kbd>↵</Kbd> {tI18nComplete.raw('text1044b2d7aa48')}
        </span>
        <Button variant="outline" onClick={onCancel}>
          {tI18nComplete.raw('text19766ed6ccb2')}
        </Button>
        <Button onClick={() => onSend(text.trim())}>
          {tI18nComplete.raw('text77a860cbc585')}
        </Button>
      </div>
    </div>
  );
}

/** The header's right-hand group: what you can do to this item right now. */
function ActionBar({
  item,
  actions,
  onBack,
  conflicts,
  behindBase = false,
  checkingConflicts = false,
  nothingToMerge,
  composing,
  setComposing,
  replyAvailable = false,
  dismiss,
  revert,
  onMerge,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onBack: () => void;
  conflicts: string[];
  behindBase?: boolean;
  checkingConflicts?: boolean;
  /** A change's Merge: the pane's own path, which asks first on high risk. */
  onMerge?: () => void;
  /** The change is already in its base: a merge would be refused. */
  nothingToMerge: boolean;
  composing: boolean;
  setComposing: (v: boolean) => void;
  /** The docked composer asks for changes: no separate button for it. */
  replyAvailable?: boolean;
  /** The Dismiss question's open state, shared with the `d` key. */
  dismiss?: { open: boolean; setOpen: (open: boolean) => void };
  /** A merged change request's Revert, for a viewer who may merge. */
  revert?: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // Decisions and native approvals decide inside their body, with their own session link.
  if (item.kind === 'decision' || item.kind === 'approval') {
    return item.status === 'needs_you' ? null : (
      <span className="text-muted-foreground text-xs">
        {reviewStatusLabel(item.status, tI18nComplete)} · {formatItemAgeLong(item.createdAt)}
      </span>
    );
  }
  // The session that produced this item is where its reasoning lives. A
  // change keeps it, with Dismiss, in its ⋯ menu.
  const openSession =
    item.kind !== 'change' && item.sessionId && actions.openSession ? (
      <Button
        variant="ghost"
        onClick={() => actions.openSession?.(item.sessionId as string)}
      >
        {tI18nComplete.raw('textb205bb47f81a')}
      </Button>
    ) : null;
  const overflow = item.kind === 'change' ? <ChangeOverflowMenu item={item} actions={actions} /> : null;
  if (item.status !== 'needs_you') {
    // A change names its state in the body's property row.
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {item.kind === 'change' ? null : (
          <span className="text-muted-foreground text-xs">
            {reviewStatusLabel(item.status, tI18nComplete)} · {formatItemAgeLong(item.createdAt)}
          </span>
        )}
        {openSession}
        {overflow}
        {revert}
      </div>
    );
  }

  // change · output · batch. Each control shows only for a verdict the viewer
  // may give (KRTX-1720). One primary (Merge), one secondary (Ask for
  // changes); the rest of a change sits in its ⋯ menu. The conflict fix
  // stands in for Merge, so it follows the same verdict.
  const secondaryLabel = item.secondaryAction;
  const hasConflicts = item.kind === 'change' && conflicts.length > 0;
  const showPrimary = actions.allows(item, 'approve');
  const updatingBranch =
    item.kind === 'change' && Boolean(item.detail.crId && actions.updatingBranchCrId === item.detail.crId);
  const showUpdateBranch =
    item.kind === 'change' &&
    Boolean(item.detail.crId && actions.updateBranch) &&
    showPrimary &&
    !checkingConflicts &&
    (behindBase || hasConflicts);

  // A suggestion (a held config change) is rejected at once: no agent session takes a note back.
  const suggestion = isSuggestionItem(item);
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {openSession}
      {overflow}
      {secondaryLabel && suggestion && actions.allows(item, 'reject') ? (
        <Button
          variant="ghost"
          onClick={() => {
            actions.resolve(item.id, 'rejected', `${secondaryLabel} · done`);
            onBack();
          }}
        >
          {secondaryLabel}
        </Button>
      ) : null}
      {secondaryLabel && !suggestion && !composing && !replyAvailable && actions.allows(item, 'changes') && (
        <Button variant="secondary" onClick={() => setComposing(true)}>
          {secondaryLabel}
        </Button>
      )}
      {showUpdateBranch && item.kind === 'change' ? (
        <Button
          variant="outline"
          size="sm"
          disabled={updatingBranch || actions.recoveringCrId === item.detail.crId}
          onClick={() => actions.updateBranch?.(item)}
        >
          {updatingBranch ? <Loading className="size-3.5 shrink-0" /> : null}
          {updatingBranch ? 'Updating branch…' : 'Update branch'}
        </Button>
      ) : null}
      {!showPrimary ? null : hasConflicts && item.kind === 'change' ? (
        <Button
          disabled={actions.recoveringCrId === item.detail.crId || updatingBranch}
          onClick={() => {
            if (actions.recoverChange) {
              actions.recoverChange(item, conflicts);
            } else {
              actions.resolve(item.id, 'waiting', tI18nComplete.raw('text92bb0a437a39'));
              onBack();
            }
          }}
        >
          {actions.recoveringCrId === item.detail.crId ? (
            <SessionDotMatrix size={14} sessionId={item.sessionId ?? undefined} className="shrink-0" />
          ) : (
            <SparklesSolid weight="fill" className="size-3.5 shrink-0" />
          )}
          {tI18nComplete.raw('text30afafe4c16e')}
        </Button>
      ) : (
        <Button
          // Ready to merge reads as the action. Only high risk keeps the brake.
          // The conflict check does not hold Merge: the server checks again and
          // a conflict comes back as "Solve with agent" (latency, not safety).
          variant={item.risk === 'high' ? 'destructive' : 'default'}
          disabled={nothingToMerge || checkingConflicts || updatingBranch}
          aria-keyshortcuts={item.kind === 'change' ? 'M' : undefined}
          onClick={() => {
            if (onMerge) {
              onMerge();
              return;
            }
            actions.resolve(item.id, 'approved', `${item.primaryAction} · done`);
            onBack();
          }}
        >
          {item.primaryAction}
          {item.kind === 'change' ? (
            <KeyCap className="bg-background/20 text-current">M</KeyCap>
          ) : null}
        </Button>
      )}
    </div>
  );
}

/**
 * A change's quiet actions, in the bar's ⋯ menu: open what it points at
 * (its session, its preview), then copy what people share (a link to this
 * change, its branch). Verdicts and Dismiss live in the action pill.
 */
function ChangeOverflowMenu({
  item,
  actions,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  actions: ReviewActions;
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const sessionId = item.sessionId;
  const canOpen = Boolean(sessionId && actions.openSession);
  const previewUrl = httpUrl(item.detail.previewUrl);
  // A git branch to copy; a person's suggestion (`held:…`) has none.
  const branch =
    item.detail.advanced.headRef && !isSuggestionRef(item.detail.advanced.headRef)
      ? item.detail.advanced.headRef
      : null;
  const copy = (text: string, done: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => successToast(done))
      .catch(() => errorToast(tOutcome('copyFailed')));
  // This change on the Review page: the page reads `?id=` and opens it.
  const link = () => {
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('id', item.id);
    return url.toString();
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={tOutcome('moreActions')}
          data-testid="change-overflow"
          className="text-muted-foreground hover:text-foreground"
        >
          <DotsThree weight="bold" className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {canOpen ? (
          <DropdownMenuItem data-testid="change-open-session" onSelect={() => actions.openSession?.(sessionId as string)}>
            <ArrowUpRight className="text-muted-foreground size-4 shrink-0" />
            {tOutcome('openSession')}
          </DropdownMenuItem>
        ) : null}
        {previewUrl ? (
          <DropdownMenuItem
            data-testid="change-open-preview"
            onSelect={() => window.open(previewUrl, '_blank', 'noopener,noreferrer')}
          >
            <Eye className="text-muted-foreground size-4 shrink-0" />
            {tOutcome('openPreview')}
          </DropdownMenuItem>
        ) : null}
        {canOpen || previewUrl ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem data-testid="change-copy-link" onSelect={() => copy(link(), tOutcome('linkCopied'))}>
          <LinkSimple className="text-muted-foreground size-4 shrink-0" />
          {tOutcome('copyLink')}
        </DropdownMenuItem>
        {branch ? (
          <DropdownMenuItem
            data-testid="change-copy-branch"
            className="items-start"
            onSelect={() => copy(branch, tOutcome('branchCopied'))}
          >
            <Copy className="text-muted-foreground mt-0.5 size-4 shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col">
              {tOutcome('copyBranch')}
              <span className="text-muted-foreground truncate text-xs" title={branch}>
                {branch}
              </span>
            </span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Dismiss, in the action pill: an eye-slash button. Where the change takes a
 * reason, it opens the reason popover (the `d` key opens the same); else it
 * dismisses at once. The inbox's toast offers Undo.
 */
function DismissButton({
  item,
  actions,
  onDone,
  dismiss,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  actions: ReviewActions;
  onDone: () => void;
  dismiss: { open: boolean; setOpen: (open: boolean) => void };
}) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const asks = Boolean(actions.dismissChange);
  const button = (
    <Button
      variant="ghost"
      size="icon"
      data-testid="change-dismiss"
      aria-label={tOutcome('dismiss')}
      aria-keyshortcuts="D"
      onClick={() => {
        if (asks) {
          dismiss.setOpen(true);
          return;
        }
        actions.resolve(item.id, 'dismissed');
        onDone();
      }}
      className="text-muted-foreground hover:text-foreground"
    >
      <EyeSlash className="size-4" />
    </Button>
  );
  const withHint = (
    <Hint label={tOutcome('dismissHint')} side="top">
      {button}
    </Hint>
  );
  if (!asks) return withHint;
  return (
    <DismissReasonPopover
      open={dismiss.open}
      onOpenChange={dismiss.setOpen}
      returnFocus={() => document.querySelector<HTMLElement>('[data-testid="change-dismiss"]')?.focus()}
      onDismiss={(input) => {
        dismiss.setOpen(false);
        actions.dismissChange?.(item, input);
        onDone();
      }}
    >
      <span className="inline-flex">{withHint}</span>
    </DismissReasonPopover>
  );
}

/**
 * The counts (`3 files +38 −2`), or a suggestion's facts: the tail of the
 * property row. The branch is in the pane's ⋯ menu (Copy branch name). The live diff query is
 * shared with the body (same key), so this costs no extra request.
 */
function ChangeMeta({ item }: { item: Extract<ReviewItem, { kind: 'change' }> }) {
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const adv = item.detail.advanced;
  const diff = useChangeRequestDiff(item.detail.crId ?? null);
  const files = diff.data?.files_changed ?? item.detail.filesChanged ?? adv.files.length;
  const additions = diff.data?.additions ?? adv.additions;
  const deletions = diff.data?.deletions ?? adv.deletions;
  // The refs live in the pane's ⋯ menu (Copy branch name): only a suggestion's facts show here.
  const suggestion = Boolean(adv.headRef) && isSuggestionRef(adv.headRef);
  const hasCounts = files > 0 || additions > 0 || deletions > 0;
  if (!suggestion && !hasCounts) return null;
  return (
    <>
      {/* A suggestion has no git refs to show (`held:person`): who wrote it and what accepting it needs. */}
      {suggestion && item.detail.crId ? <SuggestionFacts crId={item.detail.crId} /> : null}
      {hasCounts ? (
        <span data-testid="change-counts" className={cn(PROPERTY, 'tabular-nums')}>
          {files > 0 ? <span>{tRisk('files', { count: files })}</span> : null}
          <DiffStat additions={additions} deletions={deletions} />
        </span>
      ) : null}
    </>
  );
}

/**
 * The full time of an instant in the reader's locale and time zone:
 * "1 Dec 2026, 14:02 UTC+5:30". Null for a value that is not a date.
 */
export function formatFullTimestamp(iso: string, locale?: string, timeZone?: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  // Date and time apart, joined by a comma: one combined format puts "at"
  // between them in some engines.
  const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(date);
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
    timeZone,
  })
    .format(date)
    .replace(/\bGMT(?=[+-]|$)/, 'UTC');
  return `${day}, ${time}`;
}

/** A status the pane names: open, merged, merge undone, dismissed. */
type ChangeStatusGlyph = 'open' | 'merged' | 'undone' | 'dismissed';

/**
 * The status as one 14 px glyph. Open: a thin blue ring. Merged: a green disc
 * with a check. Dismissed: a muted disc with an x. Merge undone: a muted disc
 * with a curved arrow back.
 */
/** The status badge's fill: open blue, merged green (as the list's merge glyph), closed and undone neutral. */
const STATUS_BADGE_TONE: Record<ChangeStatusGlyph | 'other', string> = {
  open: 'bg-kortix-blue/12 text-foreground',
  merged: 'bg-kortix-green/12 text-foreground',
  dismissed: 'bg-muted text-muted-foreground',
  undone: 'bg-muted text-muted-foreground',
  other: 'bg-muted text-muted-foreground',
};

function StatusGlyph({ status }: { status: ChangeStatusGlyph }) {
  if (status === 'open') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden className="text-kortix-blue size-3.5 shrink-0">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="8" cy="8" r="2" fill="currentColor" />
      </svg>
    );
  }
  const tone = status === 'merged' ? 'text-kortix-green' : 'text-muted-foreground';
  const mark =
    status === 'merged'
      ? 'M5.25 8.25 7.1 10 10.75 6.25'
      : status === 'dismissed'
        ? 'M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5'
        : 'M6.5 5 4.75 6.75 6.5 8.5M4.75 6.75h4a2.25 2.25 0 0 1 0 4.5H7';
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('size-3.5 shrink-0', tone)}>
      <circle cx="8" cy="8" r="7" fill="currentColor" />
      <path
        d={mark}
        fill="none"
        stroke="var(--background)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A change's one property row under its title: status, risk and time (each
 * an icon and a word, muted, no border), the refs and the counts, then how a
 * merge landed when it says more than "Merged". The time shows the full
 * timestamp on hover.
 */
function ChangeProperties({
  item,
  mergeLine,
  onSetRisk,
  conflicted = false,
}: {
  item: Extract<ReviewItem, { kind: 'change' }>;
  mergeLine: string | null;
  onSetRisk?: (level: SettableRisk) => void;
  /** An open change that conflicts with its base: the badge says so, in orange. */
  conflicted?: boolean;
}) {
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tChange = useTranslations('sessionUi.changeRequest');
  const undone = item.status === 'approved' && !!item.detail.revertedAt;
  const glyph: ChangeStatusGlyph | null =
    item.status === 'needs_you'
      ? 'open'
      : undone
        ? 'undone'
        : item.status === 'approved'
          ? 'merged'
          : item.status === 'dismissed'
            ? 'dismissed'
            : null;
  const label =
    glyph === 'open'
      ? tOutcome('status.open')
      : glyph === 'undone'
        ? tChange('reverted')
        : glyph === 'merged'
          ? tOutcome('status.merged')
          : glyph === 'dismissed'
            ? tOutcome('status.dismissed')
            : reviewStatusLabel(item.status, tI18nComplete);
  const fallback = ROW_STATUS_GLYPH[item.status];
  return (
    <div data-pane-part="properties" className="flex flex-wrap items-center gap-x-4 gap-y-2">
      {/* The status is the one badge in the row: a tint of its colour with a
          1px inset edge, flat (a read-only state, not a control). */}
      <span
        data-testid="change-status"
        data-status={conflicted && glyph === 'open' ? 'conflict' : (glyph ?? item.status)}
        className={cn(
          'inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium shadow-[inset_0_0_0_1px_var(--border)]',
          conflicted && glyph === 'open'
            ? 'bg-kortix-orange/10 text-kortix-orange'
            : STATUS_BADGE_TONE[glyph ?? 'other'],
        )}
      >
        {conflicted && glyph === 'open' ? (
          <WarningCircle aria-hidden className="size-3.5 shrink-0" />
        ) : glyph ? (
          <StatusGlyph status={glyph} />
        ) : (
          <fallback.icon className={cn('size-3.5 shrink-0', fallback.className)} />
        )}
        {conflicted && glyph === 'open' ? tPage('conflict') : label}
      </span>
      <RiskMenu item={item} onSetRisk={onSetRisk} />
      <ChangeMeta item={item} />
    </div>
  );
}

/** The plain-language body for the item's kind: the page's and the modal's. */
function KindBody({
  item,
  actions,
  onClose,
  conflicts,
  conflictingKeys,
  previewFailed,
  onRetryPreview,
  talk,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onClose: () => void;
  conflicts: string[];
  conflictingKeys?: string[];
  previewFailed?: boolean;
  onRetryPreview?: () => void;
  talk?: ChangeTalk;
}) {
  switch (item.kind) {
    case 'change':
      return (
        <ChangeBody
          item={item}
          actions={actions}
          conflicts={conflicts}
          conflictingKeys={conflictingKeys}
          previewFailed={previewFailed}
          onRetryPreview={onRetryPreview}
          nothingToMerge={false}
          mergeLine={null}
          talk={talk}
        />
      );
    case 'approval':
      return <ApprovalBody item={item} actions={actions} onResolved={onClose} />;
    case 'output':
      return <OutputBody item={item} />;
    case 'decision':
      return <DecisionBody item={item} actions={actions} onClose={onClose} />;
    case 'batch':
      return <BatchBody item={item} />;
  }
}

/** "Ask for changes" with an optional note, sent back to the agent. */
function ChangesComposer({
  item,
  actions,
  onCancel,
  onSent,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onCancel: () => void;
  onSent: () => void;
}) {
  return (
    <FeedbackComposer
      onCancel={onCancel}
      onSend={(text) => {
        actions.resolve(
          item.id,
          'changes_requested',
          text ? `Sent to the agent: “${text}”` : `${item.secondaryAction} — sent to the agent`,
          text || undefined,
        );
        onSent();
      }}
    />
  );
}

/**
 * Leaves the open item. On a narrow inbox it is Back to the list; with both
 * panes it is Close, which brings the empty pane (and the asks deck) back.
 * `part` renders one of the two where a toolbar places them apart.
 */
export function ClosePaneButton({
  onClick,
  part = 'both',
}: {
  onClick: () => void;
  part?: 'back' | 'close' | 'both';
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      {part !== 'close' ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={onClick}
          aria-label={tI18nComplete.raw('text76900f1bfd16')}
          className="text-muted-foreground -ml-1.5 @3xl/inbox:hidden"
        >
          <ArrowLeft className="size-4" />
        </Button>
      ) : null}
      {part !== 'back' ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={onClick}
          aria-label={tI18nComplete.raw('text7d9eb7acb13e')}
          className="text-muted-foreground -mr-1.5 hidden @3xl/inbox:inline-flex"
        >
          <X className="size-4" />
        </Button>
      ) : null}
    </>
  );
}

/** The Review page's top bar: where you are on the left, the item's controls on the right. */
export const REVIEW_BAR =
  'border-border bg-background sticky top-0 z-10 flex h-12 shrink-0 items-center gap-1 border-b px-3';

/** "Review / <view> / #145 Title": the trail of the open item. */
export function ReviewCrumb({
  viewMenu,
  number,
  title,
}: {
  viewMenu?: React.ReactNode;
  number?: number | null;
  title?: string;
}) {
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const slash = (
    <span aria-hidden className="text-muted-foreground/60 shrink-0">
      /
    </span>
  );
  return (
    <nav
      data-testid="pane-crumb"
      aria-label={tPage('breadcrumb')}
      className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-sm"
    >
      <span className="text-muted-foreground shrink-0">{tPage('review')}</span>
      {viewMenu ? (
        <>
          {slash}
          {viewMenu}
        </>
      ) : null}
      {title ? (
        <>
          {slash}
          {number != null ? (
            <span className="text-muted-foreground shrink-0 tabular-nums">#{number}</span>
          ) : null}
          <span className="text-foreground min-w-0 truncate" title={title}>
            {title}
          </span>
        </>
      ) : null}
    </nav>
  );
}

/**
 * One review item in the inbox's detail pane. A sticky toolbar names the kind
 * and state and holds the verdicts; below it the title, the facts, the body
 * and (for a change) the file diffs. Every kind but a connector call renders
 * here; a connector call renders `ApprovalDecisionPane`.
 *
 * `onBack` returns to the list on a narrow inbox (the Back button shows only
 * below the two-pane width). `onResolved` runs after a verdict: the inbox
 * moves on to the next row.
 */
export function ReviewDetail({
  item,
  actions,
  onBack,
  onResolved,
  paneRef,
  onPrev,
  onNext,
  stepper = true,
  viewMenu,
  tools,
  lead,
  barTarget,
  closable = true,
}: {
  item: ReviewItem;
  actions: ReviewActions;
  onBack: () => void;
  onResolved: () => void;
  /** The view switcher between "Review" and the item in the breadcrumb (the Review page). */
  viewMenu?: React.ReactNode;
  /** False on the Review page, where an item is always open: no back or close. */
  closable?: boolean;
  /** Page tools at the bar's right end, before ↑ ↓ and set off by a divider (the Review filter). */
  tools?: React.ReactNode;
  /** A control at the bar's start, before the breadcrumb (the Review page's list toggle). */
  lead?: React.ReactNode;
  /** Where the bar renders instead of the top of the item: the Review page's
   *  full-width bar row, above the resizable list split. */
  barTarget?: HTMLElement | null;
  /** The inbox's keys (`a`, `e`, `d`, `1`–`3`) act on the open pane through this. */
  paneRef?: React.Ref<PaneHandle>;
  /** Open the item above or below in the list. Absent: the arrow is disabled. */
  onPrev?: () => void;
  onNext?: () => void;
  /** False: no ↑ ↓ in the bar (an item opened from the cards returns to the deck). */
  stepper?: boolean;
}) {
  const composerProjectId = useProjectContext()?.projectId ?? '';
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tV2 = useTranslations('hardcodedUi.reviewV2');
  const crId = item.kind === 'change' ? (item.detail.crId ?? null) : null;
  // A settled change has nothing left to preview: its merge state is final.
  const shouldPreview = Boolean(crId) && item.status === 'needs_you';
  const mergePreview = useChangeRequestMergePreview(crId, shouldPreview);
  // Shared with `ChangeFacts` and `ChangeFiles` (same query key, zero extra requests).
  const diff = useChangeRequestDiff(crId);
  // The request itself: the review item does not carry auto-merge or revert.
  const record = useChangeRequest(crId).data?.change_request ?? null;
  const [composing, setComposing] = useState(false);

  // When the diff has already resolved and proves base is an ancestor of head
  // (`merge_base === base_sha && base_sha !== head_sha`), the CR is a clean
  // fast-forward with zero conflicts — no need to keep the button blocked on
  // `Checking…` if `merge-preview` is still in flight or transiently errored.
  const diffProvesFastForward = Boolean(
    !mergePreview.data &&
      diff.data?.base_sha &&
      diff.data?.head_sha &&
      diff.data?.merge_base &&
      diff.data.merge_base === diff.data.base_sha &&
      diff.data.base_sha !== diff.data.head_sha,
  );
  const checkingConflicts = shouldPreview && mergePreview.isLoading && !diffProvesFastForward;
  const previewFailed =
    shouldPreview && Boolean(mergePreview.isError) && !mergePreview.data && !diffProvesFastForward;

  const previewHasConflicts = Boolean(
    mergePreview.data && !mergePreview.data.is_up_to_date && !mergePreview.data.can_merge,
  );
  const behindBase = Boolean(
    mergePreview.data && !mergePreview.data.is_up_to_date && !mergePreview.data.can_fast_forward,
  );
  const conflicts =
    item.kind === 'change'
      ? crId
        ? previewHasConflicts
          ? (mergePreview.data?.conflicts ?? [])
          : []
        : (item.detail.conflicts ?? [])
      : [];
  const conflictingKeys =
    item.kind === 'change' && previewHasConflicts
      ? ((mergePreview.data as { conflicting_keys?: string[] } | undefined)?.conflicting_keys ?? [])
      : [];
  const tile = ROW_TILE[item.kind];
  const number = item.kind === 'change' ? item.detail.number : undefined;
  // Mounted for every merged request, so a refused revert's dialog stays
  // when the read after it turns `canRevert` false (another person reverted it).
  const revert =
    record?.status === 'merged' ? (
      <ChangeRequestRevertButton
        cr={record}
        canRevert={canRevertChangeRequest(record, actions.allows(item, 'approve'))}
      />
    ) : null;
  const secondaryLabel = item.secondaryAction;
  // Once the request is read, its own outcome (`changeRequestOutcome`) says
  // what auto-merge is doing (Checking) or how it was merged (Reverted, Merged
  // automatically), as on the request's own cards. Before that, the item's revert.
  const mergedOutcome = record ? changeRequestOutcome(record) : null;
  const merged =
    item.kind !== 'change'
      ? null
      : mergedOutcome?.kind === 'checking'
        ? tChange('checking')
        : item.status !== 'approved'
          ? null
          : mergedOutcome?.kind === 'reverted'
            ? tChange('reverted')
            : mergedOutcome?.kind === 'merged' && mergedOutcome.auto
              ? tChange('mergedAutomatically')
              : mergedOutcome
                ? null
                : mergeNote(item.detail, (key, values) => tChange(key as never, values as never));

  const change = item.kind === 'change' ? item : null;

  // ── Review v2: reply, choices, risk, Dismiss with a reason ──
  // The server answered 409 CR_NO_SESSION: the change has no session to reply to.
  const [noSession, setNoSession] = useState(false);
  const [sent, setSent] = useState(false);
  const [composerRequest, setComposerRequest] = useState<{ mode: ChangeRequestReplyMode; seq: number } | null>(null);
  // The level picked in the risk menu, shown before the server answers.
  const [pendingRisk, setPendingRisk] = useState<SettableRisk | null>(null);
  const [dismissOpen, setDismissOpen] = useState(false);
  // The pill grew into the chat input.
  const [replying, setReplying] = useState(false);
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const replyAvailable = Boolean(change && actions.reply && canReplyOn(item) && !noSession);
  const canAskChanges = Boolean(change && actions.allows(item, 'changes'));
  const choices = changeChoices(item);
  const nothingToMerge = Boolean(crId) && mergePreview.data?.is_up_to_date === true;

  const sendReply = useCallback(
    async (mode: ChangeRequestReplyMode, text: string, anchors?: ChangeRequestReplyAnchor[]) => {
      if (!change || !actions.reply) throw new Error('No reply path');
      // Optimistic: the sent line shows on the click frame.
      setSent(true);
      try {
        await actions.reply(change, {
          mode,
          text,
          ...(anchors && anchors.length > 0 ? { anchors } : {}),
          client_message_id: `review-${globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)}`,
        });
        setSent(true);
      } catch (error) {
        setSent(false);
        const { code } = readMergeError(error);
        if (code === 'CR_NO_SESSION') {
          setNoSession(true);
          infoToast(tV2('composer.noSession'));
        } else if (code === 'CR_NOT_OPEN') {
          infoToast(tV2('composer.notOpen'));
        } else {
          errorToast(tV2('composer.failed'));
        }
        throw error;
      }
    },
    [change, actions, tV2],
  );

  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  // High risk asks first; low and medium risk merge at once and keep Undo.
  const [confirmMerge, setConfirmMerge] = useState(false);
  const runMerge = () => {
    actions.resolve(item.id, 'approved', `${item.primaryAction} · done`);
    onResolved();
  };
  const merge = () => {
    if (!actions.allows(item, 'approve') || nothingToMerge || conflicts.length > 0) return false;
    // The server's rating counts until a lower level the person picked is accepted.
    if (mergeNeedsConfirm(item) || (shownChange && mergeNeedsConfirm(shownChange))) {
      setConfirmMerge(true);
      return true;
    }
    runMerge();
    return true;
  };

  const choose = (index: number) => {
    const choice = choices[index];
    if (!choice) return;
    if (isMergeChoice(choice.label)) {
      if (!merge()) infoToast(tV2('choices.cannotMerge'));
      return;
    }
    if (replyAvailable && canAskChanges) {
      void sendReply('changes', choice.label).catch(() => undefined);
      return;
    }
    if (!canAskChanges) return;
    // No session to reply to: the old Ask for changes carries the choice.
    actions.resolve(item.id, 'changes_requested', tV2('choices.sentFallback'), choice.label);
    onResolved();
  };

  const setRisk =
    change && actions.setRisk && change.status === 'needs_you' && actions.allows(change, 'approve')
      ? (level: SettableRisk) => {
          // Optimistic: the chip shows the new level now; a refusal puts the old one back.
          setPendingRisk(level);
          void Promise.resolve(actions.setRisk?.(change, level)).then(
            // The refetched item carries the level from here on.
            () => setPendingRisk(null),
            (error: unknown) => {
              setPendingRisk(null);
              const { code, data } = readMergeError(error);
              if (code === 'CR_RISK_OVERRIDE_REFUSED') infoToast(tV2(riskRefusalKey(data.reason)));
              else if (code === 'CR_HEAD_MOVED') infoToast(tV2('riskRefused.headMoved'));
              else errorToast(tV2('riskRefused.generic'));
            },
          );
        }
      : undefined;
  const shownChange: typeof change =
    change && pendingRisk
      ? {
          ...change,
          risk: pendingRisk,
          detail: {
            ...change.detail,
            riskOverride: { ...change.detail.riskOverride, level: pendingRisk },
          },
        }
      : change;

  const confirmChange = shownChange ?? change;
  const confirmReason = confirmChange
    ? riskReasonLines(confirmChange.detail, (key, values) => tRisk(key as never, values as never))[0]
    : undefined;
  // Not rated yet (no reasons from the server, no level set by a person): say so, not a level.
  // The server's rating, as the gate reads it: a level picked but not yet saved does not hide it.
  const confirmUnrated = change ? isUnrated(change) : false;

  // The inbox's keys, called from its keydown handler.
  const requestSeq = useRef(0);
  useImperativeHandle(paneRef, () => ({
    compose: (mode) => {
      if (!replyAvailable) return;
      requestSeq.current += 1;
      setComposerRequest({ mode, seq: requestSeq.current });
      setReplying(true);
    },
    dismiss: () => setDismissOpen(true),
    choose,
    merge,
  }));

  const talk: ChangeTalk | undefined = change
    ? {
        choices,
        onChoose: choose,
        canComment: replyAvailable && canAskChanges,
        sendComments: (anchors) =>
          sendReply('changes', tV2('comments.requestText', { count: anchors.length }), anchors),
      }
    : undefined;

  const recovering = Boolean(change?.detail.crId && actions.recoveringCrId === change.detail.crId);
  const fixConflicts = () => {
    if (!change) return;
    if (actions.recoverChange) {
      actions.recoverChange(change, conflicts);
    } else {
      actions.resolve(change.id, 'waiting', tI18nComplete.raw('text92bb0a437a39'));
      onResolved();
    }
  };
  const openReply = () => {
    requestSeq.current += 1;
    setComposerRequest({ mode: 'ask', seq: requestSeq.current });
    setReplying(true);
  };
  // The change's one verb, written for its state.
  const primary: PillPrimary | null = !change
    ? null
    : change.status === 'needs_you'
      ? !actions.allows(change, 'approve')
        ? null
        : conflicts.length > 0
          ? {
              label: tPage('fixConflicts'),
              onClick: fixConflicts,
              loading: recovering,
              tone: 'warning',
              session: { id: change.sessionId },
            }
          : nothingToMerge
            ? actions.allows(change, 'dismiss')
              ? {
                  label: tPage('closeIt'),
                  onClick: () => {
                    actions.resolve(change.id, 'dismissed');
                    onResolved();
                  },
                }
              : null
            : {
                label: tPage('mergeIt'),
                onClick: () => void merge(),
                keyshortcuts: 'M',
              }
      : (change.status === 'waiting' || change.status === 'changes_requested') &&
          change.sessionId &&
          actions.openSession
        ? {
            label: tPage('openSession'),
            onClick: () => actions.openSession?.(change.sessionId as string),
          }
        : null;
  const canDismiss = Boolean(change && change.status === 'needs_you' && actions.allows(change, 'dismiss'));

  const bar = (
        <header className={REVIEW_BAR}>
          {/* The Review page has no other header: the sidebar opener lives here.
              It draws nothing while the sidebar is open. */}
          {!closable || barTarget ? <SidebarToggle /> : null}
          {closable ? <ClosePaneButton onClick={onBack} part="back" /> : null}
          {lead}
          <ReviewCrumb viewMenu={viewMenu} number={number} title={item.title} />
          <div className="flex shrink-0 items-center gap-0.5">
            {tools ? (
              <>
                {tools}
                <span aria-hidden className="bg-border mx-1 h-4 w-px" />
              </>
            ) : null}
            {stepper ? (
              <>
                <Hint label={tPage('previous')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={tPage('previous')}
                    aria-keyshortcuts="K"
                    disabled={!onPrev}
                    onClick={onPrev}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <CaretUp className="size-4" />
                  </Button>
                </Hint>
                <Hint label={tPage('next')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={tPage('next')}
                    aria-keyshortcuts="J"
                    disabled={!onNext}
                    onClick={onNext}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <CaretDown className="size-4" />
                  </Button>
                </Hint>
              </>
            ) : null}
            {change ? (
              <ChangeOverflowMenu item={change} actions={actions} />
            ) : (
              <ActionBar
                item={item}
                actions={actions}
                onBack={onResolved}
                conflicts={conflicts}
                nothingToMerge={nothingToMerge}
                composing={composing}
                setComposing={setComposing}
                replyAvailable={false}
                revert={revert}
              />
            )}
            {closable ? (
              <>
                <span aria-hidden className="bg-border mx-1 hidden h-4 w-px @3xl/inbox:block" />
                <ClosePaneButton onClick={onBack} part="close" />
              </>
            ) : null}
          </div>
        </header>
  );

  return (
    <article className="flex min-h-full w-full flex-col">
      {/* The bar: back, where this is, then previous / next and the quiet
          actions. Verdicts live in the pill at the bottom. */}
      {barTarget ? createPortal(bar, barTarget) : bar}

      <div className="mx-auto w-full max-w-2xl px-6 pt-8 pb-12">
        <div className="space-y-3">
          <h1 className="text-foreground text-xl font-medium tracking-tight text-balance wrap-anywhere">
            {item.title}
          </h1>
          {change ? (
            <ChangeProperties item={shownChange ?? change} mergeLine={merged} onSetRisk={setRisk} conflicted={conflicts.length > 0} />
          ) : (
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
              <AgentMark slug={item.agent} hint={false} />
              <span className="text-foreground font-medium">{item.agent}</span>
              <span>{formatItemAgeLong(item.createdAt)}</span>
            </div>
          )}
        </div>

        <div className="mt-8 space-y-6">
          {composing && secondaryLabel && item.kind !== 'approval' && (
            <ChangesComposer
              item={item}
              actions={actions}
              onCancel={() => setComposing(false)}
              onSent={onResolved}
            />
          )}
          {change ? (
            <>
              {record ? <ChangeRequestOutcomeNote cr={record} /> : null}
              <ChangeBody
                item={change}
                actions={actions}
                conflicts={conflicts}
                conflictingKeys={conflictingKeys}
                previewFailed={previewFailed}
                onRetryPreview={() => void mergePreview.refetch?.()}
                nothingToMerge={nothingToMerge}
                mergeLine={change.detail.revertedAt ? null : merged}
                talk={talk}
              />
            </>
          ) : (
            <div className="space-y-4">
              <KindBody item={item} actions={actions} onClose={onResolved} conflicts={conflicts} />
            </div>
          )}
        </div>
      </div>

      {change ? (
        <ReviewActionPill
          primary={primary}
          onReply={replyAvailable ? openReply : undefined}
          dismiss={
            canDismiss ? (
              <DismissButton
                item={change}
                actions={actions}
                onDone={onResolved}
                dismiss={{ open: dismissOpen, setOpen: setDismissOpen }}
              />
            ) : null
          }
          extra={revert}
          tray={
            change.status === 'needs_you' && choices.length > 0 ? (
              <ReviewChoices choices={choices} onChoose={choose} />
            ) : undefined
          }
          onPrev={onPrev}
          onNext={onNext}
          replying={replying && replyAvailable}
          composer={
            replyAvailable ? (
              <ReviewComposer
                projectId={composerProjectId}
                sessionId={change.sessionId ?? null}
                draftScope={`review:${change.id}`}
                canAskChanges={canAskChanges}
                onSend={(mode, text) => sendReply(mode, text)}
                onOpenSession={
                  change.sessionId && actions.openSession
                    ? () => actions.openSession?.(change.sessionId as string)
                    : undefined
                }
                request={composerRequest}
                sent={sent}
                onTyping={() => setSent(false)}
                onCollapse={() => setReplying(false)}
                collapseLabel={tPage('collapseReply')}
              />
            ) : null
          }
        />
      ) : null}

      {confirmChange ? (
        <ConfirmDialog
          open={confirmMerge}
          onOpenChange={setConfirmMerge}
          title={
            confirmChange.detail.number != null
              ? tV2('mergeConfirm.title', {
                  number: confirmChange.detail.number,
                })
              : tV2('mergeConfirm.titleNoNumber')
          }
          description={
            confirmUnrated
              ? tRisk('notRated')
              : confirmReason
                ? tV2('mergeConfirm.high', { reason: confirmReason })
                : tV2('mergeConfirm.highNoReason')
          }
          confirmLabel={tV2('mergeConfirm.merge')}
          cancelLabel={tV2('mergeConfirm.cancel')}
          onConfirm={() => {
            setConfirmMerge(false);
            runMerge();
          }}
        />
      ) : null}
    </article>
  );
}
