import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/admin/**.
 * Gives Next.js a cacheable prefetch target for Workspace settings routes and
 * provides the loading fallback for deep detail subroutes.
 */
export default function ProjectAdminLoading() {
  return <CapabilitiesSkeleton />;
}
