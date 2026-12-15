import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { workspaceSettingsMetadata } from '@/features/workspace/project-admin/workspace-settings-metadata';
import { AdminLayoutShell } from './admin-layout-shell';

type AdminLayoutProps = { children: ReactNode; params: Promise<{ id: string }> };

/**
 * Workspace settings' tab title: "<Section> · Workspace settings · <workspace>".
 * The pages are client components, so the title lives in layouts: this one
 * sets the template, each section's layout fills in its label.
 *
 * `AdminLayoutShell` keeps `ProjectAdminRoute` (`SettingsFrame` +
 * `ProjectAdminDashboard`) mounted across section tab switches.
 */
export async function generateMetadata({ params }: AdminLayoutProps): Promise<Metadata> {
  const { id } = await params;
  return workspaceSettingsMetadata(id);
}

export default async function WorkspaceSettingsLayout({ children, params }: AdminLayoutProps) {
  const { id } = await params;
  return <AdminLayoutShell projectId={id}>{children}</AdminLayoutShell>;
}
