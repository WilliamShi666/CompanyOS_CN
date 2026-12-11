'use client';

// Account session oversight toggle on the Settings tab. Off by default.
// When ON, account owners and admins can open EVERY session in the account,
// members' private ones included, and every person's own Drive folder; they
// find them on the project's Sessions page and under Files. Every flip and every session opened this way is in the audit log.
//
// Only an account OWNER may change it (`can_change`): an admin must not be
// able to grant themselves read access to everyone's work. Everyone else sees
// the switch in its real state, disabled, with the reason.
//
// A bare `SettingsRow` — mount it inside a `SettingsRowGroup`, like
// `MfaRequiredCard`. Both directions confirm first: turning it on exposes
// private work, turning it off takes access away from admins. The switch never
// moves optimistically; the confirmed server response writes the cache and
// invalidates the query so every consumer updates immediately.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ConfirmDialog } from '../../primitives/confirm-dialog';
import Loading from '../../primitives/loading';
import { SettingsRow } from '../../primitives/settings-row';
import { Skeleton } from '../../primitives/skeleton';
import { STATUS_TEXT } from '../../primitives/status';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { getSessionOversight, setSessionOversight, type SessionOversightStatus } from '@kortix/sdk';

export const sessionOversightQueryKey = (accountId: string) =>
  ['iam-session-oversight', accountId] as const;

export function SessionOversightCard({ accountId }: { accountId: string }) {
  const t = useTranslations('sessionOversight');
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: sessionOversightQueryKey(accountId),
    queryFn: () => getSessionOversight(accountId),
    staleTime: 30_000,
  });

  const flipMutation = useMutation({
    mutationFn: (enabled: boolean) => setSessionOversight(accountId, enabled),
    onMutate: () => {
      setConfirmError(null);
    },
    onSuccess: (res) => {
      queryClient.setQueryData<SessionOversightStatus>(sessionOversightQueryKey(accountId), (prev) => ({
        enabled: res.enabled,
        can_change: prev?.can_change ?? true,
      }));
      void queryClient.invalidateQueries({ queryKey: sessionOversightQueryKey(accountId) });
      successToast(res.enabled ? t.raw('enabledToast') : t.raw('disabledToast'));
      setConfirmError(null);
      setConfirmOpen(false);
    },
    onError: (err: Error) => {
      const message = err.message || t.raw('failedToast');
      setConfirmError(message);
      errorToast(message);
    },
  });

  const status = statusQuery.data;
  const enabled = status?.enabled ?? false;
  const canChange = status?.can_change ?? false;

  return (
    <>
      <SettingsRow
        data-settings-search-id="security-oversight"
        label={t.raw('label')}
        description={status && !canChange ? t.raw('ownerOnlyDescription') : t.raw('description')}
      >
        {statusQuery.isLoading ? (
          <Skeleton className="h-5 w-9 shrink-0 rounded-full" />
        ) : (
          <>
            {flipMutation.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
            <Switch
              checked={enabled}
              onCheckedChange={() => {
                setConfirmError(null);
                setConfirmOpen(true);
              }}
              disabled={!canChange || flipMutation.isPending}
              aria-label={t.raw('label')}
              className="shrink-0"
            />
          </>
        )}
      </SettingsRow>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(v) => {
          if (!flipMutation.isPending) {
            setConfirmError(null);
            setConfirmOpen(v);
          }
        }}
        title={enabled ? t.raw('disableTitle') : t.raw('enableTitle')}
        description={
          <>
            {enabled ? t.raw('disableDescription') : t.raw('enableDescription')}
            {confirmError ? (
              <span role="alert" className={cn('mt-2 block text-xs', STATUS_TEXT.destructive)}>
                {confirmError}
              </span>
            ) : null}
          </>
        }
        confirmLabel={enabled ? t.raw('disableConfirm') : t.raw('enableConfirm')}
        confirmVariant={enabled ? 'default' : 'destructive'}
        isPending={flipMutation.isPending}
        onConfirm={() => flipMutation.mutate(!enabled)}
      />
    </>
  );
}
