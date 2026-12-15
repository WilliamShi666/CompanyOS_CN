'use client';

import { useSelectedLayoutSegments } from 'next/navigation';
import type { ReactNode } from 'react';

import { parseDatasetSegments } from '@kortix/ui/customize/evals/eval-meta';
import {
  decodeSegment,
  ProjectAdminRoute,
} from '@/features/workspace/project-admin/project-admin-route';

/**
 * Persistent Workspace settings shell mounted once in `admin/layout.tsx`.
 * Keeps `SettingsFrame` and `ProjectAdminDashboard` mounted across section
 * switches (`agents` ↔ `skills` ↔ `connectors` ↔ `models` ↔ …) instead of
 * unmounting and remounting the entire dashboard on every tab change.
 *
 * Deep detail routes (`/admin/agents/[name]`, `/admin/connectors/[app]`,
 * `/admin/eval-jobs/[jobId]`, `/admin/eval-tasks/[taskId]`,
 * `/admin/eval-datasets/[...ref]`) render their page in `content={children}`;
 * section root pages return `null` so `ProjectAdminDashboard` renders the
 * active section pane directly.
 */
export function AdminLayoutShell({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const segments = useSelectedLayoutSegments();
  const section = segments[0] ? decodeSegment(segments[0]) : undefined;
  const hasDetailSegment = segments.length > 1;
  // Next.js 16 `useSelectedLayoutSegments()` returns catch-all `[...ref]` segments
  // slash-joined (e.g. `['eval-datasets', 'suite/smoke']`). Split on `'/'` and guard
  // against malformed URI escapes so invalid `/admin/eval-datasets/...` refs fall back
  // to the section's list view instead of crashing the shell.
  const isValidDatasetDetail = (() => {
    if (!hasDetailSegment || section !== 'eval-datasets') return true;
    const datasetSegments = segments.slice(1).flatMap((s) => s.split('/'));
    try {
      return parseDatasetSegments(datasetSegments, null) !== null;
    } catch {
      return false;
    }
  })();
  const isDeepDetail = hasDetailSegment && isValidDatasetDetail;
  const agentPage = section === 'agents' && isDeepDetail;

  return (
    <>
      <ProjectAdminRoute
        projectId={projectId}
        section={section}
        agentPage={agentPage}
        content={isDeepDetail ? children : undefined}
      />
      {isDeepDetail ? null : <div hidden>{children}</div>}
    </>
  );
}
