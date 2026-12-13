import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createMockCreditAccount,
  createMockStripeCheckoutSession,
  createMockStripeClient,
  createMockStripeEvent,
  createMockStripeInvoice,
  createMockStripeSubscription,
  fakeWallet,
  mockRegistry,
  registerGlobalMocks,
  registerWalletMock,
  resetMockRegistry,
} from './mocks';

registerGlobalMocks();
registerWalletMock();

// The person's free-credit claim and the account default model writes.
let claimAccount: string | null = null;
const modelPreferences: Array<{ accountId: string; scope: string; model: string; onlyIfAbsent?: boolean }> = [];
const claims = await import('../../billing/services/free-credit-claims');
mock.module('../../billing/services/free-credit-claims', () => ({
  ...claims,
  freeCreditClaimAccount: async () => claimAccount,
}));
const preferences = await import('../../repositories/model-preferences');
mock.module('../../repositories/model-preferences', () => ({
  ...preferences,
  upsertAccountModelPreference: async (input: (typeof modelPreferences)[number]) => {
    modelPreferences.push(input);
  },
}));
const managedModels = await import('../../llm-gateway/models/managed-models');
mock.module('../../llm-gateway/models/managed-models', () => ({
  ...managedModels,
  getRuntimeManagedModel: (id: string) => (id === 'ergo-1.0' ? { id } : undefined),
}));

// The account lock: a pass-through, or (serializeLocks) one holder per account
// at a time like the real advisory lock, for the concurrent-request test.
let serializeLocks = false;
const lockTails = new Map<string, Promise<unknown>>();
const concurrency = await import('../../billing/services/webhook-concurrency');
mock.module('../../billing/services/webhook-concurrency', () => ({
  ...concurrency,
  withAccountLock: <T>(accountId: string, fn: () => Promise<T>): Promise<T> => {
    if (!serializeLocks) return fn();
    const run = (lockTails.get(accountId) ?? Promise.resolve()).then(fn);
    lockTails.set(accountId, run.catch(() => undefined));
    return run;
  },
}));

const { processStripeWebhook } = await import('../../billing/services/webhooks');
const { previewPlan, setPlan, startSignupTrial } = await import('../../billing/services/subscriptions');
const { config } = await import('../../config');
const { resolveCreditsPriceId } = await import('../../billing/services/tiers');
const mutableConfig = config as { KORTIX_SIGNUP_TRIAL_ENABLED?: boolean };

const NOW = Math.floor(Date.now() / 1000);
const TRIAL_END = NOW + 7 * 86400;
const ACCOUNT = 'acc_test_123';

/** The subscription a signup-trial Checkout creates: $50 plan, 7 days of trial. */
function trialSubscription(overrides: Record<string, unknown> = {}) {
  return createMockStripeSubscription({
    id: 'sub_trial_1',
    status: 'trialing',
    current_period_start: NOW,
    current_period_end: TRIAL_END,
    trial_end: TRIAL_END,
    items: { data: [{ id: 'si_trial_1', quantity: 5000, price: { id: 'price_test_123', unit_amount: 1, currency: 'usd' } }] },
    metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    ...overrides,
  });
}

/** A brand-new first workspace: Free, never subscribed. */
const freshFreeAccount = () =>
  createMockCreditAccount({ tier: 'free', planMonthlyUsd: null, stripeSubscriptionId: null, stripeSubscriptionStatus: null });

async function deliver(type: string, object: unknown) {
  const event = createMockStripeEvent(type, object);
  mockRegistry.stripeClient.webhooks.constructEvent = () => event;
  await processStripeWebhook(JSON.stringify(event), 'sig');
}

beforeEach(() => {
  fakeWallet.calls.grant.length = 0;
  fakeWallet.calls.reset.length = 0;
  modelPreferences.length = 0;
  resetMockRegistry();
  mockRegistry.stripeClient = createMockStripeClient();
  mockRegistry.getCreditAccount = async () => freshFreeAccount();
  mockRegistry.updateCreditAccount = async () => {};
  mockRegistry.upsertCreditAccount = async () => {};
  mockRegistry.upsertCustomer = async () => {};
  mockRegistry.getCustomerByStripeId = async () => ({ id: 'cus_test_123', accountId: ACCOUNT, provider: 'stripe', active: true });
  mockRegistry.getCustomerByAccountId = async () => ({ id: 'cus_test_123', accountId: ACCOUNT, provider: 'stripe', active: true });
  claimAccount = ACCOUNT;
  mutableConfig.KORTIX_SIGNUP_TRIAL_ENABLED = true;
  serializeLocks = false;
  lockTails.clear();
});

