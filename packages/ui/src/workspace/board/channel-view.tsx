'use client';

import type { BoardChannel, BoardChannelWorker, Bot, BotMessage } from '@kortix/sdk';
import type { BotMessagesView } from '@kortix/sdk/react';
import {
  useBoardChannel,
  useBoardChannelMessages,
  useBoardChannelWorkers,
  useBots,
  useFeatureFlag,
  usePostBoardChannelMessage,
} from '@kortix/sdk/react';
import { useCallback, useMemo, useState } from 'react';

import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { ProjectScope } from '../../internal/project-scope';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { useUiPathname, useUiSearchParams, useUiShallowNavigate, useUiViewerId } from '../../providers/ui-provider';
import { nameFromEmail } from '../../session/composer/menus/mention-menu';
import type { SpaceMentionSource } from '../../session/composer/menus/space-mentions';
import { anyThreadWaits, threadWorker } from '../bots/bot-conversation-threads';
import {
  AgentMessageComposer,
  LIVE_CHAT_MS,
  NO_THREAD_ASKS,
  ThreadPanel,
  ThreadedConversation,
  usePoll,
  useNow,
  useRefetchWhenAnswered,
  useRefetchWhenDone,
  useThreadedSendWith,
  useWorkersOnScreen,
  type ThreadPanelProps,
  type ThreadedSource,
} from '../bots/bot-threaded-chat';
import type { ChatAuthor, ChatAuthorRef } from '../bots/bot-flat-row-view';
import { channelLabel, leadAgent } from './board-mentions';

const NO_WORKERS: BoardChannelWorker[] = [];
/** The channel header's row: the Agent header's height, on the desktop title bar's row. */
const BAR = 'kx-titlebar-row kx-capability-titlebar flex h-11 shrink-0 items-center';
/** At most this many agent marks in the header; the rest are a count. */
const HEADER_AGENTS = 4;

/**
 * `/workspaces/<id>/channels/<channelId>` (flag `kortix_v2_ux`): a topic
 * channel of the workspace. Same store and same UI as the Agent 1:1 chat
 * (`BotThreadedChat`), drawn as Slack draws a channel (`layout: 'flat'`):
 * every message is stored first, a top-level message is a thread root, a
 * thread opens in the right panel (`?thread=<root>`). A top-level message
 * goes to the agent it addresses (`@name`, or a chip), else to the channel's
 * lead agent (the first of `channel.agents`), and gives its thread one worker
 * of that agent, run as the poster. A channel with no agents wakes nobody.
 */
export function ChannelView({ projectId, channelId }: { projectId: string; channelId: string }) {
  const t = useTranslations('board');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const channel = useBoardChannel(flag.enabled ? projectId : null, channelId);

  if (flag.isLoading || (flag.enabled && channel.isLoading)) return <ChannelLoading />;
  if (!flag.enabled) return <FeatureGateScreen featureKey="kortix_v2_ux" featureName={t('title')} description={t('description')} />;
  if (!channel.data) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void channel.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  return <ChannelChat key={channelId} projectId={projectId} channel={channel.data} />;
}

function ChannelLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn(BAR, 'px-2')} />
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    </div>
  );
}

/** The open thread lives in the URL (`?thread=<root>`): a reload keeps it, and a link opens it. */
function useOpenThread() {
  const params = useUiSearchParams();
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const threadId = params?.get('thread') || null;
  const openThread = useCallback(
    (rootId: string | null) => {
      if ((params?.get('thread') || null) === rootId) return;
      const next = new URLSearchParams(params?.toString() ?? '');
      if (rootId) next.set('thread', rootId);
      else next.delete('thread');
      const query = next.toString();
      navigate(query ? `${pathname}?${query}` : pathname, { replace: true });
    },
    [params, pathname, navigate],
  );
  return { threadId, openThread };
}

/**
 * The viewer's own sends that the server has not stored yet carry no
 * `user_id` (the optimistic row): in a channel, where other people's runs sit
 * on the left, they are the viewer's and stay on the right. Same object when
 * nothing changes.
 */
function useOwnPending(view: BotMessagesView, viewerId: string | undefined): BotMessagesView {
  return useMemo(() => {
    if (!viewerId || !view.messages.some((message) => message.author === 'person' && !message.user_id)) return view;
    const messages = view.messages.map((message): BotMessage => (message.author === 'person' && !message.user_id ? { ...message, user_id: viewerId } : message));
    return { ...view, messages };
  }, [view, viewerId]);
}

