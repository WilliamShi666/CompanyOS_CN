import { Skeleton } from '@kortix/ui/skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/goals.
 * Paints lightweight list chrome immediately on click and gives Next.js a
 * cacheable prefetch target under the dynamic `[id]` layout.
 */
export default function ProjectGoalsLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-hidden>
      <div className="border-border flex h-11 shrink-0 items-center justify-between border-b px-4">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-7 w-24 rounded-lg" />
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-3 p-6">
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
      </div>
    </div>
  );
}
