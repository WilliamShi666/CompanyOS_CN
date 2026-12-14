import { describe, expect, test } from 'bun:test';
import type { FolderAccessView, FolderGeneralAccessRow, FolderGrant } from '@kortix/sdk';

import {
  configAudience,
  derivedFrom,
  folderAudience,
  grantKey,
  inProjectFolder,
  isAgentDefinitionPath,
  isConfigAccess,
  isConfigTreePath,
  isDerivedGrant,
  agentOfDefinitionPath,
  generalAudienceAt,
  generalRoleId,
  isGeneralAccessRole,
  planConfigAccess,
  planFolderAccess,
  rowNamesRole,
  sharePrincipalKinds,
  warnsAgentEdit,
  workspaceLevel,
  workspaceRowFor,
} from './folder-audience';

const grant = (g: Partial<FolderGrant> & Pick<FolderGrant, 'grantId' | 'principalType' | 'level'>): FolderGrant => ({
  path: '/Design',
  inherited: false,
  system: false,
  principalId: g.grantId ?? 'derived',
  label: g.grantId ?? 'derived',
  ...g,
});

describe('folder access choices map onto folder grants', () => {
  const everyone = grant({ grantId: 'g-project', principalType: 'project', level: 'write' });
  const ana = grant({ grantId: 'g-ana', principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', level: 'read' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', level: 'write' });

  test('admins only removes every grant of the folder’s own, and nothing inherited', () => {
    const inherited = grant({ grantId: 'g-up', principalType: 'user', path: '/', inherited: true, level: 'read' });
    const current = folderAudience([everyone, ana, agent, inherited]);
    expect(current.mode).toBe('everyone');
    const plan = planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: current.named });
    expect(plan.put).toEqual([]);
    expect(plan.remove.sort()).toEqual(['g-agent', 'g-ana', 'g-project']);
  });

  test('specific people drops the project grant, keeps the named ones, and names agents by name', () => {
    const current = folderAudience([everyone, ana]);
    const plan = planFolderAccess(current, {
      mode: 'specific',
      everyoneLevel: 'write',
      named: [
        { ...current.named[0]!, level: 'write' },
        { type: 'agent', id: 'researcher', label: 'researcher', level: 'read' },
      ],
    });
    expect(plan.remove).toEqual(['g-project']);
    expect(plan.put).toEqual([
      { principalType: 'user', principalId: 'ana-id', level: 'write' },
      { principalType: 'agent', principalId: 'researcher', level: 'read' },
    ]);
    // An existing agent grant is keyed by the agent's name, so keeping it writes nothing.
    const withAgent = folderAudience([agent]);
    expect(planFolderAccess(withAgent, { mode: 'specific', everyoneLevel: 'write', named: withAgent.named })).toEqual({ put: [], remove: [] });
  });

  test('a person’s own folder never offers its owner grant for removal', () => {
    const owner = grant({ grantId: 'g-own', principalType: 'user', path: '/Users/ana', system: true, level: 'manage' });
    const current = folderAudience([owner]);
    expect(current.owner?.grantId).toBe('g-own');
    expect(current.mode).toBe('restricted');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
  });
});

describe('a grant Kortix derives (grantId null) is shown, never edited, removed or counted as a share', () => {
  // The caller's own level on /Project (it follows repository access), as the API answers it with path_access on.
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });

  test('it lands in derived, not named: the folder is never admins-only, and no plan removes or rewrites it', () => {
    const current = folderAudience([mine]);
    expect(current.derived).toEqual([mine]);
    expect(current.named).toEqual([]);
    expect(current.mode).toBe('derived');
    expect(current.derivedReason).toBe('repository');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
    // Beside a stored share, removing every named share removes only the stored one.
    const both = folderAudience([mine, agent]);
    expect(both.named.map((n) => n.grantId)).toEqual(['g-agent']);
    expect(planFolderAccess(both, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: ['g-agent'] });
  });

  test('an API that omitted the key (before 2026-12-11) reads the same', () => {
    const { grantId: _omitted, ...legacy } = mine;
    expect(folderAudience([legacy as FolderGrant]).derived).toHaveLength(1);
  });

  test('inherited, it stays with the grants from above; its reason follows its path', () => {
    const below = { ...mine, inherited: true };
    expect(folderAudience([below]).inherited).toEqual([below]);
    expect(derivedFrom(mine)).toBe('repository');
    expect(derivedFrom({ path: '/Bots/b1' })).toBe('kortix');
  });

  test('every row has a distinct key, with or without an id', () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    const keys = [mine, bot, agent, { ...agent, grantId: 'g-agent-2' }].map(grantKey);
    expect(new Set(keys).size).toBe(4);
    expect(keys).not.toContain(null);
  });
});