/** The people of the workspace by user id: a display name and a face. */
function usePeople() {
  const members = useAccountMembers(useBillingAccountId());
  return useMemo(() => {
    const byId = new Map<string, { name: string; avatarUrl: string | null; email: string }>();
    for (const member of members.data ?? []) {
      byId.set(member.user_id, { name: member.email ? nameFromEmail(member.email) : '', avatarUrl: member.avatar_url ?? null, email: member.email ?? '' });
    }
    return byId;
  }, [members.data]);
}

function ChannelChat({ projectId, channel }: { projectId: string; channel: BoardChannel }) {
  const t = useTranslations('board');
  const viewerId = useUiViewerId();
  const { threadId, openThread } = useOpenThread();
  const bots = useBots(projectId);
  const botsByName = useMemo(() => new Map((bots.data ?? []).map((bot) => [bot.bot_id, bot])), [bots.data]);
  const people = usePeople();

  const [clockOn, setClockOn] = useState(false);
  const now = useNow(clockOn);
  const workersQuery = useBoardChannelWorkers(projectId, channel.channel_id, { live: clockOn });
  const workers = workersQuery.data ?? NO_WORKERS;
  const runningIds = workers
    .filter((worker) => worker.status === 'running')
    .map((worker) => worker.session_id)
    .join(',');
  const workerIds = useMemo(() => workers.map((worker) => worker.session_id), [workers]);
  const dm = useOwnPending(useBoardChannelMessages(projectId, channel.channel_id, { sessionIds: workerIds, live: clockOn }), viewerId);
  // Only a thread that addressed an agent waits on one: a message to nobody wakes nobody.
  const waiting = useMemo(() => anyThreadWaits(dm.messages, now, true), [dm.messages, now]);
  const busy = runningIds !== '' || waiting;
  // As the 1:1 chat: the clock and the live reads follow `busy`, set during render.
  if (busy !== clockOn) setClockOn(busy);
  const refetchWorkers = workersQuery.refetch;
  usePoll(refetchWorkers, busy, LIVE_CHAT_MS);
  useRefetchWhenDone(runningIds, dm.refetch);
  useRefetchWhenAnswered(dm.messages, workers, refetchWorkers);
  useWorkersOnScreen(workerIds);

  const post = usePostBoardChannelMessage(projectId, channel.channel_id);
  const send = useThreadedSendWith(post.mutateAsync, t('threadLimit'), dm.messages);

  // Who wrote a row: an agent by its name and mark, a person by their name and face (the viewer too: a channel names everyone).
  const tSpace = useTranslations('spaces.view');
  const who = useCallback(
    (ref: ChatAuthorRef): ChatAuthor => {
      if (ref.kind === 'agent') {
        const bot = botsByName.get(ref.name);
        return { name: bot?.name ?? (ref.name || tSpace('agentFallback')), bot: bot ?? { bot_id: ref.name } };
      }
      const person = ref.id ? people.get(ref.id) : undefined;
      return { name: person?.name || t('someone'), avatarUrl: person?.avatarUrl ?? null, email: person?.email ?? '', ...(ref.id ? { colorKey: ref.id } : {}) };
    },
    [botsByName, people, t, tSpace],
  );

  const agents = channel.agents;
  const mentionSource = useMemo<SpaceMentionSource>(
    () => ({
      people: [],
      agents: agents.map((name) => ({ name, label: botsByName.get(name)?.name ?? name, description: botsByName.get(name)?.description ?? null })),
      labels: { people: t('people'), agents: t('agents') },
    }),
    [agents, botsByName, t],
  );
  const label = channelLabel(channel.name);
  const lead = leadAgent(agents);
  const leadName = lead ? (botsByName.get(lead)?.name ?? lead) : null;
  const source = useMemo<ThreadedSource>(
    () => ({
      scope: `channel:${channel.channel_id}`,
      threadScope: (rootId) => `channel-thread:${rootId}`,
      workers,
      // A channel is the workspace's: every row names its author.
      memberCount: 2,
      canPost: true,
      // A thread works once an agent is put on it: the lead for a plain post, a named one for a mention.
      addressedOnly: true,
      layout: 'flat',
      who,
      placeholder: t('placeholder', { name: label }),
      readBot: null,
      intro: () => <ChannelIntro label={label} leadName={leadName} />,
      history: [],
      composer: (props) => <AgentMessageComposer projectId={projectId} agentFolder={null} mentionSource={mentionSource} {...props} />,
    }),
    [channel.channel_id, workers, t, label, who, leadName, projectId, mentionSource],
  );

  const main = (
    <ThreadedConversation
      projectId={projectId}
      source={source}
      dm={dm}
      send={send}
      confirmed
      openThreadId={threadId}
      onOpenThread={openThread}
      now={now}
      asks={NO_THREAD_ASKS}
    />
  );
  const thread = threadId ? (
    <ChannelThreadPanel
      key={threadId}
      projectId={projectId}
      channelId={channel.channel_id}
      workers={workers}
      source={source}
      rootId={threadId}
      chatMessages={dm.messages}
      send={send}
      confirmed
      now={now}
      askSessionId={null}
      onClose={() => openThread(null)}
    />
  ) : null;
  // A drive path resolves against a session's mounts: any worker of the channel has them.
  const mountSession = workerIds[0] ?? '';
  return (
    <ProjectScope projectId={projectId}>
      {mountSession ? <SessionDriveFilesScope projectId={projectId} sessionId={mountSession} /> : null}
      <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:channel-thread-split" className="relative min-h-0 flex-1 overflow-hidden">
        <ResizablePanel id="channel-chat" order={1} minSize={35} defaultSize={65} className={cn('flex min-w-0 flex-col', thread && 'max-xl:hidden')}>
          <ChannelHeader channel={channel} botsByName={botsByName} />
          {main}
        </ResizablePanel>
        {thread ? (
          <>
            <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" />
            <ResizablePanel id="channel-thread" order={2} minSize={25} maxSize={50} defaultSize={35} className="bg-background flex min-w-0 flex-col">
              {thread}
            </ResizablePanel>
          </>
        ) : null}
      </ResizablePanelGroup>
    </ProjectScope>
  );
}

