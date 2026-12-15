import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { applyCnMirrorToDockerfile, PLATFORM_DEFAULT_USER_DOCKERFILE } from '@kortix/shared/sandbox';
import { config } from '../../config';
import { resolveCnE2bConfig } from '../../platform/providers/cn-e2b-presets';
import { isProviderAuthFailure } from '../../shared/provider-auth';
import { DEFAULT_CPU, DEFAULT_DISK_GB, DEFAULT_MEMORY_GB, stageRuntimeBuildContext } from '../build-context';
import {
  AliyunOpenApiError,
  AliyunSandboxOpenApiClient,
} from './cn-e2b-aliyun-openapi';
import type {
  BuildableTemplate,
  BuildLogTap,
  BuildSnapshotResult,
  ProviderState,
  SandboxProviderAdapter,
} from './index';
import { normalizeExistingProviderState } from './state';
import { PrebuiltTemplateLookupTimeout } from './errors';

export const CN_E2B_GEN2_START_CMD =
  'if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi';
export const CN_E2B_GEN2_READY_CMD =
  'curl -fsS http://127.0.0.1:8000/kortix/health >/dev/null';

const BUILD_POLL_DEADLINE_MS = 10 * 60_000;
const BUILD_POLL_INTERVAL_MS = 4_000;

export function dockerBuildxPushArgs(opts: {
  contextDir: string;
  dockerfilePath: string;
  imageUri: string;
  dockerMirror: string;
}): string[] {
  return [
    'buildx',
    'build',
    '--platform',
    'linux/amd64',
    // ACR Personal rejects buildx provenance/SBOM attestation manifests
    // ("unknown manifest class for application/vnd.oci.empty.v1+json").
    // The template build needs one plain linux/amd64 image manifest.
    '--provenance=false',
    '--sbom=false',
    '--build-arg',
    'CN_MIRROR=1',
    '--build-arg',
    `DOCKER_MIRROR=${opts.dockerMirror}`,
    '-f',
    opts.dockerfilePath,
    '-t',
    opts.imageUri,
    '--push',
    opts.contextDir,
  ];
}

export interface CnE2bSnapshotAdapterDeps {
  openApiClient?: AliyunSandboxOpenApiClient;
  stageBuildContext?: typeof stageRuntimeBuildContext;
  runContainerBuildAndPush?: (opts: {
    contextDir: string;
    dockerfilePath: string;
    imageUri: string;
    dockerMirror: string;
    registry: string;
    username: string;
    password: string;
    tap?: BuildLogTap;
  }) => Promise<void>;
  pollIntervalMs?: number;
  buildDeadlineMs?: number;
}

