import { describe, expect, test } from 'bun:test';
import type { UpstreamDescriptor } from '@kortix/llm-gateway';
import {
  aicodewithAliasBaseUrl,
  aicodewithCatalogFromMagpie,
  resolveModelCatalogWithFallback,
  routeAicodewithThroughAlias,
} from './aicodewith-upstream';

function upstream(overrides: Partial<UpstreamDescriptor> = {}): UpstreamDescriptor {
  return {
    provider: 'aicodewith',
    kind: 'openai-compat',
    baseUrl: 'https://api.aicodewith.com/v1',
    apiKey: 'secret',
    billingMode: 'none',
    markup: 0,
    resolvedModel: 'deepseek-flash',
    ...overrides,
  };
}

describe('AICodeWith upstream alias', () => {
  test('normalizes the local base URL and accepts both origin and /v1 forms', () => {
    expect(aicodewithAliasBaseUrl('http://127.0.0.1:3425')).toBe('http://127.0.0.1:3425/v1');
    expect(aicodewithAliasBaseUrl('http://127.0.0.1:3425/v1/')).toBe('http://127.0.0.1:3425/v1');
  });

  test('rejects an invalid or non-HTTP alias', () => {
    expect(aicodewithAliasBaseUrl('')).toBeNull();
    expect(aicodewithAliasBaseUrl('ftp://127.0.0.1:3425')).toBeNull();
  });

  test('rewrites only AICodeWith candidates and maps bare models to canonical Magpie ids', () => {
    const routed = routeAicodewithThroughAlias(
      [
        upstream(),
        upstream({ resolvedModel: 'gpt-6.3-astra' }),
        upstream({ resolvedModel: 'vendor/model' }),
        upstream({ provider: 'openrouter', resolvedModel: 'vendor/model' }),
      ],
      'http://127.0.0.1:3425/v1',
    );

    expect(routed[0]).toMatchObject({
      provider: 'aicodewith',
      baseUrl: 'http://127.0.0.1:3425/v1',
      resolvedModel: 'aicodewith/deepseek-flash',
    });
    expect(routed[1]).toMatchObject({
      provider: 'aicodewith',
      baseUrl: 'http://127.0.0.1:3425/v1',
      resolvedModel: 'aicodewith/gpt-6.3-astra',
    });
    expect(routed[2]).toMatchObject({
      provider: 'aicodewith',
      baseUrl: 'http://127.0.0.1:3425/v1',
      resolvedModel: 'vendor/model',
    });
    expect(routed[3]).toMatchObject({
      provider: 'openrouter',
      baseUrl: 'https://api.aicodewith.com/v1',
      resolvedModel: 'vendor/model',
    });
  });

  test('maps AICodeWith entries from a Magpie models response', () => {
    const catalog = aicodewithCatalogFromMagpie({
      data: [
        {
          id: 'aicodewith/deepseek-flash',
          display_name: 'DeepSeek Flash',
          reasoning: true,
          native_endpoints: ['/v1/chat/completions', '/v1/messages'],
          context_length: 1_048_576,
          max_input_tokens: 1_000_000,
          max_output_tokens: 393_216,
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
        { id: 'openai/not-aicodewith', display_name: 'Other provider' },
      ],
    });

    expect(catalog).toEqual({
      'aicodewith/deepseek-flash': {
        name: 'DeepSeek Flash',
        provider: 'aicodewith',
        reasoning: true,
        tool_call: true,
        attachment: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 1_048_576, input: 1_000_000, output: 393_216 },
        enabled: true,
        available: true,
      },
    });
  });

  test('uses the local catalog when the API misses the deadline', async () => {
    const result = await resolveModelCatalogWithFallback(
      () => new Promise(() => {}),
      async () => ({
        'aicodewith/deepseek-flash': { name: 'DeepSeek Flash', provider: 'aicodewith' },
      }),
      5,
    );

    expect(result.source).toBe('local');
    expect(result.models).toHaveProperty('aicodewith/deepseek-flash');
  });

  test('keeps the API catalog when it answers before the deadline', async () => {
    let fallbackCalls = 0;
    const result = await resolveModelCatalogWithFallback(
      async () => ({ 'kortix/managed': { name: 'Managed', provider: 'kortix' } }),
      async () => {
        fallbackCalls += 1;
        return { 'aicodewith/deepseek-flash': { name: 'DeepSeek Flash' } };
      },
      100,
    );

    expect(result.source).toBe('api');
    expect(result.models).toHaveProperty('kortix/managed');
    expect(fallbackCalls).toBe(1);
  });

  test('does not hide a non-retryable API refusal with the local catalog', async () => {
    const refusal = Object.assign(new Error('Invalid harness'), { status: 400 });
    await expect(
      resolveModelCatalogWithFallback(
        async () => {
          throw refusal;
        },
        async () => ({ 'aicodewith/deepseek-flash': { name: 'DeepSeek Flash' } }),
        100,
        (error) => (error as { status?: number }).status !== 400,
      ),
    ).rejects.toBe(refusal);
  });
});
