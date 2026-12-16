'use client';

import {
  ApiError,
  ensurePreviewSessionCookie,
  fileRawRevision,
  fileRawUrl,
  isRuntimeStartingError,
  isSessionAttachmentRef,
} from '@kortix/sdk';
import { parseSessionAttachmentRef } from '@kortix/shared';
import { binaryBlobKeys, useImpersonation, useRuntimeStore } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { sandboxWakingRefetchInterval } from '../../../internal/files/file-read-retry';
import { sessionDriveMountPath } from '../../../internal/files/session-drive-files';
import type { MediaStreamResult } from '../../viewer/file-source';
import { useServerHealth } from './use-server-health';
import { useUiHostConfig } from '../../../providers/ui-provider';

/** The preview cookie holds the bearer for up to an hour; re-mint well inside it. */
const COOKIE_REFRESH_MS = 5 * 60_000;

/**
 * A video or audio file on the active session's computer, played by the browser
 * straight from the daemon's `GET /file/raw`. The daemon answers a `Range` with
 * 206, so the first frame needs only the first bytes and a seek fetches only its
 * own; a Blob read waited for the whole file first (KRTX-5752).
 *
 * A media element cannot send the bearer. The API's `__preview_session` cookie
 * (`Path=/v1/p/`, `SameSite=Lax`) authorizes the request, so no credential
 * enters the URL. One query mints it for every player on the page and renews
 * it; the configured backend, not the runtime URL, decides where it may go.
 *
 * The address carries the file's revision (the daemon's metadata ETag: inode,
 * size, modification time). The revision query sits under the file's Blob key,
 * so every refresh of the file (the viewer's and the card's Refresh,
 * `file.edited`, a write) re-reads it, and the player reloads only when that
 * revision changed. A refresh that finds the file gone (404) ends the stream.
 *
 * While the computer is still starting, the revision read polls like the Blob
 * read does and the preview stays pending, then streams once it answers.
 *
 * Inactive, so the caller reads the Blob as before: for no file, a stored
 * `kortix-attachment://` copy, a drive file (the drive API serves it), no bound
 * computer, a first revision read that failed for another reason (a missing
 * file), a later one that found the file gone, and after the stream failed once
 * (an API the cookie does not reach).
 * The Blob read owns the retry and error states of those.
 */
export function useMediaStream(filePath: string | null): MediaStreamResult {
  const serverUrl = useRuntimeStore((s) => s.getActiveServerUrl());
  const { parked } = useServerHealth();
  const [failed, setFailed] = useState<string | null>(null);
  const address =
    filePath && serverUrl && !isSessionAttachmentRef(filePath) && !sessionDriveMountPath(filePath)
      ? fileRawUrl(filePath, serverUrl)
      : null;
  const wanted = !!address && address !== failed;
  const cookie = useQuery({
    queryKey: ['preview-session-cookie', serverUrl],
    // Never throws: a refused mint still plays the address, and its 401 is the
    // media error that falls back to the Blob read.
    queryFn: () => ensurePreviewSessionCookie(serverUrl),
    enabled: wanted,
    staleTime: COOKIE_REFRESH_MS,
    refetchInterval: COOKIE_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const revision = useQuery({
    queryKey: [...binaryBlobKeys.file(serverUrl, filePath ?? ''), 'stream-revision'],
    queryFn: ({ signal }) => fileRawRevision(filePath ?? '', serverUrl, signal),
    enabled: wanted,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (query) => sandboxWakingRefetchInterval(query.state.error, parked),
  });
  // A computer still starting keeps the preview pending. A refetch that fails
  // otherwise keeps the playing stream, except a 404: the file is gone, so the
  // Blob read shows that.
  const waking = revision.isError && isRuntimeStartingError(revision.error);
  const gone = revision.error instanceof ApiError && revision.error.status === 404;
  const active = wanted && !(revision.isError && !waking && (revision.data === undefined || gone));
  const onError = useCallback(() => setFailed(address), [address]);
  const url =
    active && cookie.isFetched && revision.data !== undefined
      ? `${address}&v=${encodeURIComponent(revision.data)}`
      : null;
  return { active, url, onError };
}

/** The web host forwards its own session cookie to the API's normal read gate.
 * Other hosts and act-as sessions keep the bearer/Blob path. */
export function useStoredMediaStream(ref: string | null): MediaStreamResult {
  const { sessionAttachmentMediaPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const [failed, setFailed] = useState<string | null>(null);
  const scope = parseSessionAttachmentRef(ref);
  const url = scope && sessionAttachmentMediaPath && !impersonation
    ? `${sessionAttachmentMediaPath}/${scope.projectId}/${scope.sessionId}/${scope.attachmentId}`
    : null;
  const active = url !== null && url !== failed;
  const onError = useCallback(() => setFailed(url), [url]);
  return { active, url: active ? url : null, onError };
}
