'use client';

import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import type { FolderGrant, FolderLevel, FolderPrincipalType } from '@kortix/sdk';
import { UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { derivedFrom, grantKey, inProjectFolder, isDerivedGrant, levelBelow } from './folder-audience';

const FOLDER_LEVELS: FolderLevel[] = ['read', 'write', 'manage'];

export function folderName(path: string, root: string): string {
  return path === '/' ? root : (path.split('/').filter(Boolean).pop() ?? root);
}

/** A grant's avatar: a person's initials, or the team / agent / project glyph. */
export function GrantAvatar({ type, label }: { type: FolderPrincipalType; label: string }) {
  if (type === 'user') return <UserAvatar email={label} size="sm" />;
  // An agent grant's label is the agent's name: its pixel mark, on the `sm` tile's 22px.
  if (type === 'agent') return <AgentMark slug={label} size={14} tile={22} />;
  return <EntityAvatar icon={type === 'group' ? UsersIcon : UsersThreeIcon} label={label} size="sm" />;
}

/** One row of an access list, the same row the agent and account share dialogs draw. */
export function AccessRow({
  avatar,
  label,
  meta,
  action,
  muted = false,
}: {
  avatar: ReactNode;
  label: string;
  meta?: string;
  action?: ReactNode;
  muted?: boolean;
}) {
  return (
    <li className="bg-popover flex items-center gap-2.5 rounded-lg border px-3 py-2">
      {avatar}
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-sm font-medium', muted ? 'text-muted-foreground' : 'text-foreground')}>
          {label}
        </span>
        {meta ? <span className="text-muted-foreground block truncate text-xs">{meta}</span> : null}
      </span>
      {action}
    </li>
  );
}

/**
 * The caller's own access that Kortix derives on each request (`grantId:
 * null`): why it exists and its level, with no control. No row stores it, so
 * nothing here changes or removes it.
 */
export function DerivedAccessRow({ grant }: { grant: FolderGrant }) {
  const t = useTranslations('drives');
  const { user } = useAuth();
  return (
    <AccessRow
      avatar={<GrantAvatar type={grant.principalType} label={grant.label} />}
      label={grant.principalId === user?.id ? t('you') : grant.label}
      meta={t(derivedFrom(grant) === 'repository' ? 'followsRepository' : 'givenByKortix')}
      action={<span className="text-muted-foreground shrink-0 text-xs">{t(`level.${grant.level}`)}</span>}
    />
  );
}

/**
 * Why a folder cannot be shared here: `/Project` follows repository access;
 * any other such folder holds the tree together. Under it, the caller's own
 * access Kortix derives there or above it (`grantId: null`).
 */
export function NotGrantableNote({ path, grants, textClassName }: { path: string; grants: readonly FolderGrant[]; textClassName: string }) {
  const t = useTranslations('drives');
  const derived = grants.filter(isDerivedGrant);
  return (
    <div className="space-y-2">
      <p className={textClassName}>{t(inProjectFolder(path) ? 'projectFolderNotGrantable' : 'notGrantable')}</p>
      {derived.length > 0 ? (
        <ul className="space-y-2">
          {derived.map((g) => (
            <DerivedAccessRow key={grantKey(g)} grant={g} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * A grant's level: Can view, Can edit, Can share. `allowNone` adds No access
 * first (a general access row); `floor` disables the levels below what a
 * folder above already gives. `wide` fits every label (the config dialog).
 */
export function LevelSelect<L extends FolderLevel | 'none' = FolderLevel>({
  value,
  onChange,
  disabled,
  label,
  allowNone = false,
  floor = 'none',
  wide = false,
}: {
  value: L;
  onChange: (level: L) => void;
  disabled?: boolean;
  label: string;
  allowNone?: boolean;
  floor?: FolderLevel | 'none';
  wide?: boolean;
}) {
  const t = useTranslations('drives');
  const options: Array<FolderLevel | 'none'> = allowNone ? ['none', ...FOLDER_LEVELS] : FOLDER_LEVELS;
  return (
    <Select value={value} onValueChange={(v) => onChange(v as L)} disabled={disabled}>
      <SelectTrigger size="md" className={cn(wide ? 'w-32' : 'w-28', 'shrink-0')} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((l) => (
          <SelectItem key={l} value={l} disabled={levelBelow(l, floor)}>
            {l === 'none' ? t('folderShare.noAccess') : t(`level.${l}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
