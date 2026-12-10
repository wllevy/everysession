import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import en from '../public/js/i18n/en.js';
import zh from '../public/js/i18n/zh-CN.js';
import errorsEn from '../public/js/i18n/errors.en.js';
import errorsZh from '../public/js/i18n/errors.zh-CN.js';
import { browserLocale, errorText, locale, setLocale, t } from '../public/js/i18n/index.js';
import { appError, errorPayload, wireError } from '../shared/errors.mjs';

test('both locales have identical UI and error keys and interpolation parameters', () => {
  for (const [english, chinese] of [
    [en, zh],
    [errorsEn, errorsZh],
  ]) {
    assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort());
    const params = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(english))
      assert.deepEqual(params(english[key]), params(chinese[key]), key);
  }
});

test('application JavaScript sources keep localized Chinese in the dictionaries', () => {
  for (const folder of ['public/js', 'hub', 'connector', 'backends']) {
    const root = fileURLToPath(new URL('../' + folder + '/', import.meta.url));
    for (const path of readdirSync(root, { recursive: true })) {
      if (path.startsWith('i18n/') || !/\.(?:m?js|py)$/.test(path)) continue;
      assert.doesNotMatch(
        readFileSync(root + path, 'utf8'),
        /\p{Script=Han}/u,
        folder + '/' + path,
      );
    }
  }
});

test('browser language falls back safely and coded errors survive the wire with parameters', () => {
  assert.equal(browserLocale(['fr', 'zh-HK']), 'zh-CN');
  assert.equal(browserLocale(['en-GB', 'zh-CN']), 'en');
  assert.equal(browserLocale(['fr']), 'en');
  const nested = errorPayload(appError('probeHttpStatus', { kind: 'codex', status: 502 }));
  const original = appError('proxySwitchRolledBack', { detail: nested });
  const payload = errorPayload(wireError(JSON.parse(JSON.stringify(errorPayload(original)))));
  assert.equal(payload.code, 'proxySwitchRolledBack');
  assert.deepEqual(payload.params.detail.params, { kind: 'codex', status: 502 });
  try {
    setLocale('zh-CN');
    assert.equal(locale(), 'zh-CN');
    assert.equal(t('overview'), '概览');
    assert.match(errorText(payload), /恢复原出口。codex 探测返回 HTTP 502/);
    assert.equal(errorText({ error: 'Native CLI message' }), 'Native CLI message');
    assert.equal(errorText({ code: 'newerConnectorCode', error: 'Fallback' }), 'Fallback');
    setLocale('en');
    assert.match(errorText(payload), /codex probe returned HTTP 502/);
  } finally {
    setLocale('en');
  }
});
