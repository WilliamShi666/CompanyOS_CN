import { cn } from '../../lib/utils';

/**
 * Review's loading placeholders. Each is drawn in the shape of what replaces
 * it (the change page, its outputs), so nothing moves when the data lands.
 * One highlight crosses the whole view (`.kx-skeleton-group` in
 * components.css); with reduced motion the blocks stay solid and still.
 */
function Bone({ className }: { className?: string }) {
  return <div aria-hidden className={cn('kx-skeleton rounded-md', className)} />;
}

/**
 * The outputs while the change's files load: the main output's card, then
 * one row per other file (at most 3), in the "N more" list's own shape.
 * Shown only when the change reports files; text-only changes show nothing.
 */
export function ReviewOutputsSkeleton({ count, grouped = true }: { count: number; grouped?: boolean }) {
  const rows = Math.min(Math.max(count - 1, 0), 3);
  return (
    <div
      data-pane-part="outputs-loading"
      role="status"
      aria-busy="true"
      className={cn('space-y-4', grouped && 'kx-skeleton-group')}
    >
      <div className="overflow-hidden rounded-xl border">
        <Bone className="h-72 rounded-none" />
        <div className="flex items-center gap-2.5 border-t px-3 py-2.5">
          <Bone className="size-4 rounded-sm" />
          <Bone className="h-3.5 w-44" />
          <Bone className="h-3.5 w-8" />
        </div>
      </div>
      {rows > 0 ? (
        <div className="space-y-1.5">
          <Bone className="h-3.5 w-14" />
          <div className="divide-border divide-y overflow-hidden rounded-xl border">
            {Array.from({ length: rows }, (_, i) => (
              <div key={i} className="flex items-center gap-2.5 px-3 py-2.5">
                <Bone className="size-4 rounded-sm" />
                <Bone className={cn('h-3.5', i % 2 ? 'w-36' : 'w-48')} />
                <Bone className={cn('h-3.5', i % 2 ? 'w-40' : 'w-28')} />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The change page before its item is known: title, the property chips, the
 * agent line, the question, and one output, in the page's own column.
 */
export function ReviewPageSkeleton() {
  return (
    <div
      data-testid="review-page-skeleton"
      role="status"
      aria-busy="true"
      className="kx-skeleton-group mx-auto w-full max-w-2xl px-6 pt-8 pb-12"
    >
      <div className="space-y-3">
        <Bone className="h-6 w-3/5" />
        <div className="flex items-center gap-3">
          <Bone className="h-6 w-16 rounded-md" />
          <Bone className="h-4 w-20" />
          <Bone className="h-4 w-12" />
        </div>
      </div>
      <div className="mt-8 space-y-4">
        <div className="flex items-center gap-2">
          <Bone className="size-5 rounded-md" />
          <Bone className="h-4 w-14" />
          <Bone className="h-4 w-16" />
        </div>
        <div className="space-y-2">
          <Bone className="h-5 w-1/2" />
          <Bone className="h-4 w-4/5" />
        </div>
        <ReviewOutputsSkeleton count={3} grouped={false} />
      </div>
    </div>
  );
}
