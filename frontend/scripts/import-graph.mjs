import { parse } from '@babel/parser';
import { posix as path } from 'node:path';

// Production imports only. Tests may exercise multiple capabilities together.
export const isSource = (file) => /\.[cm]?[jt]sx?$/.test(file) &&
  !/(?:^|\/)(?:__tests__|test-shims)\/|\.test\.[^/]+$|^setupTests\.ts$/.test(file);

function* imports(node) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      if (node.source) {
        const onlyTypes = node.importKind === 'type' || node.exportKind === 'type' ||
          (node.specifiers?.length > 0 && node.specifiers.every(s => (s.importKind ?? s.exportKind) === 'type'));
        yield [node.source.value, !onlyTypes];
        return;
      }
      break;
    case 'TSImportType': yield [node.argument.value, false]; return;
    case 'ImportExpression':
      if (node.source.type === 'StringLiteral') yield [node.source.value, true];
      else if (node.source.type === 'TemplateLiteral' && !node.source.expressions.length) yield [node.source.quasis[0].value.cooked, true];
      return;
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) { for (const item of child) yield* imports(item); }
    else if (child?.type) yield* imports(child);
  }
}

function resolveLocal(from, id, files, aliases) {
  for (const {find, replacement} of aliases) {
    if (typeof find === 'string' ? id === find || id.startsWith(`${find}/`) : find.test(id)) {
      id = id.replace(find, replacement);
      break;
    }
  }
  id = id.split('?', 1)[0];
  const base = id.startsWith('/src/') ? id.slice(5) : id.startsWith('.') ? path.join(path.dirname(from), id) : null;
  if (base == null) return null; // A dependency outside the application graph.
  for (const candidate of [base, base.replace(/\.m?js$/, '.ts'), base.replace(/\.jsx?$/, '.tsx'),
    ...['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.d.ts'].flatMap(ext => [base + ext, `${base}/index${ext}`])]) {
    if (files.has(candidate)) return candidate;
  }
  return null; // Styles, assets, etc.; tsc and Vite diagnose unresolved modules.
}

export function analyze(files, aliases, owner, publicLeaves) {
  const violations = new Set();
  const runtime = new Map();
  for (const [file, text] of files) {
    const values = new Set();
    runtime.set(file, values);
    const declaration = file.endsWith('.d.ts');
    const ast = parse(text, { sourceType: 'module', plugins: [['typescript', {dts: declaration}], 'jsx'], createImportExpressions: true });
    for (const [id, value] of imports(ast.program)) {
      const target = resolveLocal(file, id, files, aliases);
      if (!target) continue;
      const a = owner(file), b = owner(target);
      if (a !== b && a !== 'app' && b !== 'shared' && (a === 'shared' || b === 'app' || !publicLeaves.has(target))) {
        violations.add(`ownership: ${file} -> ${target}`);
      }
      if (value && !declaration && !target.endsWith('.d.ts')) values.add(target);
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