describe('who opens a folder that a derived grant covers: never "admins only"', () => {
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });

  test('/Project, and a folder below it (the grant inherited): mode derived, reason repository', () => {
    for (const grants of [[mine], [{ ...mine, inherited: true }]]) {
      const audience = folderAudience(grants);
      expect([audience.mode, audience.derivedReason]).toEqual(['derived', 'repository']);
    }
  });

  test("a Bot's folder Kortix gives access to: mode derived, reason kortix", () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    expect([folderAudience([bot]).mode, folderAudience([bot]).derivedReason]).toEqual(['derived', 'kortix']);
  });

  test('a share wins: an agent named on /Project makes it specific, with the repository reason kept', () => {
    const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });
    expect([folderAudience([mine, agent]).mode, folderAudience([mine, agent]).derivedReason]).toEqual(['specific', 'repository']);
  });

  test('a folder with no grant at all stays admins only, with no reason', () => {
    expect([folderAudience([]).mode, folderAudience([]).derivedReason]).toEqual(['restricted', null]);
  });

  test('inProjectFolder: /Project and below, never a sibling that starts the same; isDerivedGrant: no id', () => {
    expect(['/Project', '/Project/docs', '/Projects', '/'].map(inProjectFolder)).toEqual([true, true, false, false]);
    expect([mine, { ...mine, grantId: 'g-1' }].map(isDerivedGrant)).toEqual([true, false]);
  });
});

// ─── `path_access` on (Drive-style Access Plan A6.2) ────────────────────────

const general = (g: Partial<FolderGeneralAccessRow> & Pick<FolderGeneralAccessRow, 'grantId' | 'principalType' | 'level'>): FolderGeneralAccessRow => ({
  path: '/Skills',
  inherited: false,
  principalId: null,
  label: g.principalType === 'workspace' ? 'Everyone in the workspace' : 'Role',
  source: 'seed',
  ...g,
});

describe('whom a path is shared with', () => {
  test('path_access off: agents only, wherever the path is', () => {
    for (const path of ['/Sales', '/Project', '/Agents/foo.yaml']) {
      expect(sharePrincipalKinds({ pathAccess: false, sharedDrives: true, config: false, path })).toEqual(['agent']);
    }
  });

  test('path_access on: a config path takes people, teams and agents, shared_drives or not', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: true, path: '/Skills' })).toEqual(['member', 'group', 'agent']);
  });

  test('path_access on: a Files folder takes people and teams, plus agents while shared_drives is on', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: true, config: false, path: '/Sales' })).toEqual(['member', 'group', 'agent']);
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: false, path: '/Sales' })).toEqual(['member', 'group']);
  });

  test('path_access on: /Project follows repository access, so no person or team; agents while shared_drives is on', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: true, config: false, path: '/Project/docs' })).toEqual(['agent']);
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: false, path: '/Project' })).toEqual([]);
  });
});

