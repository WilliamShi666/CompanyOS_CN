import { expect, test } from 'bun:test';
import { localizeUiCatalog } from './localize-ui-catalog';

test('a structural key keeps its value when the same word has a translation', () => {
  const catalog: Record<string, string> = { k1: 'passaggi', k2: 'Correggi il webhook' };
  const t = Object.assign((key: string) => catalog[key], { raw: (key: string) => catalog[key] });
  const card = { kind: 'steps', title: 'Fix the webhook', steps: ['steps'] };
  const out = localizeUiCatalog(card, t as never, { steps: 'k1', 'Fix the webhook': 'k2' });
  expect(out).toEqual({ kind: 'steps', title: 'Correggi il webhook', steps: ['passaggi'] });
});

test('a choice value keeps its wire value while its label is translated', () => {
  const catalog: Record<string, string> = { k1: '阻止', k2: '阻止', k3: '仅警告' };
  const t = Object.assign((key: string) => catalog[key], { raw: (key: string) => catalog[key] });
  const options = {
    rows: [
      { value: 'block', label: 'Block' },
      { choice: 'block', label: 'Block' },
      { value: 'warn', label: 'Warn only' },
    ],
  };
  const out = localizeUiCatalog(options, t as never, {
    block: 'k1',
    Block: 'k2',
    'Warn only': 'k3',
  });
  expect(out).toEqual({
    rows: [
      { value: 'block', label: '阻止' },
      { choice: 'block', label: '阻止' },
      { value: 'warn', label: '仅警告' },
    ],
  });
});
