import { describe, expect, test } from 'bun:test';

import { addressedAgent, leadAgent, normalizeChannelName, threadReplyAgent } from './board-mentions';

const AGENTS = ['writer', 'analyst'];

describe('addressedAgent', () => {
  test('a typed @name of a channel agent addresses it', () => {
    expect(addressedAgent('@writer draft the launch note', undefined, AGENTS)).toBe('writer');
  });

  test('case and trailing punctuation do not matter', () => {
    expect(addressedAgent('hey @Analyst, can you check this?', undefined, AGENTS)).toBe('analyst');
  });

  test('the first agent named wins', () => {
    expect(addressedAgent('@analyst then @writer', undefined, AGENTS)).toBe('analyst');
  });

  test('an agent chip wins over a typed name', () => {
    expect(addressedAgent('@analyst look', [{ kind: 'agent', label: 'writer' }], AGENTS)).toBe('writer');
  });

  test('a chip or a name outside the channel addresses nobody', () => {
    expect(addressedAgent('@designer help', [{ kind: 'agent', label: 'designer' }], AGENTS)).toBeNull();
  });

  test('an email or a mid-word @ is not a mention', () => {
    expect(addressedAgent('mail ana@writer.com', undefined, AGENTS)).toBeNull();
  });

  test('a message with no @ addresses nobody', () => {
    expect(addressedAgent('standup notes for today', undefined, AGENTS)).toBeNull();
  });

  test('a channel with no agents addresses nobody', () => {
    expect(addressedAgent('@writer go', undefined, [])).toBeNull();
  });
});

describe('addressedAgent for a new top-level post', () => {
  test('a post that names no agent goes to the lead agent, the first of the channel', () => {
    expect(addressedAgent('standup notes for today', undefined, AGENTS, { topLevel: true })).toBe('writer');
  });

  test('an @mention still picks that agent over the lead', () => {
    expect(addressedAgent('@analyst check the numbers', undefined, AGENTS, { topLevel: true })).toBe('analyst');
  });

  test('a chip still picks that agent over the lead', () => {
    expect(addressedAgent('check the numbers', [{ kind: 'agent', label: 'analyst' }], AGENTS, { topLevel: true })).toBe('analyst');
  });

  test('a name outside the channel goes to the lead', () => {
    expect(addressedAgent('@designer help', undefined, AGENTS, { topLevel: true })).toBe('writer');
  });

  test('a channel with no agents wakes nobody', () => {
    expect(addressedAgent('standup notes', undefined, [], { topLevel: true })).toBeNull();
  });

  test('a thread reply that names no agent never falls back to the lead', () => {
    expect(addressedAgent('thanks', undefined, AGENTS)).toBeNull();
    expect(threadReplyAgent(addressedAgent('thanks', undefined, AGENTS), null)).toBeNull();
  });
});

describe('leadAgent', () => {
  test('the first agent of the channel leads; none without agents', () => {
    expect(leadAgent(AGENTS)).toBe('writer');
    expect(leadAgent([])).toBeNull();
  });
});

describe('threadReplyAgent', () => {
  test('a reply in a thread that has an agent sends no agent, even when it names another', () => {
    expect(threadReplyAgent(addressedAgent('thanks, @analyst saw this too', undefined, AGENTS), 'writer')).toBeNull();
  });

  test('a reply in a thread with no agent sends the agent it addresses', () => {
    expect(threadReplyAgent('analyst', null)).toBe('analyst');
  });

  test('a reply that addresses nobody sends no agent', () => {
    expect(threadReplyAgent(null, null)).toBeNull();
  });
});

describe('normalizeChannelName', () => {
  test('lower case, spaces as dashes, no leading #', () => {
    expect(normalizeChannelName('  #Launch Plan ')).toBe('launch-plan');
  });

  test('drops characters the API refuses and a leading separator', () => {
    expect(normalizeChannelName('-Q4 / growth!')).toBe('q4--growth');
  });

  test('caps the name at 80 characters', () => {
    expect(normalizeChannelName('a'.repeat(100))).toHaveLength(80);
  });
});