/** A channel's thread panel: the thread's own read, live while its worker runs; the live reply is the worker's agent. */
function ChannelThreadPanel({
  projectId,
  channelId,
  workers,
  ...props
}: Omit<ThreadPanelProps, 'thread' | 'worker' | 'agentName'> & { channelId: string; workers: readonly BoardChannelWorker[] }) {
  const viewerId = useUiViewerId();
  const worker = threadWorker(workers, props.rootId) as BoardChannelWorker | null;
  const running = worker?.status === 'running';
  const read = useBoardChannelMessages(projectId, channelId, {
    threadRootId: props.rootId,
    live: running,
    ...(worker ? { sessionIds: [worker.session_id] } : {}),
  });
  const thread = useOwnPending(read, viewerId);
  return <ThreadPanel projectId={projectId} {...props} thread={thread} worker={worker} agentName={worker?.agent_name ?? null} />;
}

/**
 * The channel's name and topic at the bar's leading edge, and the faces of
 * the agents it can put to work at its end. Nothing else: the composer's `@`
 * menu names the agents.
 */
function ChannelHeader({ channel, botsByName }: { channel: BoardChannel; botsByName: ReadonlyMap<string, Bot> }) {
  const t = useTranslations('board');
  const sidebar = useOptionalSidebar();
  const shown = channel.agents.slice(0, HEADER_AGENTS);
  const more = channel.agents.length - shown.length;
  return (
    <div className={cn(BAR, 'relative gap-2 px-2')} data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}>
      <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
        <SidebarToggle />
        <h1 className="text-foreground shrink-0 truncate text-sm font-medium">{channelLabel(channel.name)}</h1>
        {channel.topic ? <p className="text-muted-foreground min-w-0 truncate text-xs">{channel.topic}</p> : null}
      </div>
      {shown.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1 pr-1" aria-label={t('agents')} role="group">
          {shown.map((name) => {
            const bot = botsByName.get(name);
            return (
              <span key={name} title={bot?.name ?? name} className="inline-flex">
                <BotMarkTile bot={bot ?? { bot_id: name }} size={14} tile={20} />
              </span>
            );
          })}
          {more > 0 ? <span className="text-muted-foreground text-xs tabular-nums">+{more}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The top of a channel: whose start this is, and who answers in it. The lead
 * agent (the first of the channel's agents) answers every message that names
 * no agent; with no agents, nothing answers until one is added.
 */
function ChannelIntro({ label, leadName }: { label: string; leadName: string | null }) {
  const t = useTranslations('board');
  return (
    <div className="flex flex-col gap-1 px-5 pt-4 pb-6">
      <p className="text-foreground text-sm font-medium">{t('intro.title', { name: label })}</p>
      <p className="text-muted-foreground text-sm text-pretty">{leadName ? t('intro.lead', { name: leadName }) : t('intro.noAgents')}</p>
    </div>
  );
}

