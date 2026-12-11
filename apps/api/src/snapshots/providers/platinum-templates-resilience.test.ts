import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  fetchAllTemplates,
  PlatinumTemplateListingError,
  TEMPLATES_LIST_TIMEOUT_MS,
  type PlatinumClient,
} from './platinum-templates';

const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
afterEach(() => sleep.mockClear());
afterAll(() => sleep.mockRestore());

describe('Platinum template listing timeout budget & transient retry (BUG-09)', () => {
  test('uses a 30s WAN-tolerant default timeout budget for paginated listing', () => {
    expect(TEMPLATES_LIST_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  test('recovers from a single transient timeout on GET /v1/templates without failing the pass', async () => {
    let attempts = 0;
    let sawSignal = false;
    const client: PlatinumClient = {
      isConfigured: () => true,
      async json<T>(_path: string, init?: RequestInit): Promise<T> {
        attempts += 1;
        sawSignal = sawSignal || init?.signal instanceof AbortSignal;
        if (attempts === 1) {
          throw Object.assign(new Error('platinum GET /v1/templates?limit=50&offset=0 timed out after 30000ms (default)'), {
            name: 'TimeoutError',
          });
        }
        return [{ id: 'tpl_1', name: 'kortix-default', state: 'ready' }] as T;
      },
    };

    const all = await fetchAllTemplates(client);
    expect(all).toEqual([{ id: 'tpl_1', name: 'kortix-default', state: 'ready' }]);
    expect(attempts).toBe(2);
    expect(sawSignal).toBe(true);
  });

  test('surfaces PlatinumTemplateListingError when timeout persists across retry and never retries 401/403', async () => {
    let timeoutAttempts = 0;
    const timingOutClient: PlatinumClient = {
      isConfigured: () => true,
      async json<T>(): Promise<T> {
        timeoutAttempts += 1;
        throw Object.assign(new Error('platinum GET /v1/templates?limit=50&offset=0 timed out after 30000ms (default)'), {
          name: 'TimeoutError',
        });
      },
    };
    await expect(fetchAllTemplates(timingOutClient)).rejects.toBeInstanceOf(PlatinumTemplateListingError);
    expect(timeoutAttempts).toBe(2);

    let authAttempts = 0;
    const authFailClient: PlatinumClient = {
      isConfigured: () => true,
      async json<T>(): Promise<T> {
        authAttempts += 1;
        throw new Error('platinum GET /v1/templates?limit=50&offset=0 -> 401 unauthorized');
      },
    };
    await expect(fetchAllTemplates(authFailClient)).rejects.toThrow('401');
    expect(authAttempts).toBe(1);
  });
});
