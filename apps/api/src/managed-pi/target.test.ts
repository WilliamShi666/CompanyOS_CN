import { afterEach, expect, test } from 'bun:test';
import { config } from '../config';

const KEYS = ['MANAGED_PI_API_URL', 'MANAGED_PI_API_KEY', 'PLATINUM_API_URL', 'PLATINUM_API_KEY'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, config[k]]));
afterEach(() => Object.assign(config, saved));
const set = (v: Partial<Record<(typeof KEYS)[number], string>>) =>
  Object.assign(config, { MANAGED_PI_API_URL: '', MANAGED_PI_API_KEY: '', PLATINUM_API_URL: '', PLATINUM_API_KEY: '', ...v });

test("without the override, Managed PI is called at Platinum's own URL with its key", () => {
  set({ PLATINUM_API_URL: 'https://platinum.example', PLATINUM_API_KEY: 'platinum-key' });
  expect(config.managedPiTarget()).toEqual({ url: 'https://platinum.example', key: 'platinum-key' });
});

test('the override replaces both, for Managed PI only', () => {
  set({ PLATINUM_API_URL: 'https://platinum.example', PLATINUM_API_KEY: 'platinum-key', MANAGED_PI_API_URL: 'https://managed.example/', MANAGED_PI_API_KEY: 'managed-key' });
  expect(config.managedPiTarget()).toEqual({ url: 'https://managed.example', key: 'managed-key' });
});

test("half an override is no target: Platinum's key is never sent to the override host", () => {
  set({ PLATINUM_API_URL: 'https://platinum.example', PLATINUM_API_KEY: 'platinum-key', MANAGED_PI_API_URL: 'https://managed.example' });
  expect(config.managedPiTarget()).toBeNull();
  expect(config.isManagedPiConfigured()).toBe(false);
  set({ PLATINUM_API_URL: 'https://platinum.example', PLATINUM_API_KEY: 'platinum-key', MANAGED_PI_API_KEY: 'managed-key' });
  expect(config.managedPiTarget()).toBeNull();
});
