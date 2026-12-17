'use client';

import { getProjectSession, getSandboxUrlForExternalId, isSandboxNotReadyError, readBlob, readFile, startWorkspaceSession } from '@kortix/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { type FileOwner, fileOwnerScope } from '../../internal/stores/file-preview-store';
import type { FileSource } from '../viewer/file-source';
import { keepBlobIfUnchanged } from './hooks/blob-identity';

/** The query key prefix of every read of `owner`'s files, text and bytes. */
export function sessionFilesKey({ projectId, sessionId }: FileOwner): readonly unknown[] {
  return ['session-file', projectId, sessionId];
}

/** The query key of `owner`'s bytes at `path`. */
export function sessionBlobKey(owner: FileOwner, path: string | null): readonly unknown[] {
  return [...sessionFilesKey(owner), 'blob', path];
}

/** No owner: `useSessionFileSource` still runs (hooks run every render) but a null path never reads. */
export const NO_OWNER: FileOwner = { projectId: '', sessionId: '' };

/** How long an opened file waits for its session's computer to wake. */
const WAKE_TIMEOUT_MS = 90_000;

/** Wake the session's computer, as opening the session does, and resolve once it answers. */
async function wakeSession({ projectId, sessionId }: FileOwner): Promise<void> {
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const started = await startWorkspaceSession(projectId, sessionId, { waitMs: 20_000 });
    if (started?.stage === 'ready') return;
    if (started && !started.retriable) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error('This session has no available computer.');
}

/**
 * What a read does when the session's computer sleeps:
 *   report  hand on the runtime's own "not ready" error (an embedded session).
 *   skip    the file is unreadable for now: a card that only previews it wakes nothing. Its Download does.
 *   wake    wake the computer, then read: the person opened the file.
 */
export type AsleepPolicy = 'report' | 'skip' | 'wake';

/** Read-only live bytes from an explicit session. Never adopts its runtime, and starts it only as `asleep` says. */
export function useSessionFileSource(owner: FileOwner, asleep: AsleepPolicy = 'report'): FileSource {
  const { projectId, sessionId } = owner;
  const client = useQueryClient();
  return useMemo(() => {
    const filesKey = sessionFilesKey({ projectId, sessionId });
    // An opened file reads under its own key: joined to a card's read in flight, it would wake nothing.
    const policyKey = asleep === 'wake' ? ['wake'] : [];
    async function runtimeUrl() {
      const row = await getProjectSession(projectId, sessionId, { showErrors: false });
      if (!row.sandbox_url) throw new Error('This session has no available computer.');
      const externalId = row.sandbox_url.match(/\/p\/([^/]+)\//)?.[1];
      if (!externalId) throw new Error('This session has no available computer.');
      return getSandboxUrlForExternalId(externalId);
    }
    async function readFrom<T>(read: (url: string) => Promise<T>, policy: AsleepPolicy): Promise<T> {
      try {
        return await read(await runtimeUrl());
      } catch (error) {
        if (policy === 'report' || !isSandboxNotReadyError(error)) throw error;
        if (policy === 'skip') throw new Error('This session has no available computer.');
        await wakeSession({ projectId, sessionId });
        // The cards draw now. A first read still in flight may yet answer "asleep", and an invalidation would join it: drop it.
        const cards = { queryKey: filesKey, predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => queryKey.at(-1) !== 'wake' };
        void client.cancelQueries(cards).then(() => client.invalidateQueries(cards));
        return read(await runtimeUrl());
      }
    }
    const scope = fileOwnerScope({ projectId, sessionId });
    const source: FileSource = {
      id: scope,
      captionScope: scope,
      bytesOnly: true,
      editablePreview: false,
      useFileContent: (path) => useQuery({
        queryKey: [...filesKey, 'text', path, ...policyKey],
        queryFn: async () => {
          if (!path) throw new Error('No file selected.');
          return readFrom((url) => readFile(path, url), asleep);
        },
        enabled: !!path,
        retry: false,
      }),
      useBinaryBlob: (path) => {
        const queryClient = useQueryClient();
        const queryKey = [...sessionBlobKey({ projectId, sessionId }, path), ...policyKey];
        const query = useQuery({
          queryKey,
          queryFn: async () => {
            if (!path) throw new Error('No file selected.');
            // Same bytes keep the same Blob, so a refetch redraws nothing and a
            // digest check of these bytes runs once.
            return keepBlobIfUnchanged(queryClient.getQueryData<Blob>(queryKey), await readFrom((url) => readBlob(path, url), asleep));
          },
          enabled: !!path,
          retry: false,
        });
        const [blobUrl, setBlobUrl] = useState<string | null>(null);
        useEffect(() => {
          if (!query.data) { setBlobUrl(null); return; }
          const url = URL.createObjectURL(query.data);
          setBlobUrl(url);
          return () => URL.revokeObjectURL(url);
        }, [query.data]);
        return { blobUrl, blob: query.data ?? null, isLoading: query.isLoading, error: query.error?.message ?? null };
      },
      download: async (path, name) => {
        const url = URL.createObjectURL(await readFrom((url) => readBlob(path, url), asleep === 'report' ? 'report' : 'wake'));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      },
      upload: async () => { throw new Error('Embedded session previews are read-only.'); },
    };
    return source;
  }, [projectId, sessionId, asleep, client]);
}