async function defaultRunContainerBuildAndPush(opts: {
  contextDir: string;
  dockerfilePath: string;
  imageUri: string;
  dockerMirror: string;
  registry: string;
  username: string;
  password: string;
  tap?: BuildLogTap;
}): Promise<void> {
  const runCmd = (args: string[], stdinData?: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        for (const line of d.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (trimmed) opts.tap?.onLine?.(trimmed);
        }
      });
      child.stderr.on('data', (d: Buffer) => {
        const text = d.toString('utf8');
        stderr += text;
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) opts.tap?.onLine?.(trimmed);
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker ${args[0]} exited ${code}: ${stderr.slice(-400)}`));
      });
      if (stdinData !== undefined) child.stdin.write(stdinData);
      child.stdin.end();
    });

  if (opts.username && opts.password) {
    await runCmd(['login', opts.registry, '--username', opts.username, '--password-stdin'], `${opts.password}\n`);
  }
  await runCmd(dockerBuildxPushArgs(opts));
}

export class CnE2bSnapshotAdapter implements SandboxProviderAdapter {
  readonly id = 'cn-e2b' as const;
  private readonly deps: CnE2bSnapshotAdapterDeps;

  constructor(deps: CnE2bSnapshotAdapterDeps = {}) {
    this.deps = deps;
  }

  private client(): AliyunSandboxOpenApiClient {
    return this.deps.openApiClient ?? new AliyunSandboxOpenApiClient();
  }

  private isDataPlaneConfigured(client: AliyunSandboxOpenApiClient): boolean {
    return typeof client.isDataPlaneConfigured === 'function' && client.isDataPlaneConfigured();
  }

  isConfigured(): boolean {
    return Boolean(config.CN_SANDBOX_API_KEY);
  }

  private resolvePrebuiltOverride(input: Pick<BuildableTemplate, 'isShared' | 'runtimeProfile' | 'slug'>): string {
    const cfg = resolveCnE2bConfig();
    if (input.runtimeProfile === 'mykortix') {
      return cfg.myKortixTemplate || cfg.defaultTemplate;
    }
    if (input.isShared || input.slug === 'default') {
      return cfg.defaultTemplate;
    }
    return '';
  }

  async getSnapshotState(snapshotName: string): Promise<ProviderState> {
    const client = this.client();
    if (!this.isConfigured() && !client.isConfigured()) return 'missing';

    try {
      const tpl = await client.getTemplate(snapshotName);
      if (!tpl) return 'missing';
      return normalizeExistingProviderState(tpl.status);
    } catch (err) {
      if (
        isProviderAuthFailure(err) ||
        (err instanceof AliyunOpenApiError && (err.status === 401 || err.status === 403))
      ) {
        throw err;
      }
      return 'unknown';
    }
  }

  async getSnapshotExternalId(snapshotName: string): Promise<string | null> {
    try {
      const tpl = await this.client().getTemplate(snapshotName);
      if (tpl) return tpl.templateId;

      // Shared and My Kortix builds may adopt a prebuilt provider template
      // instead of creating one under the internal content-addressed name.
      // Resolve that prebuilt template on later cache/fallback lookups too;
      // never pass the internal name to provider.create() as a template ID.
      const cfg = resolveCnE2bConfig();
      const prebuilt =
        snapshotName.startsWith('kortix-default-')
          ? cfg.defaultTemplate
          : snapshotName.startsWith('kortix-mykortix-')
            ? cfg.myKortixTemplate
            : '';
      if (!prebuilt || prebuilt === snapshotName) return null;
      const prebuiltTpl = await this.client().getTemplate(prebuilt);
      return prebuiltTpl?.templateId ?? null;
    } catch {
      return null;
    }
  }

  async getSnapshotStateByExternalId(externalId: string): Promise<ProviderState> {
    return this.getSnapshotState(externalId);
  }

  async buildSnapshot(input: BuildableTemplate, tap?: BuildLogTap): Promise<BuildSnapshotResult> {
    if (!input.image && !input.userDockerfile) {
      throw new Error('CnE2bSnapshotAdapter.buildSnapshot: neither image nor userDockerfile set');
    }

    const client = this.client();
    const override = this.resolvePrebuiltOverride(input);
    if (override) {
      const existing = await client.getTemplate(override).catch((err: unknown) => {
        if (
          err instanceof Error && err.name === 'TimeoutError' &&
          input.runtimeProfile === 'mykortix' && override === resolveCnE2bConfig().myKortixTemplate
        ) {
          throw new PrebuiltTemplateLookupTimeout(override, err);
        }
        throw err;
      });
      if (existing && normalizeExistingProviderState(existing.status) === 'active') {
        tap?.onLine?.(`Adopted prebuilt cn-e2b template ${existing.templateId}`);
        return { externalTemplateId: existing.templateId };
      }
    }

    const cfg = resolveCnE2bConfig();
    const cpu = Math.max(input.spec.cpu ?? DEFAULT_CPU, cfg.defaultCpu);
    const memoryMb = Math.max(input.spec.memoryGb ?? DEFAULT_MEMORY_GB, cfg.defaultMemoryGb) * 1024;
    const openApiConfigured = client.isConfigured();
    const dataPlaneConfigured = this.isDataPlaneConfigured(client);
    const useDataPlaneAppBuild = dataPlaneConfigured && input.runtimeProfile === 'app';
    if (!openApiConfigured && dataPlaneConfigured && !useDataPlaneAppBuild) {
      const adopted = await this.adoptPrebuiltDefaultForStandardBuild(
        input,
        client,
        { cpu, memoryMb },
        tap,
      );
      if (adopted) return adopted;
    }
    if (!openApiConfigured && !dataPlaneConfigured) {
      throw new Error(
        '[cn-e2b] Cannot build custom snapshot: configure CN_SANDBOX_ALIYUN_ACCESS_KEY_ID, ' +
          'CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET, and CN_SANDBOX_ALIYUN_TEAM_ID, or configure ' +
          'CN_SANDBOX_API_KEY with CN_SANDBOX_ACR_REGISTRY, CN_SANDBOX_ACR_NAMESPACE, and ' +
          'CN_SANDBOX_ACR_USERNAME / CN_SANDBOX_ACR_PASSWORD for App builds, or set a ready ' +
          'CN_SANDBOX_TEMPLATE / CN_SANDBOX_MYKORTIX_TEMPLATE.',
      );
    }
    if (!openApiConfigured && !useDataPlaneAppBuild) {
      throw new Error(
        '[cn-e2b] Non-App snapshot builds require CN_SANDBOX_ALIYUN_ACCESS_KEY_ID, ' +
          'CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET, and CN_SANDBOX_ALIYUN_TEAM_ID, or set a ready ' +
          'CN_SANDBOX_TEMPLATE / CN_SANDBOX_MYKORTIX_TEMPLATE.',
      );
    }

    const acrRegistry = (config.CN_SANDBOX_ACR_REGISTRY ?? '').trim().replace(/\/+$/, '');
    const acrNamespace = (config.CN_SANDBOX_ACR_NAMESPACE ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!acrRegistry || !acrNamespace) {
      throw new Error(
        '[cn-e2b] CN_SANDBOX_ACR_REGISTRY and CN_SANDBOX_ACR_NAMESPACE are required to push built images',
      );
    }

    const dockerMirror = (config.CN_SANDBOX_DOCKER_MIRROR ?? 'docker.m.daocloud.io').trim();
    const userDockerfile = input.userDockerfile ?? `FROM ${input.image}\n`;
    const stageBuild = this.deps.stageBuildContext ?? stageRuntimeBuildContext;
    const ctx = await stageBuild({
      snapshotName: input.snapshotName,
      userDockerfile,
      runtimeProfile: input.runtimeProfile,
      appContext: input.appContext,
      containerRuntime: input.containerRuntime,
    });

    try {
      const originalDockerfile = await readFile(ctx.composedPath, 'utf8');
      const mirroredDockerfile = applyCnMirrorToDockerfile(originalDockerfile, { dockerMirror });
      await writeFile(ctx.composedPath, mirroredDockerfile, 'utf8');

      const tag = input.snapshotName.toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
      const imageUri = `${acrRegistry}/${acrNamespace}/${tag}:latest`;
      const buildAndPush = this.deps.runContainerBuildAndPush ?? defaultRunContainerBuildAndPush;
      await buildAndPush({
        contextDir: ctx.contextDir,
        dockerfilePath: ctx.composedPath,
        imageUri,
        dockerMirror,
        registry: acrRegistry,
        username: (config.CN_SANDBOX_ACR_USERNAME ?? '').trim(),
        password: (config.CN_SANDBOX_ACR_PASSWORD ?? '').trim(),
        tap,
      });

      const diskSizeMb = Math.max(input.spec.diskGb ?? DEFAULT_DISK_GB, cfg.defaultDiskGb) * 1024;
      const username = (config.CN_SANDBOX_ACR_USERNAME ?? '').trim();
      const password = (config.CN_SANDBOX_ACR_PASSWORD ?? '').trim();
      const deadline = Date.now() + (this.deps.buildDeadlineMs ?? BUILD_POLL_DEADLINE_MS);
      const pollMs = this.deps.pollIntervalMs ?? BUILD_POLL_INTERVAL_MS;

      if (useDataPlaneAppBuild) {
        // Apps start through kortix-appd via envd, so the data-plane template
        // build does not need startCmd/readyCmd (which it rejects).
        const build = await client.createTemplateFromImageBuild({
          name: input.snapshotName,
          image: imageUri,
          cpu,
          memoryMb,
          ...(username && password ? { registryCredentials: { username, password } } : {}),
        });
        let lastState: ProviderState = 'building';
        while (Date.now() < deadline) {
          await tap?.heartbeat?.();
          const status = await client.getTemplateBuildStatus(build.templateId, build.buildId);
          lastState = normalizeExistingProviderState(status.status);
          if (lastState === 'active') {
            return { externalTemplateId: build.templateId };
          }
          if (lastState === 'build_failed') {
            throw new Error(
              `[cn-e2b] template ${input.snapshotName} (${build.templateId}) build failed: ${status.reason ?? 'unknown'}`,
            );
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
        throw new Error(
          `[cn-e2b] template ${input.snapshotName} (${build.templateId}) did not become ready (last state: ${lastState})`,
        );
      }

      const created = await client.createTemplate({
        name: input.snapshotName,
        image: imageUri,
        cpu,
        memoryMb,
        diskSizeMb,
        startCmd: CN_E2B_GEN2_START_CMD,
        readyCmd: CN_E2B_GEN2_READY_CMD,
        ...(username && password ? { registryCredentials: { username, password } } : {}),
      });

      if (normalizeExistingProviderState(created.status) === 'active') {
        return { externalTemplateId: created.templateId };
      }

      let lastState: ProviderState = 'building';
      while (Date.now() < deadline) {
        await tap?.heartbeat?.();
        const tpl = await client.getTemplate(created.templateId);
        if (tpl) {
          lastState = normalizeExistingProviderState(tpl.status);
          if (lastState === 'active') {
            return { externalTemplateId: tpl.templateId };
          }
          if (lastState === 'build_failed') {
            throw new Error(
              `[cn-e2b] template ${input.snapshotName} (${created.templateId}) build failed: ${tpl.reason ?? 'unknown'}`,
            );
          }
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }

      throw new Error(
        `[cn-e2b] template ${input.snapshotName} (${created.templateId}) did not become ready (last state: ${lastState})`,
      );
    } finally {
      await rm(ctx.contextDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * A template with no user image, Dockerfile, entrypoint or container runtime
   * runs the platform default image at a chosen size. Without Aliyun OpenAPI
   * credentials a non-App template cannot be built, so reuse the ready prebuilt
   * default template when its baked CPU/memory cover the request.
   */
  private async adoptPrebuiltDefaultForStandardBuild(
    input: BuildableTemplate,
    client: AliyunSandboxOpenApiClient,
    requested: { cpu: number; memoryMb: number },
    tap?: BuildLogTap,
  ): Promise<BuildSnapshotResult | null> {
    if (input.isShared || input.slug === 'default') return null;
    if (input.runtimeProfile === 'app' || input.runtimeProfile === 'mykortix') return null;
    if (input.containerRuntime || input.entrypoint?.length || input.image) return null;
    if (
      !input.userDockerfile ||
      input.userDockerfile.trim() !== PLATFORM_DEFAULT_USER_DOCKERFILE.trim()
    ) {
      return null;
    }
    const templateName = resolveCnE2bConfig().defaultTemplate;
    if (!templateName) return null;
    const existing = await client.getTemplate(templateName);
    if (!existing || normalizeExistingProviderState(existing.status) !== 'active') return null;
    const spec = existing.spec;
    if (!spec || spec.cpu === undefined || spec.memoryMb === undefined) return null;
    if (spec.cpu < requested.cpu || spec.memoryMb < requested.memoryMb) {
      throw new Error(
        `[cn-e2b] Template "${input.slug}" requests ${requested.cpu} CPU / ` +
          `${Math.round(requested.memoryMb / 1024)} GB, but the prebuilt template ` +
          `"${templateName}" is ${spec.cpu} CPU / ${Math.round(spec.memoryMb / 1024)} GB. ` +
          'Configure CN_SANDBOX_ALIYUN_ACCESS_KEY_ID, CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET, and ' +
          'CN_SANDBOX_ALIYUN_TEAM_ID to build a custom template, or lower the template spec.',
      );
    }
    tap?.onLine?.(
      `Adopted prebuilt cn-e2b template ${existing.templateId} (${templateName}) for ${input.slug} ` +
        `(${spec.cpu} CPU / ${Math.round(spec.memoryMb / 1024)} GB)`,
    );
    return { externalTemplateId: existing.templateId, adoptedTemplateName: templateName };
  }

  async deleteSnapshot(snapshotName: string): Promise<void> {
    const client = this.client();
    if (!this.isConfigured() && !client.isConfigured() && !this.isDataPlaneConfigured(client))
      return;
    await client.deleteTemplate(snapshotName);
  }

  async listSnapshots(): Promise<Array<{ name: string }>> {
    const client = this.client();
    if (!this.isConfigured() && !client.isConfigured() && !this.isDataPlaneConfigured(client))
      return [];
    const list = await client.listTemplates();
    return list.map((item) => ({ name: item.name }));
  }
}

export const cnE2bProvider = new CnE2bSnapshotAdapter();
