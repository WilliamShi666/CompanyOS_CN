import { afterEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';
import { toast } from 'sonner';
import { useRuntimePendingStore } from '@kortix/sdk/react';
import { SessionPermissionPrompt } from './session-permission-prompt';


const request = { id: 'permission-test', sessionID: 'session-test', permission: 'bash', patterns: ['echo test'], always: [], metadata: {} };
type Permission = typeof request;
type Reply = 'once' | 'always' | 'reject';
type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
};
const originalToastCustom = toast.custom;
let toastVariants: string[] = [];

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res();
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buttonWithLabel(renderer: ReturnType<typeof create>, label: string) {
  const button = renderer.root
    .findAllByType('button')
    .find((node) => node.findAllByType('span').some((span) => span.children.includes(label)));
  if (!button) throw new Error(`Missing ${label}`);
  return button;
}

function installWindowStub() {
  (globalThis as { window?: unknown }).window = {
    innerWidth: 1024,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
}

function mountPrompt(sessionId: string, permissions: Permission[], onReply: (id: string, reply: Reply) => Promise<void>) {
  const client = new QueryClient();
  let tree: ReturnType<typeof create> | undefined;
  const element = (list: Permission[]) => (
    <QueryClientProvider client={client}>
      <SessionPermissionPrompt sessionId={sessionId} permissions={list} onReply={onReply} />
    </QueryClientProvider>
  );
  return {
    async mount() {
      await act(async () => {
        tree = create(element(permissions));
      });
      if (!tree) throw new Error('Renderer did not mount');
      return tree;
    },
    async update(list: Permission[]) {
      if (!tree) throw new Error('Renderer did not mount');
      const renderer = tree;
      await act(async () => {
        renderer.update(element(list));
      });
    },
  };
}

describe('permission decision buttons', () => {
  afterEach(() => {
    mock.restore();
    toast.custom = originalToastCustom;
    toastVariants = [];
    delete (globalThis as { window?: unknown }).window;
    useRuntimePendingStore.getState().setAutoApproveAll('session-allow-all-test', false);
    useRuntimePendingStore.getState().setAutoApproveAll('session-already-decided-test', false);
  });

  test('forwards each reply and disables all choices while retaining the pending label', async () => {
    for (const [label, reply] of [['Deny', 'reject'], ['Allow for session', 'always'], ['Allow once', 'once']] as const) {
      let release = () => {};
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const onReply = mock(() => waiting);
      let tree: ReturnType<typeof create> | undefined;
      await act(async () => {
        tree = create(
          <QueryClientProvider client={new QueryClient()}>
            <SessionPermissionPrompt sessionId="session-test" permissions={[request]} onReply={onReply} />
          </QueryClientProvider>,
        );
      });
      if (!tree) throw new Error('Renderer did not mount');
      const renderer = tree;
      const button = renderer.root.findAllByType('button').find((node) => node.findAllByType('span').some((span) => span.children.includes(label)));
      if (!button) throw new Error(`Missing ${label}`);
      await act(async () => { button.props.onClick(); });
      expect(onReply).toHaveBeenCalledWith('permission-test', reply);
      expect(renderer.root.findAllByType('button').every((node) => node.props.disabled)).toBe(true);
      expect(renderer.root.findAllByType('span').some((node) => node.props.className?.includes('invisible'))).toBe(true);
      await act(async () => { release(); await waiting; });
      expect(renderer.root.findAllByType('button').some((node) => node.props.disabled)).toBe(false);
      await act(async () => { renderer.unmount(); });
    }
  });

  test('Allow everything replies once per pending ask even when autoApprove flips mid-batch', async () => {
    installWindowStub();
    toastVariants = [];
    toast.custom = ((render: (id: string) => { props?: { variant?: string } }) => {
      toastVariants.push(render('toast-test')?.props?.variant ?? 'unknown');
      return 'toast-test';
    }) as typeof toast.custom;

    const replies = new Map<string, Deferred>();
    const onReply = mock((id: string, _reply: Reply) => {
      const reply = deferred();
      replies.set(id, reply);
      return reply.promise;
    });
    const permissions = [
      { ...request, id: 'permission-a' },
      { ...request, id: 'permission-b' },
    ];
    const prompt = mountPrompt('session-allow-all-test', permissions, onReply);
    const tree = await prompt.mount();

    await act(async () => {
      buttonWithLabel(tree, 'Allow everything').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onReply.mock.calls.map(([id]) => id).sort()).toEqual(['permission-a', 'permission-b']);

    await act(async () => {
      for (const reply of replies.values()) reply.resolve();
      await Promise.all([...replies.values()].map((r) => r.promise));
    });
    // A refetched list arrives with a fresh array identity while autoApprove is
    // true: the backstop must remember the ids it already settled.
    await prompt.update([...permissions]);

    expect(onReply.mock.calls.map(([id]) => id).sort()).toEqual(['permission-a', 'permission-b']);
    expect(toastVariants).toEqual(['success']);
    await act(async () => { tree.unmount(); });
  });

  test('409 ALREADY_DECIDED settles the ask without an error toast or a retry', async () => {
    installWindowStub();
    toastVariants = [];
    toast.custom = ((render: (id: string) => { props?: { variant?: string } }) => {
      toastVariants.push(render('toast-test')?.props?.variant ?? 'unknown');
      return 'toast-test';
    }) as typeof toast.custom;

    const alreadyDecided = Object.assign(new Error('This ask was already decided'), {
      status: 409,
      code: 'ALREADY_DECIDED',
    });
    const onReply = mock(async (_id: string, _reply: Reply) => {
      throw alreadyDecided;
    });
    const permissions = [
      { ...request, id: 'permission-c' },
      { ...request, id: 'permission-d' },
    ];
    const prompt = mountPrompt('session-already-decided-test', permissions, onReply);
    const tree = await prompt.mount();

    await act(async () => {
      buttonWithLabel(tree, 'Allow everything').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await prompt.update([...permissions]);

    expect(onReply.mock.calls.map(([id]) => id).sort()).toEqual(['permission-c', 'permission-d']);
    expect(toastVariants).toEqual(['success']);
    await act(async () => { tree.unmount(); });
  });
});

// A phone fits about 42 monospace characters on the card. A detail too short to
// expand wraps, so a 43-64 character command is never cut off with no way to read it.
describe('permission detail on a narrow screen', () => {
  async function detailOf(command: string) {
    let tree: ReturnType<typeof create> | undefined;
    await act(async () => {
      tree = create(
        <QueryClientProvider client={new QueryClient()}>
          <SessionPermissionPrompt sessionId="session-test" permissions={[{ ...request, patterns: [command] }]} onReply={async () => undefined} />
        </QueryClientProvider>,
      );
    });
    if (!tree) throw new Error('Renderer did not mount');
    const renderer = tree;
    const span = renderer.root.findAll((node) => node.type === 'span' && String(node.props.className).includes('font-mono'))[0];
    if (!span) throw new Error('Missing detail');
    const classes = String(span.props.className).split(/\s+/);
    const expander = renderer.root.findAll((node) => node.type === 'button' && node.props['aria-expanded'] !== undefined);
    await act(async () => { renderer.unmount(); });
    return { classes, expandable: expander.length > 0 };
  }

  test('a detail too short to expand wraps instead of being cut off', async () => {
    const { classes, expandable } = await detailOf('git push origin feature-branch-with-a-long-name-1');
    expect(expandable).toBe(false);
    expect(classes).not.toContain('truncate');
    expect(classes).toContain('wrap-break-word');
  });

  test('a long detail stays one line until it is expanded', async () => {
    const { classes, expandable } = await detailOf(`git push origin ${'x'.repeat(80)}`);
    expect(expandable).toBe(true);
    expect(classes).toContain('truncate');
  });
});
