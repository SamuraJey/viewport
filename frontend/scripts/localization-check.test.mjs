import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const checker = resolve('scripts/localization-check.mjs');
function runCheck({
  source = '',
  catalog = 'export default {};',
  modules = {},
  extraCatalogs = {},
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'localization-check-'));
  try {
    const locales = { ru: catalog, ...extraCatalogs };
    for (const locale of Object.keys(locales))
      mkdirSync(join(root, `src/i18n/${locale}`), { recursive: true });
    const definitions = Object.keys(locales).map(
      (locale) =>
        `{ tag: '${locale === 'ru' ? 'ru-RU' : `${locale}-XX`}', load: () => import('./${locale}') }`,
    );
    writeFileSync(
      join(root, 'src/i18n/index.ts'),
      `export const languages = [${definitions.join(', ')}] as const satisfies readonly { tag: string; load: () => Promise<unknown> }[];`,
    );
    for (const [locale, contents] of Object.entries(locales))
      writeFileSync(join(root, `src/i18n/${locale}/index.ts`), contents);
    for (const [name, content] of Object.entries(modules))
      writeFileSync(join(root, `src/i18n/ru/${name}`), content);
    writeFileSync(join(root, 'src/example.tsx'), source);
    mkdirSync(join(root, 'src/__tests__'), { recursive: true });
    writeFileSync(
      join(root, 'src/__tests__/fixture.test.ts'),
      "t('Unregistered test-only string');",
    );
    return spawnSync(process.execPath, [checker], { cwd: root, encoding: 'utf8' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('validates literal API fallback keys, including keys not otherwise referenced', () => {
  const result = runCheck({
    source:
      "function example(message) { return translateKnownMessage(message, 'Known API failure'); }",
    catalog:
      "export default { 'Known API failure': 'Известная ошибка', 'Unreferenced API failure': 'Другая ошибка' };",
  });
  assert.equal(result.status, 0, result.stderr);
});

test('reports duplicate keys across imported catalog modules', () => {
  const result = runCheck({
    catalog:
      "import first from './first'; import second from './second'; export default { ...first, ...second };",
    modules: {
      'first.ts': "export default { Shared: 'Первый' };",
      'second.ts': "export default { Shared: 'Второй' };",
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /defined in both/);
});

test('accepts plural objects and simple count-interpolated messages', () => {
  const result = runCheck({
    source:
      "function example() { t('{count} file', { count: 2 }); t('{count} photo', { count: 3 }); }",
    catalog:
      "export default { '{count} file': { one: '{count} файл', few: '{count} файла', many: '{count} файлов', other: '{count} файла' }, '{count} photo': '{count} фото' };",
  });
  assert.equal(result.status, 0, result.stderr);
});

test('reports missing source keys and mismatched translated placeholders', () => {
  const result = runCheck({
    source: "function example() { t('Missing label'); t('Hello {name}'); }",
    catalog: "export default { 'Hello {name}': 'Привет {user}' };",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing translation key \"Missing label\"/);
  assert.match(result.stderr, /catalog placeholder mismatch.*Hello \{name\}/);
});

test('rejects empty catalog translations', () => {
  const result = runCheck({
    source: "function example() { t('Empty'); }",
    catalog: "export default { Empty: '' };",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty catalog translation.*Empty/);
});

test('reports duplicate keys within a catalog module', () => {
  const result = runCheck({
    catalog: "export default { Duplicate: 'а', Duplicate: 'б' };",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /duplicate catalog key/);
});

test('validates plural categories and requires count in plural-object keys', () => {
  const result = runCheck({
    catalog:
      "export default { 'Count {count}': { one: 'Один {count}', wrong: '{count}', other: '{count}' }, Items: { one: 'Один', other: 'Несколько' } };",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ru-RU invalid plural category wrong/);
  assert.match(result.stderr, /plural catalog key must include \{count\}: \"Items\"/);
});

test('requires non-base catalogs to include unused base keys', () => {
  const result = runCheck({
    catalog: "export default { Visible: 'Видимый', 'Known API failure': 'Ошибка' };",
    extraCatalogs: { fr: "export default { Visible: 'Visible' };" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fr-XX catalog is missing base key \"Known API failure\"/);
});

test('fails unresolved language loaders instead of falling back to a hardcoded catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'localization-check-loader-'));
  try {
    mkdirSync(join(root, 'src/i18n'), { recursive: true });
    writeFileSync(
      join(root, 'src/i18n/index.ts'),
      "export const languages = [{ tag: 'xx-XX', load: () => import('./missing') }];",
    );
    writeFileSync(join(root, 'src/example.tsx'), '');
    const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /catalog loader import cannot be resolved/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('flags adjacent untranslated JSX text and custom label props but not machine option values', () => {
  const result = runCheck({
    source:
      '<><span>Hello</span><span>world</span><button aria-label="Open settings" /><Picker triggerAriaLabel="Choose layout" label="Masonry" /><option value="original" /></>',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /untranslated JSX text "Hello"/);
  assert.match(result.stderr, /untranslated aria-label prop/);
  assert.match(result.stderr, /untranslated triggerAriaLabel prop/);
  assert.match(result.stderr, /untranslated label prop/);
  assert.doesNotMatch(result.stderr, /untranslated value prop/);
});

test('checks the output of conditional JSX props, not the conditions or translation arguments', () => {
  const result = runCheck({
    source: `<>
      <Picker title={target?.kind === 'photo' ? t('Download photo') : t('Download files')} />
      <Picker label={Boolean('technical flag') && 'Gallery settings'} />
      <Picker placeholder={draft.name ?? 'Name this gallery'} />
      <Picker tooltip={'Open gallery ' + draft.name} />
    </>`,
    catalog: "export default { 'Download photo': 'Скачать фото', 'Download files': 'Скачать файлы' };",
  });
  assert.match(result.stderr, /untranslated label prop "Gallery settings"/);
  assert.match(result.stderr, /untranslated placeholder prop "Name this gallery"/);
  assert.match(result.stderr, /untranslated tooltip prop "Open gallery"/);
  assert.doesNotMatch(result.stderr, /untranslated title prop|technical flag/);
});

test('flags module-scope eager t calls and eager initializer callbacks but skips function bodies', () => {
  const stale = runCheck({
    source: "const layoutOptions = [{ label: t('Masonry') }];",
    catalog: "export default { Masonry: 'Кирпичная кладка' };",
  });
  assert.match(stale.stderr, /module-scope eager t\(\) call/);

  const callback = runCheck({
    source: "const options = ['Masonry'].map(() => ({ label: t('Masonry') }));",
    catalog: "export default { Masonry: 'Кирпичная кладка' };",
  });
  assert.match(callback.stderr, /module-scope eager t\(\) call/);

  const functionBody = runCheck({
    source: "function getOptions() { return [{ label: t('Masonry') }]; }",
    catalog: "export default { Masonry: 'Кирпичная кладка' };",
  });
  assert.equal(functionBody.status, 0, functionBody.stderr);
});

test('skips deferred methods, getters and instance fields, but checks static class initializers', () => {
  const source = `
    class Example {
      label = t('Masonry');
      render() { return t('Masonry'); }
      static get label() { return t('Masonry'); }
      #privateMethod() { return t('Masonry'); }
    }
    const copy = { get layout() { return t('Masonry'); } };
  `;
  const catalog = "export default { Masonry: 'Кирпичная кладка' };";
  const deferred = runCheck({ source, catalog });
  assert.equal(deferred.status, 0, deferred.stderr);

  const eager = runCheck({
    source: `class Example {
      static layout = t('Masonry');
      static { this.layout = t('Masonry'); }
      [t('Masonry')]() {}
    }`,
    catalog,
  });
  assert.notEqual(eager.status, 0);
  assert.equal(eager.stderr.match(/module-scope eager t\(\) call/g)?.length, 3, eager.stderr);
});

test('flags module-scope locale-dependent Intl formatters', () => {
  const result = runCheck({
    source: 'const date = new Intl.DateTimeFormat(locale); const number = Intl.NumberFormat(getLocale());',
  });
  assert.equal(result.stderr.match(/module-scope locale-dependent formatter/g)?.length, 2, result.stderr);
});

test('ignores test fixtures while permitting technical labels, units, and branding', () => {
  const result = runCheck({
    source: '<><span>MB</span><span>API</span><span>PNG</span><span>Viewport</span></>',
    modules: {},
  });
  assert.equal(result.status, 0, result.stderr);
});
