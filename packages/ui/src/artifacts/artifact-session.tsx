'use client';

import { getPublicArtifact, type ArtifactDetail, type ArtifactKind } from '@kortix/sdk';
import { useArtifact } from '@kortix/sdk/react';
import { ArrowSquareOutIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useLocalizedUiCatalog } from '../i18n/ui-catalog/use-localized-ui-catalog';
import { Button } from '../primitives/button';
import Hint from '../primitives/hint';
import { KIND_GLYPH, artifactKindOf } from '../primitives/kind-glyphs';
import { cn } from '../lib/utils';
import { Skeleton } from '../primitives/skeleton';
import { useUiComponents, useUiRouter } from '../providers/ui-provider';
import { ArtifactFileThumbnail, ArtifactFileView } from './artifact-file-view';
import { ArtifactFrame, SLIDE_STAGE } from './artifact-frame';
import { artifactFrameKey, parseArtifactUrl } from './frame-policy';

const COPY = {
  openArtifact: 'Open in Artifacts',
  close: 'Close',
  unavailable: 'This artifact is not available to you.',
} as const;

/** What a session needs to show an artifact: its title, type and a page to frame (or a file to open). */
interface ShownArtifact {
  title: string;
  type: 'doc' | 'html' | 'file' | 'canvas';
  /** `slides` lays an HTML deck out at 1920 × 1080. */
  kind?: ArtifactKind;
  /** The file a `file` artifact opens, under `src`. */
  entry?: string;
  /** The artifact's `updated_at`: a save shows the new bytes. */
  revision: string;
  src: string;
  frameKey: string;
  /** The app viewer (editor for a doc), when the artifact belongs to a project. */
  href: string | null;
}

/** The artifact a URL names, as the caller may see it: a project artifact, or a public one. */
function useShownArtifact(url: string): { artifact: ShownArtifact | null; failed: boolean } {
  const ref = parseArtifactUrl(url);
  const inProject = useArtifact(ref?.projectId ?? null, ref?.projectId ? ref.artifactId : null);
  const [shared, setShared] = useState<{ artifact: ShownArtifact | null; failed: boolean }>({ artifact: null, failed: false });
  const publicId = ref && !ref.projectId ? ref.artifactId : null;

  useEffect(() => {
    if (!publicId) return;
    let live = true;
    getPublicArtifact(publicId)
      .then((a) => {
        if (!live) return;
        if (!a) return setShared({ artifact: null, failed: true });
        setShared({
          artifact: { title: a.title, type: a.type, kind: a.kind, entry: a.entry, src: a.content_url, revision: a.updated_at, frameKey: `artifact:${a.artifact_id}:${a.updated_at}`, href: null },
          failed: false,
        });
      })
      .catch(() => live && setShared({ artifact: null, failed: true }));
    return () => {
      live = false;
    };
  }, [publicId]);

  if (!ref) return { artifact: null, failed: true };
  if (publicId) return shared;
  const detail: ArtifactDetail | undefined = inProject.data;
  if (!detail) return { artifact: null, failed: inProject.isError };
  return {
    artifact: {
      title: detail.title,
      type: detail.type,
      kind: detail.kind,
      entry: detail.entry,
      src: detail.version.view_url,
      revision: detail.updated_at,
      frameKey: artifactFrameKey(detail),
      href: `/workspaces/${detail.project_id}/artifacts/${detail.artifact_id}`,
    },
    failed: false,
  };
}

/**
 * An artifact in a chat: what the agent `show`ed when it handed one over. A
 * live preview, its title and type. It is a link: on a session page the web
 * app's link interceptor opens it in the session panel, like a Kortix App. A link
 * the viewer cannot open (no access, flag off) renders `fallback` instead.
 */
export function ShowArtifactCard({ url, fallback }: { url: string; fallback: React.ReactNode }) {
  const { artifact, failed } = useShownArtifact(url);
  if (failed) return <>{fallback}</>;
  // The show card around this already names the artifact in its header, so
  // this is only the page itself: one card, never a card inside a card.
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={artifact?.title}
      data-testid="show-artifact-card"
      className="bg-muted relative block aspect-[16/9] w-full overflow-hidden"
    >
      <ArtifactThumb artifact={artifact} />
    </a>
  );
}

