import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

// Hermes on Android can ship without Intl.PluralRules, causing i18next v4 to
// request `_one` for count === 1 in every locale. Keep Chinese and Japanese
// singular keys populated so count === 1 never falls back to English.

const SINGULAR_CASES = [
  { key: 'review.risk.reason.deletes_files', params: { count: 1 } },
  { key: 'review.risk.reason.large', params: { count: 1 } },
  { key: 'review.risk.blocked.conflict', params: { count: 1 } },
  { key: 'review.mergeError.conflict', params: { count: 1 } },
  { key: 'review.outputs.moreFiles', params: { count: 1 } },
  { key: 'review.outputs.csvTruncated', params: { count: 1 } },
  { key: 'bots.needsYouLabel', params: { count: 1, name: 'Kortix' } },
  { key: 'bots.needsYou.buttonLabel', params: { count: 1 } },
] as const;

async function instanceFor(locale: 'en' | 'zh' | 'ja') {
  const i18n = i18next.createInstance();
  await i18n.init({
    resources: {
      en: { translation: require('./en.json') },
      [locale]: { translation: require(`./${locale}.json`) },
    },
    lng: locale,
    fallbackLng: 'en',
    compatibilityJSON: 'v4',
    interpolation: { escapeValue: false },
  });
  return i18n;
}

describe('mobile zh and ja singular _one plural keys without Intl.PluralRules', () => {
  test('zh and ja resolve all 8 new singular keys locally without English fallback', async () => {
    const intl = Intl as { PluralRules?: typeof Intl.PluralRules };
    const pluralRules = intl.PluralRules;
    delete intl.PluralRules;
    try {
      const en = await instanceFor('en');
      for (const locale of ['zh', 'ja'] as const) {
        const i18n = await instanceFor(locale);
        for (const { key, params } of SINGULAR_CASES) {
          expect(i18n.exists(key, { ...params, lng: locale, fallbackLng: false })).toBe(true);
          const localized = i18n.t(key, params);
          const english = en.t(key, params);
          expect(localized).not.toBe(english);
          expect(localized).not.toContain('{{');
        }
      }
    } finally {
      intl.PluralRules = pluralRules;
    }
  });
});
