'use client';

import type { Bot } from '@kortix/sdk';
import { useProjectConfig } from '@kortix/sdk/react';

import { CreateAgentModal } from '../../customize/agents/create-agent-modal';

/**
 * "New agent" with `kortix_v2_ux` on: the same `CreateAgentModal` the
 * flag-off sidebar opens (Name, How to start, What it does, Preview), so both
 * look and work the same. My Kortix writes the agent through a change
 * request; the new agent then appears in the Agents list.
 *
 * `onCreated` is kept for the callers' signature. The modal opens the
 * configure thread instead of returning the new agent.
 */
export function CreateBotDialog({
  projectId,
  open,
  onOpenChange,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (bot: Bot) => void;
}) {
  const config = useProjectConfig(projectId);
  return <CreateAgentModal open={open} onOpenChange={onOpenChange} projectId={projectId} config={config ?? null} />;
}
