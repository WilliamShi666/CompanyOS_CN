import { afterEach, describe, expect, mock, test } from 'bun:test';
import { config } from '../../config';
import { dictationPriceUsd } from '../../billing/services/tiers';

mock.module('../../llm-gateway/hooks', () => ({
  assertGatewayBudget: async () => {},
  GatewayBudgetExceededError: class extends Error {},
  persistGatewayTrace: async () => {},
  recordGatewayUsage: async () => {},
}));

mock.module('../../llm-gateway/budgets', () => ({
  releaseBudgetReservation: () => {},
}));

const { dictationAvailable, transcribeDictation } = await import('./transcribe');

const bytes = (...values: Array<number | string>) =>
  new Uint8Array(values.flatMap((v) => (typeof v === 'string' ? [...v].map((c) => c.charCodeAt(0)) : [v])));
describe('dictationPriceUsd', () => {
  test('charges 1 credit ($0.01) per minute, per second', () => {
    expect(dictationPriceUsd(60)).toBe(0.01);
    expect(dictationPriceUsd(30)).toBe(0.005);
    expect(dictationPriceUsd(1)).toBeCloseTo(0.01 / 60, 10);
    expect(dictationPriceUsd(600)).toBe(0.1);
  });

  test('charges nothing for no audio or a nonsense duration', () => {
    expect(dictationPriceUsd(0)).toBe(0);
    expect(dictationPriceUsd(-5)).toBe(0);
    expect(dictationPriceUsd(Number.NaN)).toBe(0);
  });
});

describe('domestic dictation provider selection (Phase 2)', () => {
  const mutableConfig = config as unknown as {
    KORTIX_DICTATION_PROVIDER: 'platinum' | 'openai-compatible' | 'disabled';
    KORTIX_DICTATION_API_URL: string;
    KORTIX_DICTATION_API_KEY: string;
    KORTIX_DICTATION_MODEL: string;
    KORTIX_MANAGED_PROVIDER_ENABLED: boolean;
    PLATINUM_INFERENCE_API_KEY: string;
    KORTIX_BILLING_INTERNAL_ENABLED: boolean;
  };
  const saved = {
    provider: mutableConfig.KORTIX_DICTATION_PROVIDER,
    apiUrl: mutableConfig.KORTIX_DICTATION_API_URL,
    apiKey: mutableConfig.KORTIX_DICTATION_API_KEY,
    model: mutableConfig.KORTIX_DICTATION_MODEL,
    managed: mutableConfig.KORTIX_MANAGED_PROVIDER_ENABLED,
    ptKey: mutableConfig.PLATINUM_INFERENCE_API_KEY,
    billing: mutableConfig.KORTIX_BILLING_INTERNAL_ENABLED,
  };
  const origFetch = globalThis.fetch;

  afterEach(() => {
    mutableConfig.KORTIX_DICTATION_PROVIDER = saved.provider;
    mutableConfig.KORTIX_DICTATION_API_URL = saved.apiUrl;
    mutableConfig.KORTIX_DICTATION_API_KEY = saved.apiKey;
    mutableConfig.KORTIX_DICTATION_MODEL = saved.model;
    mutableConfig.KORTIX_MANAGED_PROVIDER_ENABLED = saved.managed;
    mutableConfig.PLATINUM_INFERENCE_API_KEY = saved.ptKey;
    mutableConfig.KORTIX_BILLING_INTERNAL_ENABLED = saved.billing;
    globalThis.fetch = origFetch;
  });

  test('dictationAvailable honors platinum, openai-compatible, and disabled providers', () => {
    mutableConfig.KORTIX_DICTATION_PROVIDER = 'disabled';
    expect(dictationAvailable()).toBe(false);

    mutableConfig.KORTIX_DICTATION_PROVIDER = 'openai-compatible';
    mutableConfig.KORTIX_DICTATION_API_URL = '';
    mutableConfig.KORTIX_DICTATION_API_KEY = '';
    expect(dictationAvailable()).toBe(false);

    mutableConfig.KORTIX_DICTATION_API_URL = 'https://whisper.domestic.internal/v1';
    mutableConfig.KORTIX_DICTATION_API_KEY = 'sk-domestic';
    expect(dictationAvailable()).toBe(true);

    mutableConfig.KORTIX_DICTATION_PROVIDER = 'platinum';
    mutableConfig.KORTIX_MANAGED_PROVIDER_ENABLED = false;
    mutableConfig.PLATINUM_INFERENCE_API_KEY = '';
    expect(dictationAvailable()).toBe(false);

    mutableConfig.KORTIX_MANAGED_PROVIDER_ENABLED = true;
    mutableConfig.PLATINUM_INFERENCE_API_KEY = 'pt-inf-key';
    expect(dictationAvailable()).toBe(true);
  });

  test('openai-compatible routes to KORTIX_DICTATION_API_URL and tolerates unbilled responses when billing is disabled', async () => {
    mutableConfig.KORTIX_DICTATION_PROVIDER = 'openai-compatible';
    mutableConfig.KORTIX_DICTATION_API_URL = 'https://whisper.domestic.internal/v1';
    mutableConfig.KORTIX_DICTATION_API_KEY = 'sk-domestic';
    mutableConfig.KORTIX_DICTATION_MODEL = 'paraformer-v2';
    mutableConfig.KORTIX_BILLING_INTERNAL_ENABLED = false;
    mutableConfig.PLATINUM_INFERENCE_API_KEY = '';

    const calls: Array<{ url: string; auth: string | null; model: string | null }> = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      calls.push({
        url: String(input),
        auth: new Headers(init?.headers).get('authorization'),
        model: form.get('model') as string | null,
      });
      return Response.json({ text: '你好 Kortix' });
    }) as unknown as typeof fetch;

    const audio = new File([bytes('RIFF', 0, 0, 0, 0, 'WAVE', 'fmt ')], 'clip.wav', { type: 'audio/wav' });
    const res = await transcribeDictation({ accountId: 'acc-1', projectId: 'proj-1', userId: 'usr-1' }, audio);
    expect(res).toMatchObject({ ok: true, text: '你好 Kortix', seconds: 0, costUsd: 0 });
    expect(calls).toEqual([
      {
        url: 'https://whisper.domestic.internal/v1/audio/transcriptions',
        auth: 'Bearer sk-domestic',
        model: 'paraformer-v2',
      },
    ]);
  });

  test('disabled provider returns 503 dictation_unavailable', async () => {
    mutableConfig.KORTIX_DICTATION_PROVIDER = 'disabled';
    const audio = new File([bytes('RIFF', 0, 0, 0, 0, 'WAVE', 'fmt ')], 'clip.wav', { type: 'audio/wav' });
    const res = await transcribeDictation({ accountId: 'acc-1', projectId: 'proj-1', userId: 'usr-1' }, audio);
    expect(res).toMatchObject({ ok: false, status: 503, code: 'dictation_unavailable' });
  });
});
