'use client';

import type { DriveEntry } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { CaretRightIcon } from '@phosphor-icons/react';
import { type ReactNode, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '../../primitives/breadcrumb';
import { Button } from '../../primitives/button';
import { Checkbox } from '../../primitives/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { getFileIcon } from '../project/components/file-icon';
import {
  FILE_SCOPE_MAX_PATHS,
  type FileScope,
  coveredByPicks,
  fileScopeKind,
  isMemoryPath,
  ownRelativePath,
  togglePick,
} from './own-file-scope';
import { useDriveFolder, useProjectDrive } from './use-drives';

/**
 * Choosing which of one's own files a session sees needs `path_access` (the
 * API refuses a `file_scope` list without it) and Files (`drives`: without it
 * no session mounts the person's folder). Fail-closed while either loads.
 */
export function useFileScopeAvailable(projectId: string | null | undefined): boolean {
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  const drives = useFeatureFlag(projectId, 'drives').enabled;
  return pathAccess && drives;
}

/**
 * A scope in words: `value` as a menu row says it ("All your files"), `chip`
 * as one line with its subject ("Your files: 2 picked"). `undefined`: not
 * known yet, so no value is claimed.
 */
export function useFileScopeText() {
  const t = useTranslations('fileScope');
  const value = (scope: FileScope): string => {
    const kind = fileScopeKind(scope);
    if (kind === 'all') return t('all');
    if (kind === 'none') return t('none');
    return t('picked', { count: scope!.length });
  };
  const chip = (scope: FileScope | undefined): string => {
    if (scope === undefined) return t('label');
    const kind = fileScopeKind(scope);
    if (kind === 'all') return t('chipAll');
    if (kind === 'none') return t('chipNone');
    return t('chipPicked', { count: scope!.length });
  };
  return { value, chip };
}

/**
 * The three choices for which of a person's own files a session sees (flag
 * `path_access`, A6.7): all of them, none of them, or the ones picked in
 * `OwnFilesPicker`. `children` is the trigger. A choice calls `onChange` with
 * the scope it means; "Choose files…" opens the picker on the current picks.
 */
export function FileScopeMenu({
  projectId,
  value,
  onChange,
  align,
  picker,
  pending = false,
  children,
}: {
  projectId: string;
  /** What the trigger shows as chosen; `undefined` while it is not known. */
  value: FileScope | undefined;
  /** A promise (a save) keeps the picker open until it settles, and closes it once it resolves. */
  onChange: (scope: FileScope) => void | Promise<unknown>;
  align: 'start' | 'end';
  /** The picker's words: who sees the pick, and its confirm label. */
  picker: { description: string; confirmLabel: string };
  /** A save is in flight: the picker's confirm waits on it. */
  pending?: boolean;
  children: ReactNode;
}) {
  const t = useTranslations('fileScope');
  const [choosing, setChoosing] = useState(false);
  const kind = value === undefined ? undefined : fileScopeKind(value);
  // A failed save was reported where it failed; the menu keeps the value it shows.
  const pick = (scope: FileScope) => {
    const saving = onChange(scope);
    if (saving instanceof Promise) saving.catch(() => undefined);
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent align={align}>
          <DropdownMenuRadioGroup value={kind ?? ''}>
            <DropdownMenuRadioItem value="all" onSelect={() => pick(null)}>
              {t('all')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="none" onSelect={() => pick([])}>
              {t('none')}
            </DropdownMenuRadioItem>
            {/* A row, not a value: it opens the picker, also to change the current picks. */}
            <DropdownMenuRadioItem value="pick" onSelect={() => setChoosing(true)}>
              {t('choose')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <OwnFilesPicker
        open={choosing}
        onOpenChange={setChoosing}
        projectId={projectId}
        initial={kind === 'pick' ? value! : []}
        description={picker.description}
        confirmLabel={picker.confirmLabel}
        pending={pending}
        onConfirm={(paths) => {
          const saving = onChange(paths);
          if (saving instanceof Promise) saving.then(() => setChoosing(false), () => undefined);
          else setChoosing(false);
        }}
      />
    </>
  );
}

/**
 * Pick files and folders of the person's own Files folder. It browses the
 * folder the way Files lists it (`useDriveFolder`, what the person may see),
 * one level at a time. A picked folder covers what is in it. `Memory` is in
 * every scope: its row is checked and cannot be cleared.
 */
export function OwnFilesPicker({
  open,
  onOpenChange,
  projectId,
  initial,
  description,
  confirmLabel,
  pending = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  initial: readonly string[];
  description: string;
  confirmLabel: string;
  pending?: boolean;
  onConfirm: (paths: string[]) => void;
}) {
  return (
    <Modal open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      {/* Mounted per opening: the picks and the folder start fresh each time. */}
      {open ? (
        <PickerContent
          projectId={projectId}
          initial={initial}
          description={description}
          confirmLabel={confirmLabel}
          pending={pending}
          onCancel={() => onOpenChange(false)}
          onConfirm={onConfirm}
        />
      ) : null}
    </Modal>
  );
}

function PickerContent({
  projectId,
  initial,
  description,
  confirmLabel,
  pending,
  onCancel,
  onConfirm,
}: {
  projectId: string;
  initial: readonly string[];
  description: string;
  confirmLabel: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (paths: string[]) => void;
}) {
  const t = useTranslations('fileScope');
  const [picks, setPicks] = useState<string[]>(() => [...initial]);
  /** The folder on screen, relative to the person's own folder; '' is the folder itself. */
  const [here, setHere] = useState('');
  const drive = useProjectDrive(projectId);
  const own = drive.data?.personalFolder ?? null;
  const folder = useDriveFolder(drive.data?.driveId && own ? drive.data.driveId : null, own ? (here ? `${own}/${here}` : own) : '/');
  const crumbs = here ? here.split('/') : [];
  const full = picks.length >= FILE_SCOPE_MAX_PATHS;
  const hereCovered = here !== '' && (coveredByPicks(picks, here) || isMemoryPath(here));

  let list: ReactNode;
  if (drive.isLoading || (own && folder.isLoading)) {
    list = (
      <ul className="bg-popover divide-border divide-y overflow-hidden rounded-lg border" aria-busy>
        {['w-40', 'w-28', 'w-52'].map((width) => (
          <li key={width} className="flex min-h-10 items-center gap-3 px-4 py-2">
            <Skeleton className="size-4 rounded-md" />
            <Skeleton className={`h-4 ${width} rounded-md`} />
          </li>
        ))}
      </ul>
    );
  } else if (drive.isError || folder.isError || !own) {
    list = (
      <ErrorState
        size="sm"
        title={t('pickerLoadError')}
        action={
          <Button variant="outline" onClick={() => void (drive.isError || !own ? drive.refetch() : folder.refetch())}>
            {t('retry')}
          </Button>
        }
      />
    );
  } else {
    const entries = sortEntries(folder.data?.entries ?? []);
    list =
      entries.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('pickerEmpty')}</p>
      ) : (
        <ul className="bg-popover divide-border divide-y overflow-hidden rounded-lg border">
          {entries.map((entry) => {
            const rel = ownRelativePath(own, entry.path);
            if (!rel) return null;
            const memory = isMemoryPath(rel);
            const covered = memory || coveredByPicks(picks, rel);
            // Inside a picked folder or Memory, every row comes with its folder.
            const locked = memory || hereCovered || (!covered && full);
            const dir = entry.type === 'dir';
            const note = memory ? t('memoryAlways') : null;
            return (
              <li key={rel} className="hover:bg-hover flex min-h-10 items-center gap-3 pl-4 transition-colors duration-fast">
                <Checkbox
                  checked={covered}
                  disabled={locked}
                  onCheckedChange={() => setPicks((current) => togglePick(current, rel))}
                  aria-label={t('pick', { name: entry.name })}
                />
                <button
                  type="button"
                  disabled={!dir && locked}
                  onClick={() => (dir ? setHere(rel) : setPicks((current) => togglePick(current, rel)))}
                  aria-label={dir ? t('open', { name: entry.name }) : undefined}
                  className="flex min-h-10 min-w-0 flex-1 items-center gap-2 py-2 pr-4 text-left text-sm disabled:cursor-default"
                >
                  {getFileIcon(entry.name, { isDirectory: dir, className: 'size-4 shrink-0' })}
                  <span className="text-foreground min-w-0 flex-1 truncate">{entry.name}</span>
                  {note ? <span className="text-muted-foreground shrink-0 text-xs">{note}</span> : null}
                  {dir ? <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" /> : null}
                </button>
              </li>
            );
          })}
        </ul>
      );
  }

  return (
    <ModalContent className="lg:max-w-lg">
      <ModalHeader>
        <ModalTitle>{t('pickerTitle')}</ModalTitle>
        <ModalDescription>{description}</ModalDescription>
      </ModalHeader>
      <ModalBody className="max-h-[60vh] overflow-y-auto">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <Breadcrumb aria-label={t('pickerPath')} className="min-w-0">
            <BreadcrumbList className="sm:gap-1.5">
              <BreadcrumbItem>
                {crumbs.length ? (
                  <BreadcrumbLink asChild>
                    <button type="button" onClick={() => setHere('')}>
                      {t('pickerRoot')}
                    </button>
                  </BreadcrumbLink>
                ) : (
                  <BreadcrumbPage>{t('pickerRoot')}</BreadcrumbPage>
                )}
              </BreadcrumbItem>
              {crumbs.map((name, i) => (
                <BreadcrumbCrumb
                  key={crumbs.slice(0, i + 1).join('/')}
                  name={name}
                  last={i === crumbs.length - 1}
                  onOpen={() => setHere(crumbs.slice(0, i + 1).join('/'))}
                />
              ))}
            </BreadcrumbList>
          </Breadcrumb>
          <span className="text-muted-foreground shrink-0 text-xs tabular-nums" aria-live="polite">
            {t('picked', { count: picks.length })}
          </span>
        </div>
        {hereCovered ? <p className="text-muted-foreground text-xs">{t('insidePicked')}</p> : null}
        {list}
        {full ? <p className="text-muted-foreground text-xs">{t('pickerLimit', { max: FILE_SCOPE_MAX_PATHS })}</p> : null}
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
          {t('cancel')}
        </Button>
        <Button type="button" onClick={() => onConfirm(picks)} disabled={picks.length === 0 || pending} aria-busy={pending}>
          {pending ? <Loading /> : null}
          {confirmLabel}
        </Button>
      </ModalFooter>
    </ModalContent>
  );
}

function BreadcrumbCrumb({ name, last, onOpen }: { name: string; last: boolean; onOpen: () => void }) {
  return (
    <>
      <BreadcrumbSeparator>
        <CaretRightIcon />
      </BreadcrumbSeparator>
      <BreadcrumbItem className="min-w-0">
        {last ? (
          <BreadcrumbPage className="truncate">{name}</BreadcrumbPage>
        ) : (
          <BreadcrumbLink asChild>
            <button type="button" className="truncate" onClick={onOpen}>
              {name}
            </button>
          </BreadcrumbLink>
        )}
      </BreadcrumbItem>
    </>
  );
}

/** Folders first, then files, each by name: the order Files lists them in. */
function sortEntries(entries: readonly DriveEntry[]): DriveEntry[] {
  return entries
    .filter((entry) => entry.type === 'dir' || entry.type === 'file')
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
