import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { parse } from '@babel/parser';

const sourceRoot = resolve('src');
const i18nRoot = resolve('src/i18n');
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.jsx']);
const filesUnder = (root) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
const sourceFiles = filesUnder(sourceRoot).filter((file) => {
  const path = relative(sourceRoot, file).split(/[\\/]/);
  return (
    sourceExtensions.has(extname(file)) &&
    !file.startsWith(`${i18nRoot}/`) &&
    !path.some((part) =>
      ['__tests__', '__fixtures__', 'fixtures', 'test', 'tests'].includes(part),
    ) &&
    !/\.(?:test|spec)\.[^.]+$/u.test(file)
  );
});
const parseFile = (file) =>
  parse(readFileSync(file, 'utf8'), {
    sourceType: 'module',
    plugins: ['typescript', 'jsx', 'decorators-legacy', 'importAttributes'],
  });
const errors = [];
const report = (message) => errors.push(message);
const location = (file, node) => `${relative(sourceRoot, file)}:${node.loc?.start.line ?? 1}`;
const unwrap = (node) =>
  node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression'
    ? unwrap(node.expression)
    : node;
const stringValue = (node) => (node?.type === 'StringLiteral' ? node.value : undefined);

function resolveModule(from, specifier) {
  const base = resolve(dirname(from), specifier);
  for (const suffix of [
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '/index.ts',
    '/index.tsx',
    '/index.js',
    '/index.jsx',
  ]) {
    const candidate = `${base}${suffix}`;
    try {
      readFileSync(candidate);
      return candidate;
    } catch {}
  }
  return undefined;
}

function findImportSpecifiers(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.type === 'CallExpression' && node.callee.type === 'Import') {
    const specifier = stringValue(node.arguments[0]);
    if (specifier !== undefined) found.push(specifier);
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value)
        if (child && typeof child.type === 'string') findImportSpecifiers(child, found);
    } else if (value && typeof value.type === 'string') findImportSpecifiers(value, found);
  }
  return found;
}

function property(object, name) {
  if (object?.type !== 'ObjectExpression') return undefined;
  return object.properties.find(
    (item) =>
      item.type === 'ObjectProperty' &&
      !item.computed &&
      (item.key.type === 'Identifier' ? item.key.name : stringValue(item.key)) === name,
  )?.value;
}

function registeredCatalogs(languageFile) {
  const ast = parseFile(languageFile);
  const languages = ast.program.body.flatMap((statement) => {
    const declaration =
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    return declaration?.type === 'VariableDeclaration'
      ? declaration.declarations
          .filter((item) => item.id.type === 'Identifier' && item.id.name === 'languages')
          .map((item) => unwrap(item.init))
      : [];
  });
  if (languages.length !== 1 || languages[0]?.type !== 'ArrayExpression') {
    report(`${relative(sourceRoot, languageFile)} must define a static languages array`);
    return [];
  }
  const catalogs = [];
  for (const definition of languages[0].elements) {
    const object = unwrap(definition);
    const tag = stringValue(property(object, 'tag'));
    const loader = property(object, 'load');
    if (loader === undefined) continue;
    if (!tag) {
      report(
        `${relative(sourceRoot, languageFile)} has a catalog loader without a literal language tag`,
      );
      continue;
    }
    const specifiers = findImportSpecifiers(loader);
    if (specifiers.length !== 1) {
      report(`${tag} catalog loader must contain exactly one literal dynamic import`);
      continue;
    }
    const file = resolveModule(languageFile, specifiers[0]);
    if (!file) {
      report(`${tag} catalog loader import cannot be resolved: ${specifiers[0]}`);
      continue;
    }
    catalogs.push({ tag, file });
  }
  if (!catalogs.length) report('No registered translation catalog loaders were found');
  return catalogs;
}

