/**
 * Every starter template splits (Drive-style Access Plan A1.4 with the fold,
 * A8.5): a workspace created with Drive-style access saves its starter with
 * each agent in its own file `agents/<name>.yaml`, prompt inline, so the
 * first version is the only one and no save removes a file. A starter the
 * split refuses would fail every workspace created from it. AD91: every
 * connector, trigger, App, environment, tool, command and extension too, and
 * the merged manifest reads the same.
 */
import { describe, expect, test } from 'bun:test';
import { ONE_FILE_COLLECTIONS, parseManifestText, resolveManifestImportsSync } from '@kortix/manifest-schema';
import { STARTER_TEMPLATE_IDS } from '@kortix/starter';
import { buildProjectSeedFiles } from '../seed-files';
import { splitStarterAgents } from './starter';

describe('splitStarterAgents: every starter template', () => {
  for (const template of STARTER_TEMPLATE_IDS) {
    test(`${template}: each agent in agents/<name>.yaml with its prompt inline; the root imports agents/ and declares none`, async () => {
      const { files } = await buildProjectSeedFiles({ projectName: 'Synthetic Co', repoFullName: 'kortix/synthetic-co', template });
      const before = parseManifestText(files.find((f) => f.path === 'kortix.yaml')!.content) as { agents?: Record<string, { prompt_file?: string }> };
      const names = Object.keys(before.agents ?? {});
      expect(names.length).toBeGreaterThan(0);

      const split = splitStarterAgents(files, 'kortix.yaml');
      const byPath = new Map(split.map((f) => [f.path, f.content]));
      const root = parseManifestText(byPath.get('kortix.yaml')!) as { agents?: unknown; imports?: unknown };
      expect(root.agents).toBeUndefined();
      expect(JSON.stringify(root.imports)).toContain('agents/');
      for (const name of names) {
        const own = parseManifestText(byPath.get(`agents/${name}.yaml`) ?? '') as { agents?: Record<string, { prompt?: string; prompt_file?: string }> };
        expect(Object.keys(own.agents ?? {})).toEqual([name]);
        expect(own.agents![name]!.prompt_file).toBeUndefined();
        expect(own.agents![name]!.prompt?.length ?? 0).toBeGreaterThan(0);
      }
      // AD91: the root declares no entry of a one-file collection; the merged manifest is the same but for prompts and imports.
      for (const key of ONE_FILE_COLLECTIONS) expect([key, (root as Record<string, unknown>)[key]]).toEqual([key, undefined]);
      const merged = (tree: Map<string, string>) => {
        const text = tree.get('kortix.yaml')!;
        const raw = resolveManifestImportsSync({ path: 'kortix.yaml', raw: parseManifestText(text), text }, {
          list: (path) => [...tree.keys()].filter((p) => p === path || p.startsWith(`${path}/`)).map((p) => ({ path: p })),
          read: (path) => tree.get(path)!,
        }).raw;
        const { imports: _imports, agents: _agents, ...rest } = raw;
        return rest;
      };
      expect(merged(byPath)).toEqual(merged(new Map(files.map((f) => [f.path, f.content]))));
      // A second run finds nothing to move: the switch after the create saves no version.
      expect(splitStarterAgents(split, 'kortix.yaml')).toEqual(split);
    });
  }
});
