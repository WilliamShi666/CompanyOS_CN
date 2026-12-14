'use client';

import { listWorkspaces } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { uiRoutes } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { invalidateAccountState } from '@kortix/ui/internal/billing/index';
import { useComposerPrefillStore } from '@kortix/ui/internal/stores/composer-prefill-store';
import { firstChatHref, useFirstChatStore } from '@kortix/ui/internal/stores/first-chat-store';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import Loading from '@kortix/ui/loading';
import { errorToast, infoToast, successToast } from '@kortix/ui/toast';
import { useQueryClient } from '@tanstack/react-query';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { refreshModelAvailability, stripParam } from '@/features/billing/billing-return';
import { useAuth } from '@/features/providers/auth-provider';
import { forgetOnboardingDraft, sendHeldInvites } from '@kortix/ui/workspace/home/onboarding-draft';
import { forgetSignupChannel } from '@kortix/ui/workspace/home/workspace-onboarding-steps';
import { useTranslations } from '@/i18n/use-translations';
import { fireConfetti } from '@/lib/confetti';
import {
  SIGNUP_TRIAL_CANCELED_PARAM,
  SIGNUP_TRIAL_PARAM,
  openSignupTrialCheckout,
  readySignupTrialWorkspace,
  waitForTrialStart,
} from './signup-trial';

/** What the return shows over the held workspace page. */
type Screen = 'setting_up' | 'pending' | 'failed' | 'offer' | null;

/**
 * Back from the signup trial's Checkout, on `/workspaces/<id>` (KRTX-5516).
 *
 * `?signup_trial=<account>`: confetti, and "Setting up your workspace" over
 * the page. Once the server has the trial, the workspace is ready
 * (`readySignupTrialWorkspace`) and the teammates named in the setup are
 * invited. On its first visit it opens on its first chat, which starts the
 * onboarding by itself (KRTX-5732); a workspace already onboarded (a reopened
 * Checkout return, the left-Checkout path below) opens on its home, and
 * nothing is sent. `ProjectAccessBoundary` holds its pending frame while the
 * marker is in the URL; the marker goes only once the workspace is ready, so
 * a reload tries again. A trial that has not arrived or a setup that failed
 * shows Try again in place: the person is never left on a bare loader.
 *
 * `?signup_trial_canceled=<account>`: the Checkout was left, nothing started.
 * A workspace still in its setup shows that setup again, on the step that
 * opened the Checkout, and a toast says nothing was charged. One already
 * onboarded opens on its home, and the toast offers the trial again. A first
 * workspace with no repository (a Checkout opened before 2026-12-14) is hidden
 * until it pays, so the offer stays on screen instead.
 * Mount once, app-wide, inside Suspense (it reads search params).
 */
