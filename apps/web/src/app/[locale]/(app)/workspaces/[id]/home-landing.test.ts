import { describe, expect, test } from 'bun:test';

import { resolveHomeLanding } from './home-landing';

const base = { flagLoading: false, channelsOn: false };

describe('resolveHomeLanding', () => {
  test('Review is the home, with Spaces off or on, and without waiting for a flag', () => {
    expect(resolveHomeLanding(base)).toEqual({ kind: 'review' });
    expect(resolveHomeLanding({ ...base, channelsOn: true })).toEqual({ kind: 'review' });
    expect(resolveHomeLanding({ ...base, flagLoading: true })).toEqual({ kind: 'review' });
  });

  test('New session (`?new=1`): the composer, never Review or the space', () => {
    expect(resolveHomeLanding({ ...base, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, flagLoading: true, newSessionRequested: true })).toEqual({ kind: 'home' });
  });

  test('a prompt to send (`?q=`): the composer that sends it, never Review', () => {
    expect(resolveHomeLanding({ ...base, promptPending: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, promptPending: true })).toEqual({ kind: 'space' });
  });

  test('a prompt to send while the Spaces flag loads: wait, so neither home nor the space flashes first', () => {
    expect(resolveHomeLanding({ ...base, flagLoading: true, promptPending: true })).toEqual({ kind: 'wait' });
  });
});
