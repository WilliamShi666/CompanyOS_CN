'use client';

import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { listWorkspaceGoals } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { TargetIcon } from '@phosphor-icons/react';

import { uiRoutes } from '../../../lib/routes';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { useTranslations } from '../../../i18n';
import { useUiPathname } from '../../../providers/ui-provider';

/** The Goals row shows only with the `goals` flag on. */
export function useGoalsRowVisible(projectId: string | undefined): boolean {
  return useFeatureFlag(projectId, 'goals').enabled;
}

/** The Goals row. No count: only Review shows a count in the sidebar. */
export function ProjectGoalsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const queryClient = useQueryClient();
  const visible = useGoalsRowVisible(projectId);

  const prefetchGoals = useCallback(() => {
    if (!projectId) return;
    void queryClient.prefetchQuery({
      queryKey: qk.project.goals(projectId),
      queryFn: () => listWorkspaceGoals(projectId),
      ...contract('inventory'),
    });
  }, [projectId, queryClient]);

  const href = projectId ? uiRoutes().goals(projectId) : null;
  if (!href || !visible) return null;
  return (
    <ProjectNavRow
      active={pathname?.startsWith(href) === true}
      label={t('goals')}
      href={href}
      prefetch
      onIntent={prefetchGoals}
    >
      <span className="shrink-0">
        <TargetIcon />
      </span>
      {t('goals')}
    </ProjectNavRow>
  );
}