export function SignupTrialReturnWatcher() {
  const t = useTranslations('signupTrial');
  const tFirstChat = useTranslations('firstChat');
  const tCommon = useTranslations('hardcodedUi.i18nComplete');
  const { signOut } = useAuth();
  const searchParams = useSearchParams();
  const params = useParams<{ id?: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const handled = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>(null);
  const [starting, setStarting] = useState(false);

  const routeId = params?.id;
  const started = searchParams.get(SIGNUP_TRIAL_PARAM);
  const canceled = searchParams.get(SIGNUP_TRIAL_CANCELED_PARAM);
  const accountId = started ?? canceled;

  const finishStarted = useCallback(
    async (account: string, route: string) => {
      setScreen('setting_up');
      if (!(await waitForTrialStart(account))) {
        setScreen('pending');
        return;
      }
      const ready = await readySignupTrialWorkspace(account);
      if (!ready) {
        setScreen('failed');
        return;
      }
      const { projectId, firstVisit } = ready;
      void sendHeldInvites(projectId).then((refused) => {
        if (refused.length > 0) errorToast(t('invitesFailed', { emails: refused.join(', ') }));
      });
      forgetOnboardingDraft(projectId);
      forgetSignupChannel();
      invalidateAccountState(queryClient, true, true, account);
      void refreshModelAvailability(queryClient);
      await queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
      successToast(t('startedTitle'), { description: t('startedDescription') });
      if (!firstVisit) {
        setScreen(null);
        if (projectId !== route) router.replace(uiRoutes().project(encodeURIComponent(projectId)));
        else stripParam(SIGNUP_TRIAL_PARAM);
        return;
      }
      // The workspace's first visit starts the onboarding (KRTX-5732): the
      // first chat opens with the kickoff queued, and its composer sends it
      // once a model can run it (`'when-ready'`; with no model it waits under
      // the Connect rows). The first chat's address carries no trial marker,
      // so the marker goes too, and this screen with it: lifted any earlier,
      // the usual home shows until the first chat's address is in. On the
      // workspace already open that address needs no page load.
      useFirstChatStore.getState().start(projectId);
      const firstChat = firstChatHref(projectId);
      if (projectId === route) {
        const { pathname, origin } = window.location;
        window.history.replaceState(null, '', pathname + new URL(firstChat, origin).search);
      } else router.replace(firstChat);
      useComposerPrefillStore.getState().setPrefill(projectId, tFirstChat('kickoff'), { submit: 'when-ready' });
    },
    [queryClient, router, t, tFirstChat],
  );

  const finishCanceled = useCallback(
    async (account: string) => {
      const workspace = (await listWorkspaces().catch(() => [])).find((row) => row.account_id === account);
      if (!workspace) {
        setScreen('offer');
        return;
      }
      await queryClient.invalidateQueries({ queryKey: qk.project.summary(workspace.project_id) });
      if (workspace.project_id !== routeId) router.replace(uiRoutes().project(encodeURIComponent(workspace.project_id)));
      else stripParam(SIGNUP_TRIAL_CANCELED_PARAM);
      if (!workspace.metadata?.onboarding_completed_at) {
        infoToast(t('canceledTitle'), { description: t('canceledDescription') });
        return;
      }
      infoToast(t('canceledTitle'), {
        description: t('canceledDescription'),
        duration: Infinity,
        actions: [{ label: t('startAction'), onClick: () => void openSignupTrialCheckout(workspace.project_id, account) }],
      });
    },
    [queryClient, routeId, router, t],
  );

  useEffect(() => {
    if (!routeId || !accountId || handled.current === accountId) return;
    handled.current = accountId;
    if (started) {
      fireConfetti();
      void finishStarted(accountId, routeId).catch(() => setScreen('failed'));
      return;
    }
    void finishCanceled(accountId).catch(() => setScreen('offer'));
  }, [accountId, finishCanceled, finishStarted, routeId, started]);

  if (!screen || !accountId || !routeId) return null;

  const retry = () => void finishStarted(accountId, routeId).catch(() => setScreen('failed'));
  const startTrial = () => {
    setStarting(true);
    void openSignupTrialCheckout(routeId, accountId)
      .then((opened) => {
        if (!opened) errorToast(t('offerFailed'));
      })
      .catch(() => errorToast(t('offerFailed')))
      .finally(() => setStarting(false));
  };

  const copy = {
    setting_up: { title: t('setupTitle'), description: t('setupDescription') },
    pending: { title: t('pendingTitle'), description: t('pendingDescription') },
    failed: { title: t('setupFailedTitle'), description: t('setupFailedDescription') },
    offer: { title: t('canceledTitle'), description: t('canceledDescription') },
  }[screen];

  return (
    <div
      className="bg-background fixed inset-0 z-50 flex items-center justify-center p-6"
      data-slot="signup-trial-return"
      data-screen={screen}
      role={screen === 'failed' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <KortixLogo size={28} variant="icon" className="text-foreground" aria-hidden="true" />
        <div className="space-y-1">
          <h1 className="text-foreground text-base font-medium">{copy.title}</h1>
          <p className="text-muted-foreground text-sm">{copy.description}</p>
        </div>
        {screen === 'setting_up' ? <Loading className="size-4" /> : null}
        {screen === 'pending' || screen === 'failed' ? (
          <Button type="button" onClick={retry}>
            {t('retryAction')}
          </Button>
        ) : null}
        {screen === 'offer' ? (
          <div className="flex flex-col items-center gap-1">
            <Button type="button" onClick={startTrial} disabled={starting} aria-busy={starting || undefined}>
              {starting ? <Loading className="size-3.5" /> : null}
              {t('startAction')}
            </Button>
            {/* The card is required: the way out is to leave, not a workspace without it. */}
            <Button
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void signOut()}
            >
              {tCommon('text48f0d3d397d4')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
