'use client';

import { useParams } from 'next/navigation';

import { ChannelView } from '@kortix/ui/workspace/board/channel-view';

/**
 * /workspaces/[id]/channels/[channelId] — one topic channel on the Board
 * (flag `kortix_v2_ux`). The same threaded chat as an Agent's page: a message
 * that `@`-mentions an agent of the channel puts it to work in that thread.
 * The page renders the feature gate while the flag is off.
 */
export default function BoardChannelPage() {
  const { id, channelId } = useParams<{ id: string; channelId: string }>();
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
      <ChannelView projectId={id} channelId={channelId} />
    </div>
  );
}