describe('signup trial webhooks', () => {
  test('the trial checkout (no payment) activates with 500 trial credits, not the $50 plan grant', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();
    await deliver('checkout.session.completed', createMockStripeCheckoutSession({
      subscription: 'sub_trial_1',
      payment_status: 'no_payment_required',
      amount_total: 0,
      metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    }));

    expect(fakeWallet.calls.grant).toHaveLength(0);
    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0]).toMatchObject({
      accountId: ACCOUNT,
      amount: 5,
      key: { event: 'subscription_activation:sub_trial_1' },
    });
    expect(modelPreferences).toEqual([{ accountId: ACCOUNT, scope: 'account', model: 'ergo-1.0', onlyIfAbsent: true }]);
  });

  test('subscription.created for the trial grants the same keyed 500 credits, never the plan allowance', async () => {
    await deliver('customer.subscription.created', trialSubscription());

    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0]).toMatchObject({ amount: 5, key: { event: 'subscription_activation:sub_trial_1' } });
    expect(modelPreferences.map((row) => row.model)).toEqual(['ergo-1.0']);
  });

  test('the $0 first invoice of the trial grants the same keyed 500 credits', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_0',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_create',
      amount_total: 0,
      amount_paid: 0,
    }));

    expect(fakeWallet.calls.grant).toHaveLength(0);
    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[5, 'subscription_activation:sub_trial_1']]);
  });

  test('the first paid renewal after the trial grants the plan: 5,000 credits', async () => {
    mockRegistry.getCreditAccount = async () => createMockCreditAccount({
      tier: 'credits',
      planMonthlyUsd: '50',
      stripeSubscriptionId: 'sub_trial_1',
      lastRenewalPeriodStart: NOW,
    });
    mockRegistry.stripeClient.subscriptions.retrieve = async () =>
      trialSubscription({ status: 'active', current_period_start: TRIAL_END, current_period_end: TRIAL_END + 30 * 86400 });
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_end',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_cycle',
      period_start: NOW,
      period_end: TRIAL_END,
    }));

    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0].key).toEqual({ event: 'in_trial_end' });
    // 5,000 plan credits plus at most the trial's leftover (the mock wallet's 80-credit expiring bucket is capped at $50).
    expect(fakeWallet.calls.reset[0].amount).toBeGreaterThanOrEqual(50);
    expect(modelPreferences).toHaveLength(0);
  });

  test('every activation path keeps the account trialing with auto top-up off, so Billing shows the first charge', async () => {
    const statuses: unknown[] = [];
    const autoTopup: unknown[] = [];
    const record = async (_id: string, data: { stripeSubscriptionStatus?: unknown; autoTopupEnabled?: unknown }) => {
      if ('stripeSubscriptionStatus' in data) statuses.push(data.stripeSubscriptionStatus);
      if ('autoTopupEnabled' in data) autoTopup.push(data.autoTopupEnabled);
    };
    mockRegistry.updateCreditAccount = record;
    mockRegistry.upsertCreditAccount = record;
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();

    await deliver('customer.subscription.created', trialSubscription());
    await deliver('checkout.session.completed', createMockStripeCheckoutSession({
      subscription: 'sub_trial_1',
      payment_status: 'no_payment_required',
      amount_total: 0,
      metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    }));
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_0',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_create',
      amount_total: 0,
      amount_paid: 0,
    }));

    expect(statuses.length).toBeGreaterThanOrEqual(3);
    expect(new Set(statuses)).toEqual(new Set(['trialing']));
    // "No charge today": the trial never turns on auto top-up.
    expect(autoTopup).not.toContain(true);
  });

  test('a subscription without the trial marker keeps the plan grant', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () =>
      trialSubscription({ metadata: { account_id: ACCOUNT, tier_key: 'credits' } });
    await deliver('customer.subscription.created', trialSubscription({ metadata: { account_id: ACCOUNT, tier_key: 'credits' } }));

    expect(fakeWallet.calls.reset[0]?.amount).toBe(50);
    expect(modelPreferences).toHaveLength(0);
  });
});

