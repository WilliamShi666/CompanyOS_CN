import { ProjectFilesSkeleton } from '@kortix/ui/workspace/layout/project-files-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/drive.
 * Paints Drive chrome immediately on click and gives Next.js a cacheable
 * prefetch target under the dynamic `[id]` layout.
 */
export default function ProjectDriveLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProjectFilesSkeleton />
    </div>
  );
}
