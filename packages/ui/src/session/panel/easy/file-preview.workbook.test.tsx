import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create } from 'react-test-renderer';

/**
 * The session panel's file preview asks the viewer to edit an .xlsx only while the project has the artifact
 * editors on (`artifact_feature_flag`, KRTX-5748). The viewer is stubbed to see what it is handed.
 */
const flags: Record<string, boolean | undefined> = {};
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useFeatureFlag: (projectId: string | null | undefined, key: string) => ({
    enabled: projectId ? flags[key] : undefined,
    isLoading: false,
  }),
}));
// The daemon's upload never overwrites; Save must reach the SDK's overwrite with the exact path and bytes.
const writes: Array<{ path: string; bytes: number[] }> = [];
const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  writeFile: async (path: string, content: Blob) => {
    writes.push({ path, bytes: [...new Uint8Array(await content.arrayBuffer())] });
    return { path, bytes: content.size };
  },
}));
const { useFileSource } = await import('../../../files/viewer/file-source');
const handed: Array<{ filePath: string; editWorkbook?: boolean; save?: (path: string, file: File) => Promise<unknown> }> = [];
const realRenderer = await import('../../../files/viewer/file-content-renderer');
mock.module('../../../files/viewer/file-content-renderer', () => ({
  ...realRenderer,
  FileContentRenderer: (props: { filePath: string; editWorkbook?: boolean }) => {
    handed.push({ ...props, save: useFileSource().save });
    return null;
  },
}));

const { FilePreview } = await import('./file-preview');

const win = new Window();
const globals: Record<string, unknown> = {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/**
 * The live hooks' queries for the open file, kept active by a reader, so Save's re-read is a real React Query
 * refetch: `nextRead` decides the next fetch's outcome.
 */
let nextRead: () => Promise<string> = async () => 'v1';
const PATH = '/workspace/out/budget.xlsx';
function Reader({ onState }: { onState: (state: { text?: string; bytes?: string; error: boolean }) => void }) {
  const serverUrl = realSdkReact.useRuntimeStore((s) => s.getActiveServerUrl());
  const read = () => nextRead();
  const text = useQuery({ queryKey: realSdkReact.fileContentKeys.file(serverUrl, PATH), queryFn: read, retry: false });
  const bytes = useQuery({ queryKey: realSdkReact.binaryBlobKeys.file(serverUrl, PATH), queryFn: read, retry: false });
  onState({ text: text.data, bytes: bytes.data, error: !!text.error || !!bytes.error });
  return null;
}

async function open(flag: boolean | undefined) {
  flags.artifact_feature_flag = flag;
  handed.length = 0;
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
        <FilePreview
          path="/workspace/out/budget.xlsx"
          name="budget.xlsx"
          shareContext={{ projectId: 'p1', sessionId: 's1' }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () => view?.unmount());
  return handed.at(-1);
}

describe('session panel file preview', () => {
  test('edits an .xlsx only with artifact_feature_flag on', async () => {
    expect((await open(true))?.editWorkbook).toBe(true);
    expect((await open(false))?.editWorkbook).toBe(false);
    expect((await open(undefined))?.editWorkbook).toBe(false);
  });

  test('Save writes over the file itself through the SDK, then resolves only after the file is read again', async () => {
    writes.length = 0;
    const { save, state, cached } = await openWithReader();
    expect(state()).toEqual({ text: 'v1', bytes: 'v1', error: false });
    let finish: (value: string) => void = () => {};
    const reread = new Promise<string>((resolve) => (finish = resolve));
    nextRead = () => reread;
    let resolved = false;
    let cachedWhenSaved: unknown[] = [];
    const saving = save(PATH, new File([new Uint8Array([80, 75, 3, 4, 255])], 'budget.xlsx')).then(() => {
      resolved = true;
      cachedWhenSaved = cached();
    });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(writes).toEqual([{ path: PATH, bytes: [80, 75, 3, 4, 255] }]);
    // Not saved until the re-read lands: the grid then releases onto the saved bytes, not a cached older file.
    expect(resolved).toBe(false);
    await act(async () => {
      finish('v2');
      await saving;
    });
    expect(resolved).toBe(true);
    // When Save resolves, the file's text and bytes in the cache are already the re-read ones.
    expect(cachedWhenSaved).toEqual(['v2', 'v2']);
    await close();
  });

  test('a re-read that fails rejects the save, so the grid keeps its edits for the next Save', async () => {
    const { save } = await openWithReader();
    nextRead = async () => {
      throw new Error('read failed');
    };
    await act(async () => {
      await expect(save(PATH, new File([new Uint8Array([80, 75, 3, 4])], 'budget.xlsx'))).rejects.toThrow('read failed');
    });
    await close();
  });

  test('flag off: the plain live source, which saves nothing', async () => {
    expect((await open(false))?.save).toBeUndefined();
  });
});

let close: () => Promise<void> = async () => {};
/** FilePreview with the flag on, mounted beside a reader of the same file's queries, left open. */
async function openWithReader() {
  flags.artifact_feature_flag = true;
  handed.length = 0;
  nextRead = async () => 'v1';
  let latest: { text?: string; bytes?: string; error: boolean } = { error: false };
  const queryClient = new QueryClient();
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <Reader onState={(state) => (latest = state)} />
        <FilePreview path={PATH} name="budget.xlsx" shareContext={{ projectId: 'p1', sessionId: 's1' }} onClose={() => {}} />
      </QueryClientProvider>,
    );
  });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  close = async () => {
    await act(async () => view?.unmount());
    queryClient.clear();
  };
  const save = handed.at(-1)?.save;
  if (!save) throw new Error('No save on the source');
  const serverUrl = realSdkReact.useRuntimeStore.getState().getActiveServerUrl();
  const cached = () => [
    queryClient.getQueryData(realSdkReact.fileContentKeys.file(serverUrl, PATH)),
    queryClient.getQueryData(realSdkReact.binaryBlobKeys.file(serverUrl, PATH)),
  ];
  return { save, state: () => latest, cached };
}
