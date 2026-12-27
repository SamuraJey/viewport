import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeDomains } from '../../src/i18n/catalog.ts';
import { languages } from '../../src/i18n/index.ts';
import { catalogErrors } from './catalogs.mjs';

const fixture = (tag, domains) => ({ tag, load: async () => ({ domains, default: mergeDomains(domains) }) });

test('every translated language loads a valid, complete catalog', async () => {
  const errors = await catalogErrors(languages.slice(1));
  if (errors.length) assert.fail(errors.join('\n'));
});

test('accepts localized plurals and count interpolation without plural forms', async () => {
  assert.deepEqual(await catalogErrors([fixture('ru-RU', { common: {
    '{count} files for {name}': { one: '{name}: {count} файл', other: '{count} файла — {name}' },
    '{count} photos': '{count} фото',
  } })]), []);
});

test('reports invalid forms, placeholder mismatches and empty translations with their locations', async () => {
  assert.deepEqual(await catalogErrors([fixture('ru-RU', { common: {
    'Hello {name}': 'Привет {user}',
    Empty: '  ',
    'Count {count}': { one: '  ', zero: '{count}', few: '{name}', many: 2 },
    Items: { other: 'Несколько' },
    Invalid: null,
  } })]), [
    'ru-RU/common: "Hello {name}": placeholder mismatch',
    'ru-RU/common: "Empty": expected a nonblank translation string',
    'ru-RU/common: "Count {count}": plural entry lacks other',
    'ru-RU/common: "Count {count}" (one): expected a nonblank translation string',
    'ru-RU/common: "Count {count}" (zero): invalid plural category',
    'ru-RU/common: "Count {count}" (few): placeholder mismatch',
    'ru-RU/common: "Count {count}" (many): expected a nonblank translation string',
    'ru-RU/common: "Items": plural key must include {count}',
    'ru-RU/common: "Invalid": expected a string or plural object',
  ]);
});

test('reports duplicate keys across domains even if the merged translation is valid', async () => {
  const locale = fixture('ru-RU', { common: { Shared: 'Первый' }, errors: { Shared: 'Второй' } });
  assert.deepEqual(await catalogErrors([locale]), ['ru-RU: "Shared" is defined in both common and errors']);
});

test('compares all catalog keys in both directions, including unused API details', async () => {
  const ru = fixture('ru-RU', { errors: { 'Known API failure': 'Ошибка' } });
  const fr = fixture('fr-FR', { errors: { 'Other API failure': 'Erreur' } });
  assert.deepEqual(await catalogErrors([ru, fr]), [
    'fr-FR: missing base key "Known API failure" from ru-RU',
    'fr-FR: extra key "Other API failure" absent from ru-RU',
  ]);
});

test('does not skip languages with missing or rejected catalog loaders', async () => {
  await assert.rejects(catalogErrors([{ tag: 'fr-FR' }]), /fr-FR: missing catalog loader/u);
  await assert.rejects(
    catalogErrors([{ tag: 'fr-FR', load: () => import('./missing-catalog-fixture.ts') }]),
    (error) => error.message === 'fr-FR: catalog loader failed' && error.cause?.code === 'ERR_MODULE_NOT_FOUND',
  );
});
