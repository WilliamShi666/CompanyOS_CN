'use client';

import { openCommandPalette } from '@kortix/ui/internal/layout/open-command-palette';
import { useAppsModalStore } from '@kortix/ui/internal/stores/apps-modal-store';
import { ProjectSidebar } from '@kortix/ui/workspace';
import { HelpMenu } from '@/features/layout/help-menu/help-menu';
import { WORKSPACE_SETTINGS_RAIL_HOST } from '@/features/workspace/project-admin/workspace-settings-host';
import { WorkspaceSwitcher } from '@/features/workspace/project-sidebar/workspace-switcher';
import { memo } from 'react';

/**
 * The sidebar's Download app and phone app cards open Apps and extensions,
 * the app's one download surface (KRTX-5116). Module-level, so the sidebar
 * gets one stable callback.
 */
const openAppsModal = () => useAppsModalStore.getState().setOpen(true);

/**
 * The project sidebar, as the project shell mounts it. Memoized on the project:
 * the shell renders on every navigation (new layout `children`, then its route
 * hooks), and each of those renders re-rendered the whole sidebar. The sidebar
 * reads the pathname and its own data itself (KRTX-5749).
 */
export const ProjectShellSidebar = memo(function ProjectShellSidebar({ projectId }: { projectId: string }) {
  return (
    <ProjectSidebar
      projectId={projectId}
      menu={<WorkspaceSwitcher projectId={projectId} />}
      help={<HelpMenu />}
      onOpenSearch={openCommandPalette}
      onOpenDownloadApp={openAppsModal}
      settingsHost={WORKSPACE_SETTINGS_RAIL_HOST}
    />
  );
});