describe('the config tree in Files', () => {
  test('/Agents and an agent definition are config; a Bot folder in /Agents is Files', () => {
    expect(isConfigTreePath('/Agents')).toBe(true);
    expect(isConfigTreePath('/Agents/foo.yaml')).toBe(true);
    expect(isConfigTreePath('/Agents/helper-bot')).toBe(false);
    expect(isConfigTreePath('/Agents/helper-bot/notes.md')).toBe(false);
    expect(isConfigTreePath('/Skills/research/SKILL.md')).toBe(true);
    expect(isConfigTreePath('/Config')).toBe(true);
    expect(isConfigTreePath('/Sales')).toBe(false);
    expect(isConfigTreePath('/SkillsArchive')).toBe(false);
  });

  test('only the server answer for a config path carries general access', () => {
    expect(isConfigAccess({ generalAccess: undefined, general: undefined })).toBe(false);
    expect(isConfigAccess({ generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' } })).toBe(true);
    expect(isConfigAccess({ general: [] })).toBe(true);
  });

  test('the AD20 warning: a person, team, role or everyone at edit or share on an agent definition; never an agent, never view', () => {
    const put = (principalType: 'user' | 'group' | 'agent' | 'workspace' | 'role', level: 'read' | 'write' | 'manage') => ({ put: [{ principalType, level }] });
    expect(isAgentDefinitionPath('/Agents/foo.yaml')).toBe(true);
    expect(isAgentDefinitionPath('/Agents/helper-bot')).toBe(false);
    for (const t of ['user', 'group', 'workspace', 'role'] as const) {
      expect(warnsAgentEdit('/Agents/foo.yaml', put(t, 'write'))).toBe(true);
      expect(warnsAgentEdit('/Agents', put(t, 'manage'))).toBe(true);
      expect(warnsAgentEdit('/Agents/foo.yaml', put(t, 'read'))).toBe(false);
    }
    expect(warnsAgentEdit('/Agents/foo.yaml', put('agent', 'write'))).toBe(false);
    expect(warnsAgentEdit('/Skills', put('user', 'write'))).toBe(false);
  });

  test('a role general access may name: the Manager role or a custom role of the account', () => {
    const role = (key: string, is_system: boolean, resource_type: string, account_id: string | null) => ({ key, is_system, resource_type, account_id });
    expect(isGeneralAccessRole(role('manager', true, 'project', null), 'acct-1')).toBe(true);
    expect(isGeneralAccessRole(role('member', true, 'project', null), 'acct-1')).toBe(false);
    expect(isGeneralAccessRole(role('admin', true, 'account', null), 'acct-1')).toBe(false);
    expect(isGeneralAccessRole(role('skill_editors', false, 'project', 'acct-1'), 'acct-1')).toBe(true);
    expect(isGeneralAccessRole(role('skill_editors', false, 'project', 'acct-2'), 'acct-1')).toBe(false);
  });
});

describe('a config path’s access, and what Save writes', () => {
  const view = (path: string, rows: FolderGeneralAccessRow[], grants: FolderGrant[] = []): Pick<FolderAccessView, 'grants' | 'general'> => ({
    grants,
    general: rows.map((r) => ({ ...r, inherited: r.path !== path })),
  });
  const everyoneTop = general({ grantId: 'w-agents', path: '/Agents', principalType: 'workspace', level: 'read' });
  const managerTop = general({ grantId: 'r-manager', path: '/Agents', principalType: 'role', principalId: 'role-manager', label: 'Manager', level: 'manage' });

  test('own grants are edited; Kortix’s (system) and inherited ones only show', () => {
    const own = grant({ grantId: 'g-foo', path: '/Agents/foo.yaml', principalType: 'agent', principalId: 'sa-foo', label: 'foo', level: 'read' });
    const kept = grant({ grantId: 'g-sys', path: '/Agents/foo.yaml', principalType: 'agent', principalId: 'sa-x', label: 'x', level: 'read', system: true });
    const above = grant({ grantId: 'g-above', path: '/Agents', inherited: true, principalType: 'agent', principalId: 'sa-w', label: 'worker', level: 'read' });
    const a = configAudience(view('/Agents/foo.yaml', [everyoneTop, managerTop], [own, kept, above]));
    expect(a.named).toEqual([{ type: 'agent', id: 'foo', label: 'foo', level: 'read', grantId: 'g-foo' }]);
    expect(a.fixed.map((g) => g.grantId)).toEqual(['g-sys']);
    expect(a.inherited.map((g) => g.grantId)).toEqual(['g-above']);
    // Below /Agents: everyone's level comes from above, and no role row is this path's own.
    expect(a.workspace).toBe('none');
    expect(a.workspaceInherited).toEqual({ level: 'read', path: '/Agents' });
    expect(workspaceLevel(a)).toBe('read');
    expect(a.roles).toEqual([]);
    expect(a.rolesInherited.map((r) => r.grantId)).toEqual(['r-manager']);
    expect(a.generalStored).toBe(true);
  });

  test('general access not stored: no rows, and nothing to edit', () => {
    const a = configAudience({ grants: [] });
    expect(a.generalStored).toBe(false);
    expect(a.workspace).toBe('none');
  });

  test('sharing with a person, then removing an agent: one share, one removal', () => {
    const own = grant({ grantId: 'g-foo', path: '/Agents/foo.yaml', principalType: 'agent', principalId: 'sa-foo', label: 'foo', level: 'read' });
    const a = configAudience(view('/Agents/foo.yaml', [everyoneTop], [own]));
    const plan = planConfigAccess(a, { ...a, named: [{ type: 'user', id: 'user-2', label: 'mate@example.test', level: 'read' }] });
    expect(plan).toEqual({ put: [{ principalType: 'user', principalId: 'user-2', level: 'read' }], remove: ['g-foo'] });
  });

  test('a role on a top folder: added, changed and removed', () => {
    const editors = general({ grantId: 'r-editors', principalType: 'role', principalId: 'role-editors', label: 'Skill editors', level: 'read' });
    const a = configAudience(view('/Skills', [editors]));
    expect(a.roles).toEqual([{ roleId: 'role-editors', label: 'Skill editors', level: 'read', grantId: 'r-editors' }]);
    expect(planConfigAccess(a, { ...a, roles: [{ ...a.roles[0]!, level: 'write' }] })).toEqual({
      put: [{ principalType: 'role', principalId: 'role-editors', level: 'write' }],
      remove: [],
    });
    expect(planConfigAccess(a, { ...a, roles: [] })).toEqual({ put: [], remove: ['r-editors'] });
    const added = planConfigAccess(a, { ...a, roles: [...a.roles, { roleId: 'role-manager', label: 'Manager', level: 'write' }] });
    expect(added).toEqual({ put: [{ principalType: 'role', principalId: 'role-manager', level: 'write' }], remove: [] });
  });

  test('everyone in the workspace: a level above the folder above writes a row; the level above removes this row', () => {
    const own = general({ grantId: 'w-foo', path: '/Agents/foo.yaml', principalType: 'workspace', level: 'write' });
    const a = configAudience(view('/Agents/foo.yaml', [everyoneTop, own]));
    expect(workspaceLevel(a)).toBe('write');
    // Back to Can view, which /Agents gives already: this path's row goes.
    expect(workspaceRowFor(a, 'read')).toBe('none');
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'read') })).toEqual({ put: [], remove: ['w-foo'] });
    // Up to Can share: this path's row changes level.
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'manage') })).toEqual({
      put: [{ principalType: 'workspace', level: 'manage' }],
      remove: [],
    });
  });

  test('everyone in the workspace on a top folder with no row: No access writes nothing, Can view writes one', () => {
    const a = configAudience(view('/Skills', []));
    expect(workspaceLevel(a)).toBe('none');
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'none') })).toEqual({ put: [], remove: [] });
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'read') })).toEqual({ put: [{ principalType: 'workspace', level: 'read' }], remove: [] });
  });
});

