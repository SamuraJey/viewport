import { parse } from '@babel/parser';
import { posix as path } from 'node:path';
import { APP, SHARED } from './ownership.mjs';

const viteExtensions = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'];
const nonExecutingLoaders = /(?:\?|&)(?:raw|url|worker|sharedworker)(?:&|$)/;
const isDeclaration = (file) => /\.d\.[cm]?ts$/.test(file);

// Production imports only. Tests may exercise multiple capabilities together.
export const isSource = (file) => /\.[cm]?[jt]sx?$/.test(file) &&
  !/(?:^|\/)(?:__tests__|test-shims)\/|\.test\.[^/]+$|^setupTests\.ts$/.test(file);

function literalString(node) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
}

function workerEntry(node) {
  if (node.callee.type !== 'Identifier' || !['Worker', 'SharedWorker'].includes(node.callee.name)) return;
  const [url] = node.arguments;
  if (url?.type !== 'NewExpression' || url.callee.type !== 'Identifier' || url.callee.name !== 'URL') return;
  const [entry, base] = url.arguments;
  if (base?.type === 'MemberExpression' && !base.computed && base.property.name === 'url' &&
      base.object.type === 'MetaProperty' && base.object.meta.name === 'import' &&
      base.object.property.name === 'meta') {
    return literalString(entry);
  }
}

function* imports(node) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'ImportDeclaration':
      // Inline type specifiers can leave a side-effect import under verbatimModuleSyntax.
      yield [node.source.value, node.importKind !== 'type'];
      return;
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      if (node.source) {
        const onlyTypes = node.exportKind === 'type' ||
          (node.specifiers?.length > 0 && node.specifiers.every(s => s.exportKind === 'type'));
        yield [node.source.value, !onlyTypes];
        return;
      }
      break;
    case 'TSImportType':
      yield [node.argument.value, false];
      break; // Type arguments may contain further import types.
    case 'ImportExpression': {
      const id = literalString(node.source);
      if (id != null) yield [id, true];
      break;
    }
    case 'NewExpression': {
      const entry = workerEntry(node);
      if (entry != null) yield [entry, false]; // Workers execute in a separate context.
      break;
    }
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) { for (const item of child) yield* imports(item); }
    else if (child?.type) yield* imports(child);
  }
}

function resolveLocal(from, id, hasFile, aliases, extensions, value) {
  for (const {find, replacement} of aliases) {
    if (typeof find === 'string' ? id === find || id.startsWith(`${find}/`) || id.startsWith(`${find}?`) : find.test(id)) {
      id = id.replace(find, replacement);
      break;
    }
  }
  const [pathname] = id.split(/[?#]/, 1);
  const base = pathname.startsWith('/src/') ? path.normalize(pathname.slice(5))
    : pathname.startsWith('.') ? path.join(path.dirname(from), pathname) : null;
  if (base == null) return null;
  if (hasFile(base)) return base;

  // Vite checks TS equivalents for an explicit JS extension before appending extensions.
  const jsExtension = path.extname(base);
  if (/\.(?:[cm]?js|jsx)$/.test(jsExtension)) {
    const stem = base.slice(0, -jsExtension.length);
    const tsFile = stem + jsExtension.replace('js', 'ts');
    if (hasFile(tsFile)) return tsFile;
    if (jsExtension === '.js' && hasFile(`${stem}.tsx`)) return `${stem}.tsx`;
  }
  for (const stem of [base, `${base}/index`]) {
    for (const ext of extensions) {
      const file = stem + ext;
      if (hasFile(file)) return file;
    }
  }
  // Declaration-only modules can still be referenced by TypeScript.
  if (!value) {
    for (const file of [`${base}.d.ts`, `${base}/index.d.ts`]) {
      if (hasFile(file)) return file;
    }
  }
  return null;
}

export function analyze(files, aliases, owner, publicLeaves, {
  extensions = viteExtensions, hasFile = file => files.has(file),
} = {}) {
  const violations = new Set();
  const runtime = new Map();
  for (const [file, text] of files) {
    const values = new Set();
    runtime.set(file, values);
    const declaration = isDeclaration(file);
    const plugins = [];
    if (/\.[cm]?tsx?$/.test(file)) plugins.push(['typescript', {dts: declaration}]);
    if (file.endsWith('x')) plugins.push('jsx');
    const ast = parse(text, { sourceType: 'module', plugins, createImportExpressions: true });
    for (const [id, value] of imports(ast.program)) {
      const target = resolveLocal(file, id, hasFile, aliases, extensions, value);
      if (!files.has(target)) continue; // Assets, tests, and other out-of-graph targets.
      const a = owner(file), b = owner(target);
      if (a !== b && a !== APP && b !== SHARED && (a === SHARED || b === APP || !publicLeaves.has(target))) {
        violations.add(`ownership: ${file} -> ${target}`);
      }
      if (value && !declaration && !isDeclaration(target) && !nonExecutingLoaders.test(id.split('#', 1)[0])) {
        values.add(target);
      }
    }
  }
  // Record every cyclic edge, not one path per component: a new chord in an
  // existing legacy cycle must fail even when its members have not changed.
  for (const [file, dependencies] of runtime) {
    for (const target of dependencies) {
      const pending = [target], seen = new Set();
      while (pending.length) {
        const next = pending.pop();
        if (next === file) { violations.add(`cycle: ${file} -> ${target}`); break; }
        if (seen.has(next)) continue;
        seen.add(next);
        pending.push(...runtime.get(next));
      }
    }
  }
  return [...violations].sort();
}
