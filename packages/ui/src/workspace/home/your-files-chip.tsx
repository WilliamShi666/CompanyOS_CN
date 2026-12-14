'use client';

import { useAgentFileScope } from '@kortix/sdk/react';
import { CaretDownIcon, FolderSimpleUserIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { FileScopeMenu, useFileScopeAvailable, useFileScopeText } from '../../files/drives/file-scope-menu';
import type { FileScope } from '../../files/drives/own-file-scope';

/**
 * The composer's Your files chip (flag `path_access`, Drive-style Access Plan
 * A6.7): which of the person's own files the new session sees. Untouched
 * (`value` undefined) it shows the person's saved default for the agent, and
 * the create sends no `file_scope`, so the API applies that default. A choice
 * is sent as is (`file_scope` on create). Renders nothing, and reads nothing,
 * while `path_access` or Files (`drives`) is off.
 */
export function YourFilesChip({
  projectId,
  agentName,
  value,
  onChange,
}: {
  projectId: string;
  /** The agent the composer will start; its saved default is the untouched value. */
  agentName: string | null;
  /** The person's choice for this session; undefined: none made. */
  value: FileScope | undefined;
  onChange: (scope: FileScope) => void;
}) {
  const t = useTranslations('fileScope');
  const text = useFileScopeText();
  const available = useFileScopeAvailable(projectId);
  const saved = useAgentFileScope(projectId, agentName, { enabled: available && value === undefined });
  if (!available) return null;
  // Untouched: the saved default, once read. Unknown (loading, failed, no agent): no value shown.
  const shown = value !== undefined ? value : saved.isSuccess ? saved.data.file_scope : undefined;
  const label = text.chip(shown);
  return (
    <FileScopeMenu
      projectId={projectId}
      value={shown}
      onChange={onChange}
      align="start"
      picker={{ description: t('pickerSessionDescription'), confirmLabel: t('useFiles') }}
    >
      <Button type="button" variant="ghost" aria-label={label}>
        <FolderSimpleUserIcon className="size-4 shrink-0" />
        <span className="max-w-[140px] truncate">{label}</span>
        <CaretDownIcon className="size-3" />
      </Button>
    </FileScopeMenu>
  );
}