describe('startSignupTrial', () => {
  const input = {
    accountId: ACCOUNT,
    userId: 'user_test_1',
    email: 'agent+trial@example.com',
    successUrl: 'https://app.example.test/workspaces/p1?signup_trial=acc_test_123',
    cancelUrl: 'https://app.example.test/workspaces/p1?signup_trial_canceled=acc_test_123',
  };

  /** A fake Checkout that keeps its sessions, so a list sees what a create made. */
  function recordCheckouts() {
    const calls: Array<{ params: any; options: any }> = [];
    const open: Array<{ id: string; url: string; customer: string; status: string; metadata: Record<string, string> }> = [];
    mockRegistry.stripeClient.checkout = {
      sessions: {
        create: async (params: any, options: unknown) => {
          calls.push({ params, options });
          const session = { id: `cs_${calls.length}`, url: `https://checkout.example.test/trial/${calls.length}`, customer: params.customer, status: 'open', metadata: params.metadata };
          open.push(session);
          return session;
        },
        list: async (query: { customer: string; status: string }) => ({
          data: open.filter((s) => s.customer === query.customer && s.status === query.status),
        }),
      },
    };
    return calls;
  }

  test('opens a card-backed 7-day trial Checkout of the $50 plan', async () => {
    const calls = recordCheckouts();
    const result = await startSignupTrial(input);

    expect(result).toEqual({ status: 'checkout_created', checkout_url: 'https://checkout.example.test/trial/1' });
    const { params, options } = calls[0];
    expect(params.mode).toBe('subscription');
    expect(params.payment_method_collection).toBe('always');
    expect(params.line_items).toEqual([{ price: expect.any(String), quantity: 5000 }]);
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.subscription_data.metadata).toMatchObject({ account_id: ACCOUNT, signup_trial: 'true' });
    expect(params.custom_text.submit.message).toContain('No charge today');
    // The line item is the plan the trial renews into (Qty 5,000): the terms
    // name the trial's own 500 credits apart from the plan's 5,000 a month.
    expect(params.custom_text.submit.message).toContain('The trial includes 500 credits.');
    expect(params.custom_text.submit.message).toContain('$50 a month for 5,000 credits a month');
    // Not a Billing return: the success URL is the caller's own, unchanged.
    expect(params.success_url).toBe(input.successUrl);
    expect(options.idempotencyKey).toStartWith(`signup-trial:${ACCOUNT}:`);
  });

  test('a retry, from any page or locale, reuses the open trial Checkout: one pending trial per account', async () => {
    const calls = recordCheckouts();
    const first = await startSignupTrial(input);
    const again = await startSignupTrial(input);
    const otherLocale = await startSignupTrial({ ...input, locale: 'de', cancelUrl: 'https://app.example.test/other' });

    expect(calls).toHaveLength(1);
    expect(again).toEqual(first);
    expect(otherLocale).toEqual(first);
  });

  test('concurrent first requests in different locales open one trial Checkout', async () => {
    serializeLocks = true;
    const calls = recordCheckouts();
    const [en, de] = await Promise.all([
      startSignupTrial({ ...input, locale: 'en' }),
      startSignupTrial({ ...input, locale: 'de' }),
    ]);

    expect(calls).toHaveLength(1);
    expect(de).toEqual(en);
  });

  test.each([
    ['the trial is off', () => { mutableConfig.KORTIX_SIGNUP_TRIAL_ENABLED = false; }],
    ['the person has no free-credit claim', () => { claimAccount = null; }],
    ['the claim is another workspace', () => { claimAccount = 'acc_other'; }],
    ['the workspace already pays', () => { mockRegistry.getCreditAccount = async () => createMockCreditAccount(); }],
    ['Stripe already holds a subscription the webhook has not written yet', () => {
      mockRegistry.stripeClient.subscriptions.list = async () => ({ data: [trialSubscription()] });
    }],
    ['the workspace had a subscription (a cancelled trial)', () => {
      mockRegistry.getCreditAccount = async () => createMockCreditAccount({ tier: 'free', stripeSubscriptionId: 'sub_old', stripeSubscriptionStatus: 'canceled' });
    }],
  ])('unavailable when %s, and no Checkout opens', async (_reason, arrange) => {
    const calls = recordCheckouts();
    arrange();
    expect(await startSignupTrial(input)).toEqual({ status: 'unavailable' });
    expect(calls).toHaveLength(0);
  });
});

