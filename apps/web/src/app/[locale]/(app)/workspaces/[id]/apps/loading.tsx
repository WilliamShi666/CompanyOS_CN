import { Skeleton } from '@kortix/ui/skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/apps.
 * Paints lightweight grid chrome immediately on click and gives Next.js a
 * cacheable prefetch target under the dynamic `[id]` layout.
 */
export default function ProjectAppsLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-hidden>
      <div className="border-border flex h-11 shrink-0 items-center justify-between border-b px-4">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-7 w-24 rounded-lg" />
      </div>
      <div className="grid grid-cols-1 gap-4 p-6 sm:grid-cols-2 lg:grid-cols-3">
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
      </div>
    </div>
  );
}