/** The artifact's live first page at card size, inert; a skeleton while it loads. */
function ArtifactThumb({ artifact }: { artifact: ShownArtifact | null }) {
  if (artifact?.type === 'file' && artifact.entry)
    return <ArtifactFileThumbnail viewUrl={artifact.src} entry={artifact.entry} revision={artifact.revision} className="absolute inset-0" />;
  if (!artifact) return <Skeleton className="absolute inset-0 rounded-none" />;
  return (
    <ArtifactFrame
      preview
      // Its own frame: the chat card keeps its preview while the panel shows the artifact.
      frameKey={`${artifact.frameKey}:chat`}
      src={artifact.src}
      title={artifact.title}
      stage={artifact.kind === 'slides' ? SLIDE_STAGE : undefined}
      className="pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0"
    />
  );
}

/**
 * An artifact a chat message hands over or links to, under its text: the
 * live first page (16:9), then the kind glyph and the title. It is a link to
 * the artifact, as the session's show card is: the web app's link
 * interceptor opens it in a session's panel, and anywhere else it opens the
 * Artifacts viewer in a new tab. An artifact the viewer cannot open draws
 * nothing: the message's text keeps its link.
 */
export function ArtifactChatCard({ url, className }: { url: string; className?: string }) {
  const { artifact, failed } = useShownArtifact(url);
  if (failed) return null;
  const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : 'doc'];
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={artifact?.title}
      data-testid="chat-artifact-card"
      className={cn(
        'bg-background hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 flex-col overflow-hidden rounded-2xl border outline-none focus-visible:ring-2', // audit:allow a chat card, the radius of the file card beside it (BotFileCard)
        'transition-colors duration-(--duration-fast) ease-out',
        className,
      )}
    >
      <span className="bg-muted relative block aspect-[16/9] w-full overflow-hidden">
        <ArtifactThumb artifact={artifact} />
      </span>
      <span className="flex min-w-0 items-center gap-2 border-t px-3 py-2.5">
        {artifact ? <Glyph className="size-4 shrink-0" /> : <Skeleton className="size-4 shrink-0" />}
        {artifact ? <span className="text-foreground min-w-0 truncate text-sm">{artifact.title}</span> : <Skeleton className="h-3.5 w-32" />}
      </span>
    </a>
  );
}

/**
 * An artifact in the session panel: the page itself (a doc read as its page),
 * with its title, a way to the full viewer (where a doc is edited) and close.
 */
export function ArtifactPanelPreview({
  url,
  onClose,
  sessionId,
  expandable = false,
}: {
  url: string;
  onClose: () => void;
  /** The session whose panel this is. */
  sessionId?: string;
  /** The panel can fill the window (desktop only). */
  expandable?: boolean;
}) {
  // The host's full viewer (apps/web: the Artifacts viewer) for a project artifact.
  const { ArtifactViewer } = useUiComponents();
  const ref = parseArtifactUrl(url);
  if (ArtifactViewer && ref?.projectId)
    return (
      <ArtifactViewer
        projectId={ref.projectId}
        artifactId={ref.artifactId}
        onClose={onClose}
        sessionId={sessionId}
        expandable={expandable}
      />
    );
  return <ArtifactPagePreview url={url} onClose={onClose} />;
}

/** A public artifact, or a host without the viewer: the page itself, read-only. */
function ArtifactPagePreview({ url, onClose }: { url: string; onClose: () => void }) {
  const copy = useLocalizedUiCatalog(COPY);
  const router = useUiRouter();
  const { artifact, failed } = useShownArtifact(url);
  const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : 'doc'];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-1 pl-3">
        <Glyph />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{artifact?.title ?? ''}</span>
        {artifact?.href ? (
          <Hint label={copy.openArtifact} side="bottom">
            <Button size="icon" variant="ghost" aria-label={copy.openArtifact} onClick={() => router.push(artifact.href!)}>
              <ArrowSquareOutIcon className="size-3.5" />
            </Button>
          </Hint>
        ) : null}
        <Hint label={copy.close} side="bottom">
          <Button size="icon" variant="ghost" aria-label={copy.close} onClick={onClose}>
            <XIcon className="size-3.5" />
          </Button>
        </Hint>
      </div>
      <div className="bg-muted relative min-h-0 flex-1">
        {artifact?.type === 'file' && artifact.entry ? (
          <div className="absolute inset-0">
            <ArtifactFileView viewUrl={artifact.src} entry={artifact.entry} revision={artifact.revision} />
          </div>
        ) : artifact ? (
          <ArtifactFrame
            frameKey={artifact.frameKey}
            src={artifact.src}
            title={artifact.title}
            stage={artifact.kind === 'slides' ? SLIDE_STAGE : undefined}
            className="absolute inset-0 size-full border-0"
          />
        ) : failed ? (
          <p className="text-muted-foreground p-6 text-sm">{copy.unavailable}</p>
        ) : null}
      </div>
    </div>
  );
}