describe('converting the trial to the paid plan before it ends (KRTX-5730)', () => {
  const PERIOD_END = NOW + 30 * 86400;
  /** The trial's item on the credits price: 1 cent a unit, 5,000 units = $50. */
  const planItems = (quantity = 5000) => ({ data: [{ id: 'si_trial_1', quantity, price: { id: resolveCreditsPriceId(), unit_amount: 1, currency: 'usd' } }] });
  const trialOnCreditsPrice = () => trialSubscription({ items: planItems() });
  const planInput = (monthlyUsd: number) => ({
    accountId: ACCOUNT,
    email: 'agent+trial@example.com',
    monthlyUsd,
    successUrl: 'https://app.example.test/billing',
    cancelUrl: 'https://app.example.test/billing',
  });

  /** The trialing account as activation left it; it records every write, so a retry reads what the first call wrote. */
  function trialingAccount(activatedAt = NOW - 86400) {
    let row = createMockCreditAccount({
      tier: 'credits',
      planMonthlyUsd: '50',
      stripeSubscriptionId: 'sub_trial_1',
      stripeSubscriptionStatus: 'trialing',
      lastRenewalPeriodStart: activatedAt,
    });
    const writes: Array<Record<string, unknown>> = [];
    mockRegistry.getCreditAccount = async () => row;
    mockRegistry.updateCreditAccount = async (_id: string, data: Record<string, unknown>) => {
      writes.push(data);
      row = { ...row, ...data };
    };
    return writes;
  }

  /** Stripe's subscription once the trial ended now: active, a new period from now. */
  const convertedSubscription = (quantity = 5000) => trialSubscription({
    status: 'active',
    trial_end: NOW,
    current_period_start: NOW,
    current_period_end: PERIOD_END,
    billing_cycle_anchor: NOW,
    items: planItems(quantity),
  });

  /** The update that ends the trial; records its params and options. */
  function recordConversion(result: (params: any) => unknown) {
    const updates: Array<{ id: string; params: any; options: any }> = [];
    mockRegistry.stripeClient.subscriptions.retrieve = async () =>
      (updates.length ? convertedSubscription(updates[0].params.items[0].quantity) : trialOnCreditsPrice());
    mockRegistry.stripeClient.subscriptions.update = async (id: string, params: any, options: any) => {
      updates.push({ id, params, options });
      return result(params);
    };
    return updates;
  }

  const paidConversion = (params: any) => ({
    ...convertedSubscription(params.items[0].quantity),
    pending_update: null,
    latest_invoice: { id: 'in_convert_1', status: 'paid', amount_paid: params.items[0].quantity, payment_intent: null },
  });

  /** The invoice Stripe bills when a trial ends early: one full period, no proration. */
  const conversionInvoice = (amount = 5000) => createMockStripeInvoice({
    id: 'in_convert_1',
    subscription: 'sub_trial_1',
    billing_reason: 'subscription_update',
    amount_paid: amount,
    period_start: NOW,
    period_end: NOW,
    lines: {
      data: [{ type: 'subscription', proration: false, amount, period: { start: NOW, end: PERIOD_END }, price: { id: resolveCreditsPriceId(), unit_amount: 1 }, quantity: amount }],
      has_more: false,
    },
  });

  test('picking the current $50 plan during the trial ends the trial now, charges $50 and grants 5,000 credits', async () => {
    const writes = trialingAccount();
    const updates = recordConversion(paidConversion);

    const result = await setPlan(planInput(50));

    expect(result).toEqual({ status: 'updated', change: 'converted', monthly_usd: 50, charged_usd: 50, credits_added: 5000 });
    expect(updates).toHaveLength(1);
    expect(updates[0].params).toMatchObject({
      items: [{ id: 'si_trial_1', quantity: 5000 }],
      trial_end: 'now',
      proration_behavior: 'none',
      payment_behavior: 'pending_if_incomplete',
    });
    expect(updates[0].options).toEqual({ idempotencyKey: 'trial-convert:sub_trial_1:50:none' });
    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[50, 'in_convert_1']]);
    expect(writes).toContainEqual(expect.objectContaining({ stripeSubscriptionStatus: 'active', planMonthlyUsd: '50' }));
    expect(writes).toContainEqual(expect.objectContaining({ lastRenewalPeriodStart: NOW, lastProcessedInvoiceId: 'in_convert_1' }));
  });

  test('a retry and the invoice.paid webhook after the conversion charge and grant nothing more', async () => {
    trialingAccount();
    const updates = recordConversion(paidConversion);

    await setPlan(planInput(50));
    const again = await setPlan(planInput(50));
    await deliver('invoice.paid', conversionInvoice());

    expect(again).toEqual({ status: 'unchanged', change: 'none', monthly_usd: 50 });
    expect(updates).toHaveLength(1);
    expect(fakeWallet.calls.reset.map((row) => row.key.event)).toEqual(['in_convert_1']);
  });

  test('a higher tier during the trial converts at that tier, charged in full, never a $0 tier change inside the trial', async () => {
    trialingAccount();
    const updates = recordConversion(paidConversion);

    const result = await setPlan(planInput(100));

    expect(updates[0].params).toMatchObject({ items: [{ id: 'si_trial_1', quantity: 10000 }], trial_end: 'now' });
    expect(updates[0].params.proration_behavior).toBe('none');
    // $100 a month grants 10,500 credits (the 5% volume bonus).
    expect(result).toMatchObject({ status: 'updated', change: 'converted', charged_usd: 100, credits_added: 10500 });
    expect(fakeWallet.calls.reset.map((row) => row.amount)).toEqual([105]);
  });

  test('a declined card leaves the trial as it was: nothing granted, the plan not written', async () => {
    const writes = trialingAccount();
    recordConversion((params) => ({
      ...trialOnCreditsPrice(),
      pending_update: { expires_at: NOW + 3600 },
      latest_invoice: { id: 'in_convert_1', status: 'open', amount_paid: 0, payment_intent: { client_secret: 'pi_secret_test' } },
      items: planItems(params.items[0].quantity),
    }));

    const result = await setPlan(planInput(50));

    expect(result).toEqual({ status: 'payment_pending', monthly_usd: 50, client_secret: 'pi_secret_test' });
    expect(fakeWallet.calls.reset).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  /**
   * Stripe as `pending_if_incomplete` behaves when the card needs another step:
   * every new update opens a new invoice and voids the pending one it replaces,
   * an expired pending update is discarded and its invoice voided, and a
   * repeated idempotency key replays the first response as it was.
   */
  function pendingStripe() {
    let subscription: any = { ...trialOnCreditsPrice(), latest_invoice: 'in_trial_0', pending_update: null };
    const invoices = new Map<string, any>();
    const replies = new Map<string, unknown>();
    const voidPending = () => {
      const invoice = invoices.get(subscription.latest_invoice);
      if (invoice && subscription.pending_update) invoice.status = 'void';
    };
    mockRegistry.stripeClient.subscriptions.retrieve = async () => subscription;
    mockRegistry.stripeClient.subscriptions.update = async (_id: string, params: any, options: any) => {
      const replay = replies.get(options.idempotencyKey);
      if (replay) return structuredClone(replay);
      voidPending();
      const id = `in_convert_${invoices.size + 1}`;
      const amount = params.items[0].quantity;
      const invoice = {
        id,
        status: 'open',
        amount_paid: 0,
        lines: { data: [{ type: 'subscription', proration: false, amount, quantity: amount, price: { id: resolveCreditsPriceId(), unit_amount: 1 } }] },
        payment_intent: { id: `pi_${id}`, client_secret: `pi_${id}_secret` },
      };
      invoices.set(id, invoice);
      subscription = { ...subscription, latest_invoice: id, pending_update: { expires_at: NOW + 23 * 3600 } };
      const reply = { ...subscription, latest_invoice: invoice };
      replies.set(options.idempotencyKey, structuredClone(reply));
      return reply;
    };
    mockRegistry.stripeClient.invoices.retrieve = async (id: string) => structuredClone(invoices.get(id));
    return {
      /** The secret of the payment Stripe would apply the conversion on, or null. */
      livePayment: () => {
        const invoice = invoices.get(subscription.latest_invoice);
        return subscription.pending_update && invoice?.status === 'open' ? invoice.payment_intent.client_secret : null;
      },
      expire: () => {
        voidPending();
        subscription = { ...subscription, pending_update: null };
      },
      invoiceCount: () => invoices.size,
    };
  }

  test('a pick after another pending conversion pays the live invoice, never the one Stripe voided (G9)', async () => {
    trialingAccount();
    const stripe = pendingStripe();

    await setPlan(planInput(50));
    await setPlan(planInput(100));
    const result = await setPlan(planInput(50));

    expect(result).toEqual({ status: 'payment_pending', monthly_usd: 50, client_secret: stripe.livePayment() });
    expect(stripe.livePayment()).not.toBeNull();
  });

  test('the same pick after its pending conversion expired opens a new payment, never the voided one (G9)', async () => {
    trialingAccount();
    const stripe = pendingStripe();

    await setPlan(planInput(50));
    stripe.expire();
    const result = await setPlan(planInput(50));

    expect(stripe.livePayment()).not.toBeNull();
    expect(result).toEqual({ status: 'payment_pending', monthly_usd: 50, client_secret: stripe.livePayment() });
  });

  test('a double click or a retry while the conversion waits for payment returns that same payment, no new invoice', async () => {
    trialingAccount();
    const stripe = pendingStripe();

    const first = await setPlan(planInput(50));
    const again = await setPlan(planInput(50));

    expect(again).toEqual(first);
    expect(again).toEqual({ status: 'payment_pending', monthly_usd: 50, client_secret: stripe.livePayment() });
    expect(stripe.invoiceCount()).toBe(1);
  });

  test('the paid conversion invoice alone (payment confirmed later) grants the plan credits once', async () => {
    trialingAccount();
    mockRegistry.stripeClient.subscriptions.retrieve = async () => convertedSubscription();

    await deliver('invoice.paid', conversionInvoice());
    await deliver('invoice.paid', conversionInvoice());

    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[50, 'in_convert_1']]);
  });

  test('a $0 update invoice while the trial still runs grants nothing: only the end of the trial opens a paid period', async () => {
    trialingAccount();
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialOnCreditsPrice();

    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_update_0',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_update',
      amount_total: 0,
      amount_paid: 0,
      lines: {
        data: [{ type: 'subscription', proration: false, amount: 0, period: { start: NOW + 60, end: TRIAL_END }, price: { id: resolveCreditsPriceId(), unit_amount: 1 }, quantity: 5000 }],
        has_more: false,
      },
    }));

    expect(fakeWallet.calls.reset).toHaveLength(0);
    expect(fakeWallet.calls.grant).toHaveLength(0);
  });

  test('a conversion in the second the trial activated still grants the paid period, once', async () => {
    trialingAccount(NOW);
    recordConversion(paidConversion);

    const result = await setPlan(planInput(50));
    await deliver('invoice.paid', conversionInvoice());

    expect(result).toMatchObject({ change: 'converted', credits_added: 5000 });
    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[50, 'in_convert_1']]);
  });

  test('a $50 conversion invoice delivered after a raise to $100 grants the $50 it billed and leaves the $100 plan alone', async () => {
    const writes = trialingAccount();
    mockRegistry.stripeClient.subscriptions.retrieve = async () => convertedSubscription(10000);

    await deliver('invoice.paid', conversionInvoice(5000));

    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[50, 'in_convert_1']]);
    expect(writes).toContainEqual(expect.objectContaining({ lastProcessedInvoiceId: 'in_convert_1', lastRenewalPeriodStart: NOW }));
    expect(writes.filter((write) => 'planMonthlyUsd' in write || 'scheduledMonthlyUsd' in write)).toEqual([]);
  });

  test('a later mid-period raise on the converted subscription stays a proration grant, never a second period grant', async () => {
    trialingAccount();
    mockRegistry.stripeClient.subscriptions.retrieve = async () => convertedSubscription(10000);

    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_raise_1',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_update',
      amount_paid: 2500,
      lines: {
        data: [
          { type: 'subscription', proration: true, amount: -2500, period: { start: NOW + 15 * 86400, end: PERIOD_END }, price: { id: resolveCreditsPriceId(), unit_amount: 1 }, quantity: 5000 },
          { type: 'subscription', proration: true, amount: 5000, period: { start: NOW + 15 * 86400, end: PERIOD_END }, price: { id: resolveCreditsPriceId(), unit_amount: 1 }, quantity: 10000 },
        ],
        has_more: false,
      },
    }));

    expect(fakeWallet.calls.reset).toHaveLength(0);
    expect(fakeWallet.calls.grant.map((row) => row.key)).toEqual([{ event: 'proration_grant:in_raise_1' }]);
  });

  test('the preview of any pick during the trial is the conversion: the plan in full now, its credits now', async () => {
    trialingAccount();
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialOnCreditsPrice();

    expect(await previewPlan({ accountId: ACCOUNT, monthlyUsd: 50 })).toEqual({
      change: 'converted',
      monthly_usd: 50,
      current_monthly_usd: 50,
      due_now_usd: 50,
      credits_now: 5000,
      effective_at: null,
    });
  });
});
