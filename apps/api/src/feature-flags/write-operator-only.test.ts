import { describe, expect, test } from 'bun:test';
import { FeatureFlagOperatorOnlyError, writeProjectFeatureFlag } from './write';

describe('writeProjectFeatureFlag and operator-only flags', () => {
  test('refuses an operator-only flag unless the caller checked for an operator', async () => {
    await expect(writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'managed_pi', true)).rejects.toBeInstanceOf(FeatureFlagOperatorOnlyError);
    await expect(writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'path_access', true)).rejects.toBeInstanceOf(FeatureFlagOperatorOnlyError);
  });
});
