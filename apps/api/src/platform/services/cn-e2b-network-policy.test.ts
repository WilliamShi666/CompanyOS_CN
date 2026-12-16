import { describe, expect, mock, test } from 'bun:test';

const realConfigReleasesStore = await import('../../config-releases/store');
mock.module('../../config-releases/store', () => ({
  ...realConfigReleasesStore,
  getConfigArchiveStore: () => ({ signedUrl: async () => 'https://archive.kortix.test/release.tar?sig=1' }),
}));
const realSnapshotStore = await import('../../git-proxy/project-snapshot-store');
mock.module('../../git-proxy/project-snapshot-store', () => ({
  ...realSnapshotStore,
  projectSnapshotProbeUrls: () => [
    Promise.resolve('https://snapshots.kortix.test/s.tar?sig=1'),
  ],
}));
const realLlmBaseUrl = await import('../../llm-gateway/sandbox-base-url');
mock.module('../../llm-gateway/sandbox-base-url', () => ({
  ...realLlmBaseUrl,
  resolveLlmGatewayBaseUrl: () => 'https://gateway.kortix.test/v1',
}));

const { resolveSessionNetwork } = await import('./session-network');
const { NETWORK_POLICY_UNSUPPORTED_PROVIDER_MESSAGE } = await import('./sandbox-provisioning-error');
const { CnE2bProvider } = await import('../providers/cn-e2b');
const { resolveCnE2bConfig } = await import('../providers/cn-e2b-presets');
import type { SandboxProvider } from '../providers/contract';

describe('cn-e2b outbound network policy handling', () => {
  test('open internet (omitted or null network) resolves to undefined for cn-e2b', async () => {
    const capabilities = new CnE2bProvider({
      resolveConfig: () => resolveCnE2bConfig({ preset: 'aliyun-acs' }),
    }).capabilities;
    expect(await resolveSessionNetwork(null, 'cn-e2b', capabilities)).toBeUndefined();
    expect(await resolveSessionNetwork(undefined, 'cn-e2b', capabilities)).toBeUndefined();
    expect(await resolveSessionNetwork({ residential_proxy: false }, 'cn-e2b', capabilities)).toBeUndefined();
  });

  test('Aliyun cn-e2b enforces restricted environment networks (allow and deny)', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => resolveCnE2bConfig({ preset: 'aliyun-acs' }),
    });
    expect(provider.capabilities.outboundNetworkPolicy).toBe(true);

    const allow = await resolveSessionNetwork({ allow: ['pypi.org'] }, 'cn-e2b', provider.capabilities);
    expect(allow?.denyOut).toEqual(['0.0.0.0/0']);
    expect(allow?.allowOut).toContain('pypi.org');
    expect(allow?.allowOut).toEqual(
      expect.arrayContaining(['gateway.kortix.test', 'snapshots.kortix.test', 'archive.kortix.test']),
    );

    expect(
      await resolveSessionNetwork({ deny: ['10.0.0.0/8'] }, 'cn-e2b', provider.capabilities),
    ).toEqual({ allowOut: [], denyOut: ['10.0.0.0/8'] });
  });

  test('a cn-e2b preset without network enforcement still refuses fail-closed', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => resolveCnE2bConfig({ preset: 'tencent-ags' }),
    });
    expect(provider.capabilities.outboundNetworkPolicy).toBe(false);
    await expect(
      resolveSessionNetwork({ allow: ['pypi.org'] }, 'cn-e2b', provider.capabilities),
    ).rejects.toThrow(NETWORK_POLICY_UNSUPPORTED_PROVIDER_MESSAGE);
    await expect(
      resolveSessionNetwork({ deny: ['10.0.0.0/8'] }, 'cn-e2b', provider.capabilities),
    ).rejects.toThrow('[network-policy]');
  });

  test('a restricted network without provider capabilities never starts', async () => {
    await expect(resolveSessionNetwork({ allow: ['pypi.org'] }, 'cn-e2b')).rejects.toThrow(
      NETWORK_POLICY_UNSUPPORTED_PROVIDER_MESSAGE,
    );
  });

  test('CnE2bProvider implements updateNetwork and reports no blocked connections', () => {
    const provider: SandboxProvider = new CnE2bProvider({
      resolveConfig: () => resolveCnE2bConfig({ preset: 'aliyun-acs' }),
    });
    expect(provider.updateNetwork).toBeDefined();
    expect(provider.getBlockedConnections).toBeUndefined();
  });
});
