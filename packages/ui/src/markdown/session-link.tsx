'use client';

import { getWorkspaceSession, sessionWorkState } from '@kortix/sdk';
import { findCachedWorkspaceSession, qk, useFeatureFlag } from '@kortix/sdk/react';
import { ChatCircleIcon } from '@phosphor-icons/react';
import { QueryClientContext, useQuery, useQueryClient } from '@tanstack/react-query';
import { useContext, type ReactElement, type ReactNode } from 'react';

import { useNearViewport } from '../hooks/use-near-viewport';
import { useLocale, useTranslations } from '../i18n';
import { relativeTime } from '../internal/lib/relative-time';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle, sessionLastActivityAt } from '../internal/lib/session-summary';
import { cn } from '../lib/utils';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import { StatusDot } from '../primitives/status';
import { useSessionIds } from '../providers/session-ids';

/**
 * Enrich a chat link to a session without changing its destination or click behavior,
 * through `ArtifactLink`'s contract: `children` gets the label (the title, for a bare URL)
 * and the lead mark: the session glyph, an empty slot while it loads (the text does not
 * move when the glyph lands), or `undefined` for a plain link (`kortix_v2_ux` off, no
 * access, no client).
 */
type SessionLinkProps = {
  href: string;
  raw: boolean;
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

/** The ink of the sentence and a dotted underline that turns solid on hover: no chip, so a full stop sits right after it. */
export const SESSION_LINK_CLASS = cn(
  'text-foreground font-medium underline decoration-muted-foreground decoration-dotted underline-offset-4 transition-colors',
  'hover:decoration-current hover:decoration-solid [overflow-wrap:anywhere]',
);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A session page, also under a locale prefix of the web app (apps/web/src/i18n/catalog.mjs). */
const SESSION_PATH = new RegExp(
  `^(?:/(?:en|de|es|fr|it|ja|pt|sr|zh))?/(?:workspaces|projects)/(${UUID})/sessions/(${UUID})/?$`,
  'i',
);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** The hosts `isArtifactLink` enriches. A relative link must start at the root. */
function onKortix(href: string, url: URL): boolean {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
  if (href.startsWith('/')) return url.origin === 'https://kortix.com';
  if (!/^https?:\/\//i.test(href)) return false;
  return (
    (url.protocol === 'https:' &&
      !url.port &&
      (url.hostname === 'kortix.com' || url.hostname.endsWith('.kortix.com'))) ||
    (typeof window !== 'undefined' && url.origin === window.location.origin) ||
    // Local stacks run on several ports: a session made on one is read on another.
    (typeof window !== 'undefined' && LOCAL_HOSTS.has(url.hostname) && LOCAL_HOSTS.has(window.location.hostname))
  );
}

/** The session a link opens, or null for any other link. Query and hash do not count. */
export function parseSessionLink(href: string): { projectId: string; sessionId: string } | null {
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const match = SESSION_PATH.exec(url.pathname);
  if (!match || !onKortix(href, url)) return null;
  return { projectId: match[1]!.toLowerCase(), sessionId: match[2]!.toLowerCase() };
}

export function isSessionLink(href: string): boolean {
  return parseSessionLink(href) !== null;
}

export function SessionLink(props: SessionLinkProps) {
  const client = useContext(QueryClientContext);
  if (!client) return props.children(undefined, undefined);
  return <FlaggedSessionLink {...props} />;
}

/** The workspace on screen decides: with `kortix_v2_ux` off the link stays as it was. */
function FlaggedSessionLink(props: SessionLinkProps) {
  const { projectId } = useSessionIds();
  if (!useFeatureFlag(projectId, 'kortix_v2_ux').enabled) return props.children(undefined, undefined);
  return <ResolvedSessionLink {...props} />;
}

function ResolvedSessionLink({ href, raw, children }: SessionLinkProps) {
  const { projectId, sessionId } = parseSessionLink(href)!;
  const t = useTranslations('markdownSessionLinks');
  const locale = useLocale();
  const client = useQueryClient();
  // The read waits until the link is near the screen. The glyph slot carries the ref.
  const [nearRef, near] = useNearViewport<Element>();
  const read = useQuery({
    queryKey: qk.project.session(projectId, sessionId),
    queryFn: () => getWorkspaceSession(projectId, sessionId, { showErrors: false }),
    // A row a session list already holds draws at once.
    placeholderData: () =>
      findCachedWorkspaceSession(client, projectId, (row) => row.session_id === sessionId && row.can_access !== false),
    enabled: near,
    staleTime: 60_000,
    retry: false,
  });
  const session = read.data;
  if (!session) return children(undefined, read.isError ? undefined : <span ref={nearRef} className="block size-full" />);
  const title = getSessionDisplayTitle(session);
  const label = title === UNTITLED_SESSION_LABEL ? t('untitled') : title;
  const activeAt = sessionLastActivityAt(session);
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>
        {children(raw ? label : undefined, <ChatCircleIcon ref={nearRef} weight="fill" className="block size-full" />)}
      </HoverCardTrigger>
      <HoverCardContent side="top" align="start" animated={false} className="text-xs">
        <p className="text-foreground text-sm font-medium break-words">{label}</p>
        <p className="text-muted-foreground mt-1 flex items-center gap-1.5">
          {sessionWorkState(session) === 'running' ? (
            <>
              <StatusDot tone="success" />
              {t('working')}
            </>
          ) : (
            <time dateTime={activeAt}>{relativeTime(activeAt, locale, undefined, { style: 'long' })}</time>
          )}
        </p>
      </HoverCardContent>
    </HoverCard>
  );
}
