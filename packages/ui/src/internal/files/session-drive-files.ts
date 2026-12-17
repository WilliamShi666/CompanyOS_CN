'use client';

/**
 * A session's drive files, read through the drive API.
 *
 * A session mounts folders of the project's Files at `/drives/<mount>` in its
 * box. The box daemon serves only the workspace, so a viewer that reads
 * `/drives/me/cat.gif` from it gets a 403 (or, stripped to `drives/me/cat.gif`,
 * a 404 under /workspace). The same bytes are one drive read away: the
 * session's mounts (`GET /projects/:p/sessions/:s/drives`) name the drive and
 * folder behind each mount path, and the drive API applies the caller's own
 * folder access, exactly as the Files page does.
 *
 * The session page registers its scope; the workspace file client
 * (`packages/ui/src/internal/files/runtime-files`) asks here first for any path under a
 * mount, so every viewer, card, renderer and download takes the drive source
 * without knowing about it.
 */

import type { FileContent } from './types';
import { attachmentMime } from '../lib/attachment-mime';
import { readDriveFile, stripTrailingSlashes, type SessionDrive } from '@kortix/sdk';
import { sessionDrivesQueryOptions } from '@kortix/sdk/react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect } from 'react';

export interface SessionDriveFile {
  driveId: string;
  /** The file's path in its drive: `/Users/ana/cat.gif`. */
  path: string;
}

export type DriveMount = Pick<SessionDrive, 'driveId' | 'mountPath' | 'subdir'>;

/**
 * `/drives/me/a.gif`, or the relative `drives/me/a.gif` an agent writes, as the
 * absolute mount path. Anything else, and any path with a `.` or `..` segment,
 * is not a drive file: null.
 */
export function sessionDriveMountPath(filePath: string | null | undefined): string | null {
  const raw = (filePath ?? '').trim();
  const abs = raw.startsWith('/drives/') ? raw : raw.startsWith('drives/') ? `/${raw}` : null;
  if (!abs) return null;
  const segments = abs.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) return null;
  return `/${segments.join('/')}`;
}

/** The drive file behind `filePath` in a session with these mounts, or null. */
export function resolveSessionDriveFile(
  filePath: string | null | undefined,
  mounts: readonly DriveMount[],
): SessionDriveFile | null {
  const abs = sessionDriveMountPath(filePath);
  if (!abs) return null;
  let best: DriveMount | null = null;
  for (const mount of mounts) {
    const root = stripTrailingSlashes(mount.mountPath);
    if (!root || (abs !== root && !abs.startsWith(`${root}/`))) continue;
    if (!best || root.length > stripTrailingSlashes(best.mountPath).length) best = mount;
  }
  if (!best) return null;
  const rest = abs.slice(stripTrailingSlashes(best.mountPath).length);
  return { driveId: best.driveId, path: `${stripTrailingSlashes(best.subdir)}${rest}` || '/' };
}

interface DriveFilesScope {
  projectId: string;
  /** The session whose mounts name the folders; null: none is open. */
  sessionId: string | null;
  queryClient: QueryClient;
  /** Mounts the page knows without a session (an Agent chat: the viewer's and the Agent's folders). Read first. */
  knownMounts?: () => Promise<readonly DriveMount[]>;
}

let scope: DriveFilesScope | null = null;

/**
 * Make `next` the session drive paths resolve against; returns its undo. The
 * undo restores the scope it replaced: a review item's files open over a
 * session page, and closing them must not drop that page's scope.
 */
export function setSessionDriveFilesScope(next: DriveFilesScope): () => void {
  const previous = scope;
  scope = next;
  return () => {
    if (scope === next) scope = previous;
  };
}

/** Make the open session's mounts the ones drive paths resolve against. */
export function useSessionDriveFilesScope(projectId: string, sessionId: string | null, knownMounts?: DriveFilesScope['knownMounts']) {
  const queryClient = useQueryClient();
  // A layout effect: it lands before any file query's first fetch.
  useLayoutEffect(
    () => setSessionDriveFilesScope({ projectId, sessionId, queryClient, knownMounts }),
    [projectId, sessionId, queryClient, knownMounts],
  );
}

export function SessionDriveFilesScope({ projectId, sessionId, knownMounts }: Pick<DriveFilesScope, 'projectId' | 'sessionId' | 'knownMounts'>) {
  useSessionDriveFilesScope(projectId, sessionId, knownMounts);
  return null;
}

/**
 * The drive file behind `filePath` in the open session, or null when the path
 * is not under one of its mounts (or no session is open). Only a path under
 * `/drives` costs a lookup, and that one is the cached mounts query.
 */
export async function sessionDriveFileFor(filePath: string): Promise<SessionDriveFile | null> {
  const current = scope;
  if (!current || !sessionDriveMountPath(filePath)) return null;
  if (current.knownMounts) {
    const known = resolveSessionDriveFile(filePath, await current.knownMounts().catch(() => []));
    if (known) return known;
  }
  if (!current.sessionId) return null;
  const { queryKey, queryFn, staleTime } = sessionDrivesQueryOptions(current.projectId, current.sessionId, true);
  try {
    const mounts = await current.queryClient.fetchQuery({ queryKey, queryFn, staleTime });
    return resolveSessionDriveFile(filePath, mounts.drives);
  } catch {
    return null;
  }
}

/**
 * A drive file's bytes, typed by its name: the API serves every file as
 * octet-stream, and the previewers pick on the type (images, PDF).
 */
export function typedDriveBlob(blob: Blob, filePath: string): Blob {
  const type = attachmentMime(blob.type === 'application/octet-stream' ? '' : blob.type, filePath);
  return type === blob.type ? blob : new Blob([blob], { type });
}

/** Unknown bytes are tried as text up to this size. */
const TEXT_LIMIT = 2 * 1024 * 1024;
/**
 * A file typed as text (HTML, Markdown, CSV, JSON, SVG, source) is text up to
 * this size. A self-contained HTML page inlines its images and is often over
 * 2 MiB; read as base64 it reached the viewer as "can't be previewed".
 */
const TYPED_TEXT_LIMIT = 24 * 1024 * 1024;

function typedAsText(type: string): boolean {
  return /^text\//.test(type) || /(?:json|xml|svg|javascript|yaml|toml)/.test(type);
}

/** Bytes as the viewer's content shape: UTF-8 text when they are, base64 otherwise. */
export async function blobToFileContent(blob: Blob): Promise<FileContent> {
  const limit = typedAsText(blob.type) ? TYPED_TEXT_LIMIT : TEXT_LIMIT;
  const head = new Uint8Array(await blob.slice(0, limit + 1).arrayBuffer());
  if (head.length <= limit) {
    try {
      return { type: 'text', content: new TextDecoder('utf-8', { fatal: true }).decode(head) };
    } catch {
      // Not text: fall through to base64.
    }
  }
  const all = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < all.length; i += 0x8000) binary += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return { type: 'binary', content: btoa(binary), encoding: 'base64', mimeType: blob.type || undefined };
}

export async function readSessionDriveBlob(file: SessionDriveFile, signal?: AbortSignal): Promise<Blob> {
  const { blob } = await readDriveFile(file.driveId, file.path, signal);
  return typedDriveBlob(blob, file.path);
}

export async function readSessionDriveContent(file: SessionDriveFile, signal?: AbortSignal): Promise<FileContent> {
  return blobToFileContent(await readSessionDriveBlob(file, signal));
}
