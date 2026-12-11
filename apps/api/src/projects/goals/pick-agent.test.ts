import { describe, expect, test } from 'bun:test';
import { agentHasGoalShell, goalAgentCandidates } from './rules';

const agents = [
  { name: 'mykortix', mode: 'primary', platform: true, enabled: true, sandbox: 'mykortix' },
  { name: 'helper', mode: 'subagent', enabled: true },
  { name: 'worker', mode: 'primary', enabled: true },
  { name: 'hidden-one', mode: 'primary', enabled: true, hidden: true },
  { name: 'off', mode: 'primary', enabled: false },
];

describe('goalAgentCandidates', () => {
  test('a default without Files (My Kortix) is skipped: primary agents with Files first, then the rest', () => {
    expect(goalAgentCandidates({ default_agent: 'mykortix', agents })).toEqual(['worker', 'hidden-one', 'helper']);
  });
  test('a default that can work a goal comes first', () => {
    expect(goalAgentCandidates({ default_agent: 'helper', agents })).toEqual(['helper', 'worker', 'hidden-one']);
  });
  test('no agent with Files, or no config → empty', () => {
    expect(goalAgentCandidates({ default_agent: 'mykortix', agents: [agents[0]!] })).toEqual([]);
    expect(goalAgentCandidates(null)).toEqual([]);
  });
  test('skips agents whose manifest disables bash (they cannot run kortix goals)', () => {
    const manifest = {
      agents: {
        'triage-ro': { tools: ['read', 'write', 'edit', 'glob', 'grep'] },
        'no-tools': { tools: 'none' },
        'no-bash-excl': { tools: { exclude: ['bash'] } },
        'denied-bash': { tools: '*', permission: { bash: 'deny' } },
        worker: { tools: '*' },
        builder: { tools: ['bash', 'read', 'write'] },
      },
    };
    const roster = [
      { name: 'triage-ro', mode: 'primary', enabled: true },
      { name: 'no-tools', mode: 'primary', enabled: true },
      { name: 'no-bash-excl', mode: 'primary', enabled: true },
      { name: 'denied-bash', mode: 'primary', enabled: true },
      { name: 'builder', mode: 'primary', enabled: true },
      { name: 'worker', mode: 'primary', enabled: true },
    ];
    expect(goalAgentCandidates({ default_agent: 'triage-ro', agents: roster, manifest })).toEqual(['builder', 'worker']);
  });
});

describe('agentHasGoalShell', () => {
  test('detects whether an agent manifest grants bash for kortix goals', () => {
    const manifest = {
      agents: {
        star: { tools: '*' },
        allWord: { tools: 'all' },
        implicit: { description: 'no tools key means all tools' },
        listedBash: { tools: ['read', 'bash'] },
        readOnly: { tools: ['read', 'write', 'edit', 'glob', 'grep', 'show', 'question'] },
        none: { tools: 'none' },
        exclBash: { tools: { exclude: ['bash'] } },
        exclOther: { tools: { exclude: ['web_search'] } },
        denyAll: { tools: '*', permission: 'deny' },
        denyBash: { tools: '*', permission: { bash: 'deny' } },
        denyBashMap: { tools: '*', permission: { bash: { '*': 'deny' } } },
        askBash: { tools: '*', permission: { bash: 'ask' } },
      },
    };
    expect(agentHasGoalShell(manifest, 'star')).toBe(true);
    expect(agentHasGoalShell(manifest, 'allWord')).toBe(true);
    expect(agentHasGoalShell(manifest, 'implicit')).toBe(true);
    expect(agentHasGoalShell(manifest, 'listedBash')).toBe(true);
    expect(agentHasGoalShell(manifest, 'exclOther')).toBe(true);
    expect(agentHasGoalShell(manifest, 'askBash')).toBe(true);
    expect(agentHasGoalShell(manifest, 'unknown')).toBe(true);
    expect(agentHasGoalShell(null, 'readOnly')).toBe(true);

    expect(agentHasGoalShell(manifest, 'readOnly')).toBe(false);
    expect(agentHasGoalShell(manifest, 'none')).toBe(false);
    expect(agentHasGoalShell(manifest, 'exclBash')).toBe(false);
    expect(agentHasGoalShell(manifest, 'denyAll')).toBe(false);
    expect(agentHasGoalShell(manifest, 'denyBash')).toBe(false);
    expect(agentHasGoalShell(manifest, 'denyBashMap')).toBe(false);
  });
});