function collectCatalog(file, tag, keyRegistry, imported = new Map(), stack = []) {
  if (stack.includes(file)) {
    report(
      `Catalog import cycle: ${stack
        .concat(file)
        .map((item) => relative(i18nRoot, item))
        .join(' -> ')}`,
    );
    return new Map();
  }
  if (imported.has(file)) return imported.get(file);
  const ast = parseFile(file);
  const bindings = new Map();
  for (const statement of ast.program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const target = resolveModule(file, statement.source.value);
    if (!target) {
      report(
        `${tag} catalog import cannot be resolved in ${relative(i18nRoot, file)}: ${statement.source.value}`,
      );
      continue;
    }
    for (const spec of statement.specifiers) {
      if (spec.type === 'ImportDefaultSpecifier')
        bindings.set(
          spec.local.name,
          collectCatalog(target, tag, keyRegistry, imported, [...stack, file]),
        );
    }
  }
  const declaration = ast.program.body.find(
    (statement) => statement.type === 'ExportDefaultDeclaration',
  );
  const object = unwrap(declaration?.declaration);
  const result = new Map();
  if (object?.type !== 'ObjectExpression') {
    report(`${tag} catalog module must default-export an object: ${relative(i18nRoot, file)}`);
    imported.set(file, result);
    return result;
  }
  for (const item of object.properties) {
    if (item.type === 'SpreadElement') {
      const spread =
        item.argument.type === 'Identifier' ? bindings.get(item.argument.name) : undefined;
      if (!spread) {
        report(`${tag} catalog spread cannot be resolved in ${relative(i18nRoot, file)}`);
        continue;
      }
      for (const [key, entry] of spread) {
        if (result.has(key))
          report(
            `${tag} duplicate catalog key ${JSON.stringify(key)} in ${relative(i18nRoot, file)} (spread conflict)`,
          );
        result.set(key, entry);
      }
      continue;
    }
    if (item.type !== 'ObjectProperty' || item.computed) continue;
    const key = item.key.type === 'Identifier' ? item.key.name : stringValue(item.key);
    if (typeof key !== 'string') continue;
    const value = unwrap(item.value);
    const message = stringValue(value);
    let entry;
    if (message !== undefined) {
      entry = { messages: [message], categories: undefined };
      if (!message.trim())
        report(
          `${tag} empty catalog translation in ${relative(i18nRoot, file)} for ${JSON.stringify(key)}`,
        );
    } else if (value.type === 'ObjectExpression') {
      const messages = [];
      const categories = new Set();
      for (const field of value.properties) {
        if (field.type !== 'ObjectProperty' || field.computed) continue;
        const category = field.key.type === 'Identifier' ? field.key.name : stringValue(field.key);
        const pluralMessage = stringValue(unwrap(field.value));
        if (typeof category === 'string' && pluralMessage !== undefined) {
          categories.add(category);
          messages.push(pluralMessage);
          if (!pluralMessage.trim())
            report(`${tag} empty plural translation for ${JSON.stringify(key)} (${category})`);
        }
      }
      entry = { messages, categories };
      const placeholders = new Set([...key.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
      if (!placeholders.has('count')) {
        report(`${tag} plural catalog key must include {count}: ${JSON.stringify(key)}`);
      }
      if (!categories.has('other'))
        report(
          `${tag} plural entry lacks other: ${relative(i18nRoot, file)} ${JSON.stringify(key)}`,
        );
      const allowed = new Set(new Intl.PluralRules(tag).resolvedOptions().pluralCategories);
      for (const category of categories) {
        if (!allowed.has(category) && category !== 'other')
          report(`${tag} invalid plural category ${category} for ${JSON.stringify(key)}`);
      }
    } else {
      report(
        `${tag} catalog value must be a string or plural object: ${relative(i18nRoot, file)} ${JSON.stringify(key)}`,
      );
      continue;
    }
    const placeholders = new Set([...key.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
    for (const messageText of entry.messages) {
      const translated = new Set([...messageText.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
      if (!sameSet(placeholders, translated))
        report(
          `${tag} catalog placeholder mismatch in ${relative(i18nRoot, file)} for ${JSON.stringify(key)}`,
        );
    }
    if (result.has(key))
      report(`${tag} duplicate catalog key ${JSON.stringify(key)} in ${relative(i18nRoot, file)}`);
    result.set(key, entry);
    const previous = keyRegistry.get(key);
    if (previous)
      report(
        `${tag} catalog key ${JSON.stringify(key)} is defined in both ${relative(i18nRoot, previous)} and ${relative(i18nRoot, file)}`,
      );
    else keyRegistry.set(key, file);
  }
  imported.set(file, result);
  return result;
}

function sameSet(left, right) {
  return left.size === right.size && [...left].every((item) => right.has(item));
}

const languageFile = resolve(i18nRoot, 'index.ts');
const catalogRoots = registeredCatalogs(languageFile);
const catalogs = catalogRoots.map(({ tag, file }) => {
  const keys = new Map();
  return { tag, file, entries: collectCatalog(file, tag, keys), keys };
});
const baseCatalog = catalogs[0];
if (baseCatalog) {
  for (const catalog of catalogs.slice(1)) {
    for (const key of baseCatalog.entries.keys()) {
      if (!catalog.entries.has(key))
        report(
          `${catalog.tag} catalog is missing base key ${JSON.stringify(key)} from ${baseCatalog.tag}`,
        );
    }
    for (const key of catalog.entries.keys()) {
      if (!baseCatalog.entries.has(key))
        report(
          `${catalog.tag} catalog has key ${JSON.stringify(key)} absent from base catalog ${baseCatalog.tag}: ${JSON.stringify(key)}`,
        );
    }
  }
}

const textExceptions =
  /^(?:[A-Z]{2,6}|(?:\d+(?:\.\d+)?\s*)?(?:B|KB|MB|GB|TB|px|rem|em|%|ms|s|fps)|Viewport|Unsplash|Google)$/u;
const copyProp =
  /(?:label|title|description|placeholder|caption|tooltip|hint|helpertext|emptytext|message|copy|text)$/iu;
const eagerCallbackMethods = new Set([
  'map',
  'flatMap',
  'forEach',
  'filter',
  'some',
  'every',
  'reduce',
  'reduceRight',
  'sort',
]);
const localeFormatters = new Set([
  'DateTimeFormat',
  'NumberFormat',
  'RelativeTimeFormat',
  'PluralRules',
  'Collator',
]);
function memberName(node) {
  return node?.type === 'MemberExpression'
    ? node.computed
      ? stringValue(node.property)
      : node.property.name
    : undefined;
}
function eachChild(node, visit) {
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'extra'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') visit(child);
    } else if (value && typeof value.type === 'string') {
      visit(value);
    }
  }
}

function* copyStrings(node) {
  const copy = unwrap(node);
  switch (copy?.type) {
    case 'JSXExpressionContainer':
      yield* copyStrings(copy.expression);
      break;
    case 'ConditionalExpression':
      yield* copyStrings(copy.consequent);
      yield* copyStrings(copy.alternate);
      break;
    case 'LogicalExpression':
      if (copy.operator !== '&&') yield* copyStrings(copy.left);
      yield* copyStrings(copy.right);
      break;
    case 'BinaryExpression':
      if (copy.operator === '+') {
        yield* copyStrings(copy.left);
        yield* copyStrings(copy.right);
      }
      break;
    case 'SequenceExpression':
      yield* copyStrings(copy.expressions.at(-1));
      break;
    case 'StringLiteral':
      yield copy.value;
      break;
    case 'TemplateLiteral':
      if (copy.expressions.length === 0) yield copy.quasis[0].value.cooked ?? '';
      break;
  }
}

const functionExpressions = new Set(['FunctionExpression', 'ArrowFunctionExpression']);
const methodDeclarations = new Set(['ClassMethod', 'ClassPrivateMethod', 'ObjectMethod']);
const classFields = new Set(['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty']);
for (const file of sourceFiles) {
  const ast = parseFile(file);
  const localeNames = new Set(['locale']);
  const localeGetters = new Set(['getLocale', 'useLocale']);
  for (const statement of ast.program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const importedName =
        specifier.imported.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported.value;
      if (importedName === 'locale') localeNames.add(specifier.local.name);
      if (importedName === 'getLocale' || importedName === 'useLocale')
        localeGetters.add(specifier.local.name);
    }
  }
  const localeReference = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Identifier' && localeNames.has(node.name)) return true;
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      localeGetters.has(node.callee.name)
    )
      return true;
    if (node.type === 'MemberExpression' && node.property.name === 'locale') return true;
    for (const value of Object.values(node)) {
      if (Array.isArray(value) && value.some((child) => localeReference(child))) return true;
      if (value && typeof value.type === 'string' && localeReference(value)) return true;
    }
    return false;
  };
  const reportTranslationKey = (node, callee) => {
    const key = stringValue(node.arguments[callee.name === 'translateKnownMessage' ? 1 : 0]);
    if (key === undefined) return;
    for (const catalog of catalogs) {
      if (!catalog.entries.has(key)) {
        report(
          `${location(file, node)} missing translation key ${JSON.stringify(key)} in ${catalog.tag}`,
        );
      }
    }
  };
  const inspectEager = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration' || functionExpressions.has(node.type)) return;
    if (methodDeclarations.has(node.type) || classFields.has(node.type)) {
      if (node.computed) inspectEager(node.key);
      for (const decorator of node.decorators ?? []) inspectEager(decorator);
      if (node.static && classFields.has(node.type)) inspectEager(node.value);
      return;
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = unwrap(node.callee);
      if (node.type === 'CallExpression' && callee?.type === 'Identifier' &&
          ['t', 'translateKnownMessage'].includes(callee.name)) {
        report(
          `${location(file, node)} module-scope eager ${callee.name}() call; use a locale subscription in rendered code`,
        );
      }
      if (callee?.type === 'MemberExpression' && callee.object.type === 'Identifier' &&
          callee.object.name === 'Intl' && localeFormatters.has(memberName(callee)) &&
          localeReference(node.arguments[0])) {
        report(
          `${location(file, node)} module-scope locale-dependent formatter; create it from a live locale subscription`,
        );
      }
      if (functionExpressions.has(callee?.type)) inspectEager(callee.body);
      else inspectEager(callee);
      const eagerCallback = node.type === 'CallExpression' && eagerCallbackMethods.has(memberName(callee));
      for (const argument of node.arguments) {
        const expression = unwrap(argument);
        if (eagerCallback && functionExpressions.has(expression?.type)) inspectEager(expression.body);
        else inspectEager(expression);
      }
      return;
    }
    eachChild(node, inspectEager);
  };
  eachChild(ast.program, inspectEager);
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      ['t', 'translateKnownMessage'].includes(node.callee.name)
    )
      reportTranslationKey(node, node.callee);
    if (node.type === 'JSXText') {
      const text = node.value.replace(/\s+/g, ' ').trim();
      if (/\p{L}{2}/u.test(text) && !textExceptions.test(text)) {
        report(`${location(file, node)} untranslated JSX text ${JSON.stringify(text)}`);
      }
    }
    if (node.type === 'JSXAttribute' && copyProp.test(node.name.name)) {
      for (const text of copyStrings(node.value)) {
        const trimmed = text.trim();
        if (/\p{L}{2}/u.test(trimmed) && !textExceptions.test(trimmed)) {
          report(
            `${location(file, node)} untranslated ${node.name.name} prop ${JSON.stringify(trimmed)}`,
          );
        }
      }
    }
    eachChild(node, visit);
  };
  visit(ast.program);
}

if (errors.length) {
  console.error(
    `Localization check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):\n${errors.map((error) => `- ${error}`).join('\n')}`,
  );
  process.exitCode = 1;
} else {
  const keys = catalogs.reduce((sum, catalog) => sum + catalog.keys.size, 0);
  console.log(
    `Localization check passed: ${sourceFiles.length} source modules, ${keys} catalog keys across ${catalogs.length} registered catalogs.`,
  );
}
