import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

/**
 * KRTX-5751: a composer that keeps the sent text on screen (`clearOnSend={false}`,
 * the new-session composer) keeps its saved draft until its host takes the send.
 * A reload while the host waits (uploads still running), or after it refuses
 * (a failed upload), finds the draft. The model gate is the stubbed collaborator;
 * the composer, its editor and its draft store are real.
 */
mock.module('../models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({
    canConnectProvider: true,
    canWriteProviders: true,
    openConnectProvider: () => {},
    openUpgrade: () => {},
    modal: null,
    hasSelectableModels: true,
    isSelectableModel: () => true,
    showUpgradeOption: false,
  }),
  projectProviderModalTab: (tab: string) => (tab === 'models' ? 'models' : 'providers'),
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');
const { readDraft, writeDraft } = await import('./draft/composer-draft-store');
const { configureKortix } = await import('@kortix/sdk');
type DraftScope = import('./draft/composer-draft').DraftScope;
type Editor = import('@tiptap/core').Editor;

const VIEWER = 'synthetic-viewer';
const PROJECT = 'synthetic-project';
const SCOPE: DraftScope = { kind: 'project', projectId: PROJECT };
const DRAFT = 'Synthetic prompt: summarize the attached archive';
const MODEL = { providerID: 'synthetic', modelID: 'synthetic-model' };
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
const onSend = mock(
  () =>
    new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    }),
);

const editor = () => document.querySelector<HTMLElement>('[role="textbox"]');
const tick = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
const stored = () => readDraft(SCOPE, VIEWER)?.doc ?? null;

/** A finished upload's handle, as a draft keeps it. */
const UPLOAD = {
  attachment_id: 'synthetic-attachment',
  filename: 'synthetic-notes.txt',
  mime: 'text/plain',
  size: 64,
  expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  isImage: false,
};

async function mount(uploads: (typeof UPLOAD)[] = []) {
  // The draft a person typed earlier on this page, as the store keeps it.
  writeDraft(SCOPE, { v: 1, u: VIEWER, doc: doc(DRAFT), files: [], uploads });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  host = container;
  root = created;
  act(() => {
    created.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <TestUiHost viewerId={VIEWER}>
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
              <Composer
                onSend={onSend}
                models={[]}
                selectedModel={MODEL}
                projectId={PROJECT}
                draftScope={SCOPE}
                clearOnSend={false}
              />
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    );
  });
  // TipTap mounts its editor in an effect (`immediatelyRender: false`), then the draft restores.
  for (let i = 0; i < 30 && editor()?.textContent !== DRAFT; i++) await tick();
}

const isEditor = (value: unknown): value is Editor =>
  typeof value === 'object' && value !== null && 'commands' in value;

/** Types at the end of the live editor, as a person would: TipTap keeps itself on its DOM node. */
async function typeAtEnd(text: string) {
  const tiptap: unknown = Reflect.get(editor() ?? {}, 'editor');
  if (!isEditor(tiptap)) throw new Error('The composer editor is not mounted');
  await act(async () => {
    tiptap.chain().focus('end').insertContent(text).run();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Pastes `text` into the live editor, as the clipboard would hand it over. */
async function paste(text: string) {
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  await act(async () => {
    editor()?.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function pressEnter() {
  await act(async () => {
    editor()?.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  onSend.mockClear();
  settle = null;
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
});

describe('a composer that keeps the sent text on screen', () => {
  test('keeps the saved draft while its host waits, and after the host refuses', async () => {
    await mount();
    expect(editor()?.textContent).toBe(DRAFT);
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The host is still waiting (its uploads run): a reload now restores the draft.
    expect(stored()).toEqual(doc(DRAFT));

    await act(async () => {
      settle?.reject(new Error('Network error during attachment upload'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(editor()?.textContent).toBe(DRAFT);
    expect(stored()).toEqual(doc(DRAFT));
  });

  test('keeps text edited while the host waited, after the host takes the original send', async () => {
    await mount();
    await pressEnter();
    // The host is still deciding (project home's billing check runs before it locks the composer).
    await typeAtEnd(' Newer synthetic edit.');
    window.dispatchEvent(new window.Event('pagehide'));
    expect(JSON.stringify(stored())).toContain('Newer synthetic edit.');

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(JSON.stringify(stored())).toContain('Newer synthetic edit.');
  });

  test('keeps a passage pasted while the host waited, after the host takes the original send', async () => {
    await mount();
    await pressEnter();
    // A long paste becomes a tile and leaves the editor's document as it was.
    const passage = Array.from({ length: 30 }, (_, i) => `Synthetic pasted line ${i + 1}`).join('\n');
    await paste(passage);
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)?.pastes?.map((tile) => tile.text)).toEqual([passage]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(readDraft(SCOPE, VIEWER)?.pastes?.map((tile) => tile.text)).toEqual([passage]);
  });

  test('keeps a finished file in the saved draft while its host waits, and drops it once the host takes the send', async () => {
    await mount([UPLOAD]);
    for (let i = 0; i < 30 && !host?.textContent?.includes(UPLOAD.filename); i++) await tick();
    expect(host?.textContent).toContain(UPLOAD.filename);
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The host is still waiting: a reload now restores the text AND the file.
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(stored()).toEqual(doc(DRAFT));
    expect(readDraft(SCOPE, VIEWER)?.uploads?.map((upload) => upload.attachment_id)).toEqual([
      UPLOAD.attachment_id,
    ]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)).toBeNull();
  });

  test('keeps a file that finishes uploading after Send in the saved draft while its host waits', async () => {
    // The upload transport, with the completion answering only when the test says so.
    let complete: (() => void) | null = null;
    configureKortix({
      backendUrl: 'https://api.test',
      getToken: async () => 'token',
      fetch: async (url, init) => {
        if (init?.method === 'PUT') return Response.json({ received_bytes: 3, size: 3 });
        const answer = { ...UPLOAD, size: 3, upload: { kind: 'chunked', chunk_size: 65536 } };
        if (String(url).endsWith('/complete'))
          return new Promise<Response>((resolve) => {
            complete = () => resolve(Response.json({ ...UPLOAD, size: 3 }));
          });
        return Response.json(answer);
      },
    });
    await mount();
    const input = host?.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('The composer has no file input');
    Object.defineProperty(input, 'files', { value: [new File(['abc'], UPLOAD.filename, { type: UPLOAD.mime })] });
    await act(async () => {
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let i = 0; i < 30 && !complete; i++) await tick();
    expect(complete).not.toBeNull();

    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The upload finishes while the host still waits: a reload now restores the text AND the file.
    await act(async () => {
      complete?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(stored()).toEqual(doc(DRAFT));
    expect(readDraft(SCOPE, VIEWER)?.uploads?.map((upload) => upload.attachment_id)).toEqual([
      UPLOAD.attachment_id,
    ]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)).toBeNull();
  });

  test('clears the saved draft once the host takes the send', async () => {
    await mount();
    await pressEnter();
    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(stored()).toBeNull();
  });
});
