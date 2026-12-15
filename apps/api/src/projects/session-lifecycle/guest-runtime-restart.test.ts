import { describe, expect, test } from 'bun:test';
import { restartGuestRuntimeAfterStart } from './guest-runtime-restart';

describe('restartGuestRuntimeAfterStart', () => {
  test('replaces the guest daemon when the provider keeps VM memory across stop/start', async () => {
    const calls: string[] = [];
    const restarted = await restartGuestRuntimeAfterStart(
      {
        restartRuntime: async (externalId) => {
          calls.push(externalId);
        },
      },
      { sessionId: 'sess-1', externalId: 'ext-1', reason: 'restart' },
    );

    expect(restarted).toBe(true);
    expect(calls).toEqual(['ext-1']);
  });

  test('leaves a cold-booting provider alone', async () => {
    const restarted = await restartGuestRuntimeAfterStart(
      {},
      { sessionId: 'sess-1', externalId: 'ext-1', reason: 'wake_after_boot_error' },
    );

    expect(restarted).toBe(false);
  });

  test('does not throw when the in-box restart fails', async () => {
    const restarted = await restartGuestRuntimeAfterStart(
      {
        restartRuntime: async () => {
          throw new Error('envd unavailable');
        },
      },
      { sessionId: 'sess-1', externalId: 'ext-1', reason: 'restart' },
    );

    expect(restarted).toBe(false);
  });
});
