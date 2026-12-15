import { describe, expect, mock, test } from 'bun:test';

// recordTemplateBuilt must not make its caller wait for the predecessor reap.
// The first session after each Kortix deploy lands here (the release gate builds
// the new image unpublished), and on 2026-10-02 the reap's provider lookup walked
// 34 pages of templates inside that session's `image:resolved` (8.7 s).

// Every awaited DB query answers from this queue, in call order.
const answers: unknown[][] = [];
const setCalls: Array<Record<string, unknown>> = [];
function query(): unknown {
  const chain: unknown = new Proxy(() => {}, {
    get: (_target, key) => {
      if (key === 'set') {
        return (value: Record<string, unknown>) => {
          setCalls.push(value);
          return chain;
        };
      }
      return key === 'then'
        ? (resolve: (rows: unknown[]) => void) => resolve(answers.shift() ?? [])
        : key === 'catch'
          ? () => Promise.resolve(answers.shift() ?? [])
          : () => chain;
    },
    apply: () => chain,
  });
  return chain;
}
// Spread the real module: modules this test loads read its other exports (withDbTransaction).
const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({ ...realDb, db: query() }));

let releaseDelete: () => void = () => {};
const deleted: string[] = [];
mock.module('./providers', () => ({
  getSandboxProvider: () => ({
    deleteSnapshot: (name: string) =>
      new Promise<void>((resolve) => {
        releaseDelete = () => {
          deleted.push(name);
          resolve();
        };
      }),
  }),
}));

const { recordTemplateBuilt, resolveDefaultTemplate, settlePredecessorReapsForTests } =
  await import('./templates');

function collectStrings(value: unknown, seen = new WeakSet<object>(), depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return [];
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return children.flatMap((child) => collectStrings(child, seen, depth + 1));
}

describe('recordTemplateBuilt reaps the predecessor off the caller path', () => {
  test('returns while the provider delete is still pending, then the reap completes', async () => {
    answers.push(
      [{ templateId: 'tpl', providerSnapshotName: 'kortix-tpl-old', provider: 'platinum' }], // getTemplateById
      [], // update … set … where (repoint)
      [], // still referenced by another row? no
    );
    let returned = false;
    await recordTemplateBuilt('tpl', {
      snapshotName: 'kortix-tpl-new',
      contentHash: 'h',
      provider: 'platinum',
    }).then(() => {
      returned = true;
    });
    expect(returned).toBe(true);
    expect(deleted).toEqual([]); // the delete has not finished, yet the caller already moved on
    // Let the reap reach the provider, then release it.
    for (let i = 0; i < 20 && deleted.length === 0; i++) {
      releaseDelete();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await settlePredecessorReapsForTests();
    expect(deleted).toEqual(['kortix-tpl-old']);
  });
});

describe('recordTemplateBuilt across providers', () => {
  // A legacy row still names a removed provider (Daytona). Its image never lived
  // on Platinum, so a Platinum rebuild must not send its name to Platinum's delete.
  test("a Platinum build never reaps a legacy row's image from a removed provider", async () => {
    deleted.length = 0;
    releaseDelete = () => {};
    answers.push(
      [{ templateId: 'tpl', providerSnapshotName: 'kortix-tpl-old', provider: 'daytona', providerState: 'active' }],
      [],
    );
    await recordTemplateBuilt('tpl', { snapshotName: 'kortix-tpl-new', contentHash: 'h', provider: 'platinum' });
    for (let i = 0; i < 20; i++) {
      releaseDelete();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await settlePredecessorReapsForTests();
    expect(deleted).toEqual([]);
  });
});

describe('cn-e2b adopted template metadata', () => {
  test('stores the adopted provider alias and clears it on a real build', async () => {
    setCalls.length = 0;
    answers.push(
      [{ templateId: 'tpl', providerSnapshotName: null, provider: 'cn-e2b', metadata: {} }],
      [],
    );
    await recordTemplateBuilt('tpl', {
      snapshotName: 'kortix-tpl-builders',
      contentHash: 'h',
      provider: 'cn-e2b',
      adoptedTemplateName: 'kortix-synthetic-e2b',
    });
    const stored = collectStrings(
      (setCalls[0]?.metadata as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? [],
    ).join('\n');
    expect(stored).toContain('adoptedTemplates');
    expect(stored).toContain('kortix-tpl-builders');
    expect(stored).toContain('kortix-synthetic-e2b');

    setCalls.length = 0;
    answers.push(
      [
        {
          templateId: 'tpl',
          providerSnapshotName: null,
          provider: 'cn-e2b',
          metadata: {
            adoptedTemplates: {
              'cn-e2b': {
                snapshotName: 'kortix-tpl-builders',
                templateName: 'kortix-synthetic-e2b',
              },
            },
          },
        },
      ],
      [],
    );
    await recordTemplateBuilt('tpl', {
      snapshotName: 'kortix-tpl-builders',
      contentHash: 'h',
      provider: 'cn-e2b',
      adoptedTemplateName: null,
    });
    const cleared = collectStrings(
      (setCalls[0]?.metadata as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? [],
    ).join('\n');
    expect(cleared).toContain('adoptedTemplates');
    expect(cleared).not.toContain('kortix-synthetic-e2b');
  });

  test('resolves stored adoptedTemplates when reading a template row', async () => {
    answers.push([
      {
        templateId: 'tpl',
        projectId: null,
        slug: 'default',
        name: 'Default',
        isShared: true,
        source: 'platform',
        provider: 'cn-e2b',
        image: null,
        dockerfilePath: null,
        dockerfileInline: null,
        entrypoint: null,
        cpu: 4,
        memoryGb: 8,
        diskGb: 20,
        containerRuntime: false,
        providerState: 'active',
        providerSnapshotName: 'kortix-tpl-builders',
        contentHash: 'h',
        builtFromCommit: null,
        swapKey: null,
        metadata: {
          adoptedTemplates: {
            'cn-e2b': {
              snapshotName: 'kortix-tpl-builders',
              templateName: 'kortix-synthetic-e2b',
            },
          },
        },
      },
    ]);
    const template = await resolveDefaultTemplate();
    expect(template.adoptedTemplates).toEqual({
      'cn-e2b': {
        snapshotName: 'kortix-tpl-builders',
        templateName: 'kortix-synthetic-e2b',
      },
    });
  });
});
