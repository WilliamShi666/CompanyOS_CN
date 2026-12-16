'use client';

import { useBoardChannels, useFeatureFlag } from '@kortix/sdk/react';
import { HashIcon, PlusIcon } from '@phosphor-icons/react';
import { lazy, Suspense, useState } from 'react';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { useUiPathname, useUiRouter } from '../../providers/ui-provider';

const CreateChannelDialog = lazy(() => import('./create-channel-dialog').then((m) => ({ default: m.CreateChannelDialog })));

/** The channel a `/channels/<channelId>` route opens, or null on any other route. */
export function boardChannelIdFromPath(projectId: string, pathname: string | null | undefined): string | null {
  const href = uiRoutes().boardChannel?.(projectId, '');
  if (!href || !pathname?.startsWith(href)) return null;
  const segment = pathname.slice(href.length).split('/')[0];
  return segment ? decodeURIComponent(segment) : null;
}

/**
 * The Channels block of the sidebar (flag `kortix_v2_ux`), under the Agents:
 * a quiet "Channels" heading with New channel (+) at its right edge, then one
 * row per channel, `# name`, newest activity first. Nothing while the flag is
 * off or the host serves no channel page.
 */
export function ProjectBoardChannelsNav({ projectId }: { projectId: string }) {
  const t = useTranslations('board');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const routable = !!uiRoutes().boardChannel;
  const channels = useBoardChannels(flag.enabled && routable ? projectId : null);
  const pathname = useUiPathname();
  const router = useUiRouter();
  const sidebar = useOptionalSidebar();
  const [creating, setCreating] = useState(false);
  const createMounted = useMountAfterOpen(creating);
  if (!flag.enabled || !routable) return null;
  const openId = boardChannelIdFromPath(projectId, pathname);
  const list = channels.data ?? [];

  return (
    <>
      <li className="group/channels-header mt-3 flex h-8 items-center gap-1 pr-1 pl-2">
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">{t('title')}</span>
        <Hint label={t('create.title')} side="top">
          <Button
            variant="ghost"
            size="icon-xs"
            type="button"
            aria-label={t('create.title')}
            className="text-muted-foreground hover:text-sidebar-foreground opacity-100 transition-opacity group-focus-within/channels-header:opacity-100 group-hover/channels-header:opacity-100 focus-visible:opacity-100 md:opacity-0"
            onClick={() => setCreating(true)}
          >
            <PlusIcon />
          </Button>
        </Hint>
      </li>
      {channels.isError ? (
        <li className="text-muted-foreground flex h-8 items-center gap-2 pl-2 text-xs">
          <span className="truncate">{t('listFailed')}</span>
          <Button variant="ghost" className="shrink-0" onClick={() => void channels.refetch()}>
            {t('tryAgain')}
          </Button>
        </li>
      ) : (
        list.map((channel) => {
          const href = uiRoutes().boardChannel?.(projectId, channel.channel_id);
          if (!href) return null;
          const open = channel.channel_id === openId;
          return (
            <SidebarMenuItem key={channel.channel_id}>
              <SidebarMenuButton asChild isActive={open} tooltip={`#${channel.name}`} className={cn('text-sidebar-foreground gap-2')}>
                <HoverPrefetchLink
                  href={href}
                  prefetch
                  aria-current={open ? 'page' : undefined}
                  onClick={() => {
                    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
                  }}
                >
                  <HashIcon aria-hidden className="text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                </HoverPrefetchLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })
      )}
      {createMounted ? (
        <Suspense fallback={null}>
          <CreateChannelDialog
            projectId={projectId}
            open={creating}
            onOpenChange={setCreating}
            onCreated={(channel) => {
              const to = uiRoutes().boardChannel?.(projectId, channel.channel_id);
              if (to) router.push(to);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
