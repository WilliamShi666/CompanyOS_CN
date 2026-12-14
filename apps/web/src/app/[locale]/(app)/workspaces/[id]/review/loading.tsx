import { Skeleton } from '@kortix/ui/skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/review.
 * Paints lightweight list chrome immediately on click and gives Next.js a
 * cacheable prefetch target under the dynamic `[id]` layout.
 */
export default function ProjectReviewLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-hidden>
      <div className="border-border flex h-11 shrink-0 items-center justify-between border-b px-4">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-7 w-28 rounded-lg" />
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-2 p-6">
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
      </div>
    </div>
  );
}
