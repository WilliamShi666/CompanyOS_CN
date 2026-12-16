import { describe, expect, test } from 'bun:test';

import { identityKinds, identityOn, toggleCapability } from './agent-identity';

describe('toggleCapability', () => {
  test('adds and removes, kept in BOT_CAPABILITIES order', () => {
    expect(toggleCapability(['browser', 'vault'], 'payments', true)).toEqual(['vault', 'payments', 'browser']);
    expect(toggleCapability(['vault', 'browser'], 'vault', false)).toEqual(['browser']);
    expect(toggleCapability([], 'payments', false)).toEqual([]);
  });
});

describe('identityKinds and identityOn', () => {
  test('each capability on in the workspace; the folder lives in Files', () => {
    expect(identityKinds({ builtin: false }, ['vault', 'browser'])).toEqual(['vault', 'browser']);
    expect(identityKinds({ builtin: false }, [])).toEqual([]);
    expect(identityKinds({ builtin: true }, ['payments'])).toEqual(['payments']);
  });
  test('the folder is on unless switched off; a capability is on when the agent lists it', () => {
    expect(identityOn({ capabilities: [], drive_enabled: undefined }, 'drive')).toBe(true);
    expect(identityOn({ capabilities: [], drive_enabled: false }, 'drive')).toBe(false);
    expect(identityOn({ capabilities: ['vault'] }, 'vault')).toBe(true);
    expect(identityOn({ capabilities: undefined }, 'payments')).toBe(false);
  });
});

describe('the folder row: the switch alone in the control slot', () => {
  test('"Open folder" is a text link in the description, not a button beside the switch', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AgentFolderRows } = await import('./agent-identity');
    const bot = { bot_id: 'scout', drive_enabled: true, drive_path: '/Agents/scout' } as never;
    const render = (simple: boolean) =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(AgentFolderRows, { projectId: 'synthetic-project', bot, simple })),
      );
    // Flag off: the earlier row, "Open" a button beside the switch.
    expect(render(false)).toContain('data-slot="button"');
    const markup = render(true);
    // One control in the row: the switch. The link sits in the description with the path.
    expect(markup.match(/role="switch"/g)?.length).toBe(1);
    expect(markup).not.toContain('data-slot="button"');
    expect(markup).toMatch(/<a [^>]*data-testid="agent-folder-open"/);
    expect(markup).toContain('/Agents/scout');
  });
});
