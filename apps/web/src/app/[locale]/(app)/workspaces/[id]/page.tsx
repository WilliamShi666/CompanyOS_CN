'use client';

import { useTranslations } from '@/i18n/use-translations';

import { ProjectHome } from '@kortix/ui/workspace';
import { isNewSessionRequested, uiRoutes } from '@kortix/ui';
import { useAccountState } from '@kortix/ui/internal/billing/index';
import {
  billingDialogArgs,
  resolveBillingState,
} from '@kortix/ui/internal/lib/billing/billing-gate-state';
import { useFreeGrantUnspent } from '@kortix/ui/internal/billing/index';
import { openSignupTrialCheckout } from '@/features/billing/signup-trial';
import { useAuth } from '@/features/providers/auth-provider';
import { useExperimentVariant } from '@/lib/analytics/experiments';
import { useProjectSendGate } from '@/hooks/projects/use-project-send-gate';
import { isBillingEnabled } from '@/lib/config';
import { useComposerPrefillStore } from '@kortix/ui/internal/stores/composer-prefill-store';
import { useUpgradeDialogStore } from '@kortix/ui/internal/stores/upgrade-dialog-store';
import { getProject } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';

import { resolveHomeLanding } from './home-landing';
import { promptFromSearchParams } from './prompt-from-search-params';

const FREE_ONBOARDING_UPGRADE_MODAL_KEY = 'kortix:free-onboarding-upgrade-modal-shown';

export default function ProjectIndexPage() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { id: projectId } = useParams<{ id: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // The bare project row (one database read), never the git-backed detail.
  const { data: projectRow } = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    enabled: !!projectId,
    ...contract('config'),
  });
  const projectAccountId = projectRow?.account_id ?? undefined;
  const { data: accountState } = useAccountState({ accountId: projectAccountId });
  const onboarded = Boolean(projectRow?.metadata?.onboarding_completed_at);
  // A workspace that may still start the signup trial ends its setup on the
  // trial Checkout; the return opens it (`SignupTrialReturnWatcher`). Offered
  // while the account state is unknown too, so the steps hold still and a
  // failed read never skips the card: the API has the last word, and with no
  // trial the setup ends as usual.
  const { signOut } = useAuth();
  const trialOffered = isBillingEnabled() && (!accountState || Boolean(accountState.signup_trial));
  // The setup asks for the workspace's name before the card in one arm of
  // `EXPERIMENTS.workspaceNameStep`. Read (and so exposed) only for a loaded
  // workspace still in its setup whose account the API offers the trial.
  const askName =
    useExperimentVariant('workspaceNameStep', {
      enabled: isBillingEnabled() && Boolean(projectRow && !onboarded && accountState?.signup_trial),
    }) === 'name_step';
  const onboardingCheckout = useMemo(
    () =>
      trialOffered && projectAccountId
        ? {
            open: () => openSignupTrialCheckout(projectId, projectAccountId),
            signOut: () => void signOut(),
            askName,
          }
        : undefined,
    [trialOffered, projectAccountId, projectId, signOut, askName],
  );
  const openUpgradeDialog = useUpgradeDialogStore((s) => s.openUpgradeDialog);
  // KRTX-4713: a further workspace on Free holds no free credits by design —
  // the person's grant sits unspent in their first workspace. Opening it must
  // never greet them with the Out-of-credits modal; the send gate owns the
  // modal on an actual blocked turn.
  const freeGrantUnspent = useFreeGrantUnspent(accountState);
  // The send itself is the package's (`useProjectHomeSend` inside
  // ProjectHome). This gate runs first and refuses a send the account cannot run.
  const beforeSend = useProjectSendGate(projectId);

  // Review is the workspace home (`resolveHomeLanding`), unless the person
  // asked for a new session (`?new=1`, `newSessionHref`) or came with a prompt
  // to send (`?q=`): then the composer, or the person's own space with Spaces
  // on. Latched at mount: the strip below removes `q`, and the landing must
  // not flip to Review then.
  const [cameWithPrompt] = useState(() => promptFromSearchParams(searchParams) !== null);
  const channels = useFeatureFlag(projectId, 'chat');
  const landing = resolveHomeLanding({
    flagLoading: channels.isLoading,
    channelsOn: channels.enabled,
    newSessionRequested: isNewSessionRequested(searchParams),
    promptPending: cameWithPrompt,
    setupPending: projectRow ? !onboarded : null,
  });
  const landingHref =
    landing.kind === 'space'
      ? `${uiRoutes().project(projectId)}/chat`
      : landing.kind === 'review'
        ? `${uiRoutes().project(projectId)}/review`
        : null;

  // One-time "you're on Free" onboarding pitch. Keyed off the SAME resolved
  // billing state every other surface uses — the old `tier_key === 'free'`
  // guess pitched the Free plan to paying accounts whose stored tier_key lagged
  // (the PR #5141 lesson).
  useEffect(() => {
    if (!isBillingEnabled() || !accountState || !projectAccountId) return;
    // Not over the setup: it ends on the trial's own Checkout.
    if (!onboarded) return;
    if (resolveBillingState(accountState) !== 'no_subscription') return;
    // The person's free credits are still unspent elsewhere (or the claimed
    // workspace's state has not loaded): no pitch on open.
    if (freeGrantUnspent !== false) return;

    const storageKey = `${FREE_ONBOARDING_UPGRADE_MODAL_KEY}:${projectAccountId}`;
    if (window.localStorage.getItem(storageKey) === '1') return;

    window.localStorage.setItem(storageKey, '1');
    openUpgradeDialog({
      ...billingDialogArgs('no_subscription', accountState, projectAccountId, tI18nComplete),
      trigger: 'free_pitch',
    });
  }, [accountState, projectAccountId, openUpgradeDialog, tI18nComplete, freeGrantUnspent, onboarded]);

  // `/workspaces/start?q=<prompt>` forwards its query string onto this route
  // unchanged (see `withCurrentQuery` in `../start/page.tsx`), landing here as
  // `/workspaces/<id>?q=<prompt>`. Seed the one-shot prefill store — ProjectHome
  // and the channel composer (space-view.tsx) consume it — then leave the URL
  // without `q` so a refresh doesn't re-seed the same prompt. `seededRef`
  // guards against re-seeding on every render once the navigation lands.
  // ONE effect owns both navigations from this page (the channel redirect and
  // the strip): two `router.replace` calls raced, and the strip could win.
  const seededRef = useRef(false);
  useEffect(() => {
    if (!projectId || landing.kind === 'wait') return;
    const prompt = seededRef.current ? null : promptFromSearchParams(searchParams);
    if (prompt) {
      seededRef.current = true;
      useComposerPrefillStore.getState().setPrefill(projectId, prompt);
    }
    // Not under the setup modal (`setup/page.tsx` renders this page beneath
    // it): leaving for the space would close the modal it was opened for.
    if (landingHref && !pathname.endsWith('/setup')) {
      router.replace(landingHref);
      return;
    }
    if (!prompt) return;

    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('q');
    const query = nextParams.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [searchParams, pathname, projectId, router, landing.kind, landingHref]);

  // Until the flag and the redirect resolve, draw nothing: home would mount,
  // flash and consume the `?q=` prefill before the redirect. Accepted cost:
  // one blank frame for a flag-off project on a cold detail load.
  if (landing.kind !== 'home') return null;
  return <ProjectHome projectId={projectId} beforeSend={beforeSend} onboarding onboardingCheckout={onboardingCheckout} />;
}
