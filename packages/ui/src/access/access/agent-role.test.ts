import type { RoleAssignment } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { agentRoleValue, agentRoleWrites } from './agent-role';

const PROJECT = 'p1';
const SA = 'sa-worker';

const row = (over: Partial<RoleAssignment>): RoleAssignment =>
  ({
    assignment_id: 'a1',
    account_id: 'acc',
    principal_type: 'service_account',
    principal_id: SA,
    role_id: 'r-manager',
    role_key: 'manager',
    role_is_system: true,
    scope_type: 'project',
    scope_id: PROJECT,
    object_type: null,
    object_id: null,
    expires_at: null,
    granted_by: null,
    source: 'manual',
    created_at: '',
    updated_at: '',
    ...over,
  }) as RoleAssignment;

describe('agentRoleValue', () => {
  test('no role row: the default for agents', () => {
    expect(agentRoleValue([])).toEqual({ kind: 'none' });
  });
  test('a built-in role row reads as that role, a custom one as its id', () => {
    expect(agentRoleValue([row({})])).toEqual({ kind: 'builtin', role: 'manager' });
    expect(agentRoleValue([row({ role_is_system: false, role_id: 'r-custom', role_key: 'auditor' })])).toEqual({
      kind: 'custom',
      roleId: 'r-custom',
    });
  });
});

describe('agentRoleWrites', () => {
  test('setting a role replaces every role row of this agent here with one project row', () => {
    const writes = agentRoleWrites([row({ assignment_id: 'old' })], { kind: 'builtin', role: 'member' }, SA, PROJECT);
    expect(writes.revoke).toEqual(['old']);
    expect(writes.create).toEqual({
      principal: { type: 'service_account', id: SA },
      scope: { type: 'project', id: PROJECT },
      roleKey: 'member',
    });
  });
  test('a custom role is named by id', () => {
    expect(agentRoleWrites([], { kind: 'custom', roleId: 'r-custom' }, SA, PROJECT).create).toMatchObject({ roleId: 'r-custom' });
  });
  test('the default removes the role rows and creates none', () => {
    expect(agentRoleWrites([row({ assignment_id: 'old' })], { kind: 'none' }, SA, PROJECT)).toEqual({ revoke: ['old'], create: null });
  });
  test('the same role again writes nothing', () => {
    expect(agentRoleWrites([row({})], { kind: 'builtin', role: 'manager' }, SA, PROJECT)).toEqual({ revoke: [], create: null });
  });
});
