import { afterAll, expect, mock, test } from 'bun:test';

function emptyChain(): unknown {
  return new Proxy(() => {}, {
    get: (_t, prop) => {
      if (prop === 'then') return (res: (rows: unknown[]) => void) => res([]);
      return () => emptyChain();
    },
  });
}

const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({ from: () => emptyChain() }),
  },
}));

let manifestCalls = 0;
mock.module('./update-manifest', () => ({
  latestCaptureVersion: async () => {
    manifestCalls += 1;
    return null;
  },
}));

const { runCaptureHealthTick } = await import('./health-alerts');

afterAll(() => {
  mock.restore();
});

test('runCaptureHealthTick skips external update-manifest fetch when no Capture devices are enrolled (BUG-09)', async () => {
  const result = await runCaptureHealthTick(Date.now());
  expect(result).toEqual({ alerted: 0, recovered: 0 });
  expect(manifestCalls).toBe(0);
});