describe('a listed role in general access', () => {
  const manager = { role_id: 'builtin:manager', key: 'manager', name: 'Manager', is_system: true };
  const editors = { role_id: 'role-editors', key: 'skill_editors', name: 'Skill editors', is_system: false };

  test('a system role is shared by its key, a custom role by its id', () => {
    expect(generalRoleId(manager)).toBe('manager');
    expect(generalRoleId(editors)).toBe('role-editors');
  });

  test('a stored row names a system role by its name, a custom role by its id', () => {
    expect(rowNamesRole({ roleId: '0d3c2b1a-0000-4000-8000-000000000001', label: 'Manager' }, manager)).toBe(true);
    expect(rowNamesRole({ roleId: 'manager', label: 'Manager' }, manager)).toBe(true);
    expect(rowNamesRole({ roleId: 'role-editors', label: 'Skill editors' }, editors)).toBe(true);
    expect(rowNamesRole({ roleId: 'role-other', label: 'Skill editors' }, editors)).toBe(false);
  });
});

describe('whom general access reaches (AD45)', () => {
  test('/Agents: the agents each person may use; an agent file: the people who may use that agent; elsewhere everyone', () => {
    expect(generalAudienceAt('/Agents')).toEqual({ kind: 'agents' });
    expect(generalAudienceAt('/Agents/foo.yaml')).toEqual({ kind: 'agentUsers', agent: 'foo' });
    expect(generalAudienceAt('/Agents/foo.yml')).toEqual({ kind: 'agentUsers', agent: 'foo' });
    expect(generalAudienceAt('/Skills')).toEqual({ kind: 'workspace' });
    expect(generalAudienceAt('/Config/models.yaml')).toEqual({ kind: 'workspace' });
  });

  test('a Bot folder under /Agents is no agent definition', () => {
    expect(agentOfDefinitionPath('/Agents/support-bot/notes.yaml')).toBeNull();
    expect(agentOfDefinitionPath('/Agents')).toBeNull();
  });
});
