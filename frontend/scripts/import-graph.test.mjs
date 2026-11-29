import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze } from './import-graph.mjs';
import { owner, publicLeaves } from './ownership.mjs';

const check = (sources) => analyze(new Map(Object.entries(sources)), [{find: '@', replacement: '/src'}], owner, publicLeaves);

test('upload policy cannot depend on UI, even through an alias and a type re-export', () => {
  assert.deepEqual(check({
    'hooks/usePhotoUpload.ts': "export { type Validation } from '@/components/upload/validation'",
    'components/upload/validation.ts': 'export type Validation = boolean',
  }), ['ownership: hooks/usePhotoUpload.ts -> components/upload/validation.ts']);
});

test('composition within a feature is legal; shared and feature code cannot import a route', () => {
  assert.deepEqual(check({
    'features/confirmation/useConfirmation.tsx': "import './ConfirmationModal'; import('../../pages/Settings')",
    'features/confirmation/ConfirmationModal.tsx': '', 'pages/Settings.tsx': '',
    'shared/a.ts': "type Props = import('../pages/Settings').Props; import '@/features/confirmation/ConfirmationModal'",
  }), [
    'ownership: features/confirmation/useConfirmation.tsx -> pages/Settings.tsx',
    'ownership: shared/a.ts -> features/confirmation/ConfirmationModal.tsx',
    'ownership: shared/a.ts -> pages/Settings.tsx',
  ]);
});

test('type-only cycles are not runtime cycles; dynamic imports and mixed re-exports are', () => {
  const sources = {
    'shared/a.ts': "export { type A } from './b'", 'shared/b.ts': "const load = () => import('@/shared/a')",
  };
  assert.deepEqual(check(sources), []);
  sources['shared/a.ts'] = "export { type A, b } from './b'";
  assert.deepEqual(check(sources), ['cycle: shared/a.ts -> shared/b.ts', 'cycle: shared/b.ts -> shared/a.ts']);
});

test('resolves file extensions in Vite order before directory indexes', () => {
  const sources = {
    'shared/a.ts': "import './foo'",
    'shared/foo.tsx': "import './a'",
    'shared/foo/index.ts': '',
  };
  assert.deepEqual(check(sources), ['cycle: shared/a.ts -> shared/foo.tsx', 'cycle: shared/foo.tsx -> shared/a.ts']);
  sources['shared/foo.js'] = '';
  assert.deepEqual(check(sources), []);
});

test('asset and worker queries do not execute the underlying module in the importer', () => {
  for (const query of ['raw', 'url', 'worker', 'sharedworker', 'fixture&raw']) {
    assert.deepEqual(check({
      'shared/a.ts': `import b from './b.ts?${query}'`,
      'shared/b.ts': "import './a'",
    }), []);
  }
  assert.deepEqual(check({
    'shared/a.ts': "import '../features/gallery-management/private.ts?raw'",
    'features/gallery-management/private.ts': "import '../../shared/a'",
  }), ['ownership: shared/a.ts -> features/gallery-management/private.ts']);
});

test('declaration-level type imports are erased but inline-only imports can execute', () => {
  const sources = {
    'shared/a.ts': "import type { T } from './b'",
    'shared/b.ts': "import './a'; export type T = number",
  };
  assert.deepEqual(check(sources), []);
  sources['shared/a.ts'] = "import { type T } from './b'";
  assert.deepEqual(check(sources), ['cycle: shared/a.ts -> shared/b.ts', 'cycle: shared/b.ts -> shared/a.ts']);
});

test('parses angle-bracket assertions in TS and JSX in TSX', () => {
  assert.deepEqual(check({
    'shared/assertion.ts': "import '../features/gallery-management/private'; const value = <number>input",
    'shared/component.tsx': "import '../features/gallery-management/private'; const value = <div />",
    'features/gallery-management/private.ts': '',
  }), [
    'ownership: shared/assertion.ts -> features/gallery-management/private.ts',
    'ownership: shared/component.tsx -> features/gallery-management/private.ts',
  ]);
});

test('checks ownership of import types nested in other import types', () => {
  assert.deepEqual(check({
    'shared/a.ts': "type Photo = import('./contract').Box<import('../features/gallery-management/private').Photo>",
    'shared/contract.ts': 'export type Box<T> = { value: T }',
    'features/gallery-management/private.ts': 'export type Photo = string',
  }), ['ownership: shared/a.ts -> features/gallery-management/private.ts']);
});

test('capabilities named app or shared do not receive layer privileges', () => {
  assert.deepEqual(check({
    'features/app/a.ts': "import '../../pages/Dashboard'; import '../shared/private'",
    'features/shared/private.ts': '',
    'shared/a.ts': "import '../features/shared/private'",
    'pages/Dashboard.tsx': '',
  }), [
    'ownership: features/app/a.ts -> features/shared/private.ts',
    'ownership: features/app/a.ts -> pages/Dashboard.tsx',
    'ownership: shared/a.ts -> features/shared/private.ts',
  ]);
});

test('worker constructors enforce ownership without introducing same-context cycles', () => {
  for (const worker of ['Worker', 'SharedWorker']) {
    assert.deepEqual(check({
      'shared/a.ts': `new ${worker}(new URL('../features/upload/private.ts', import.meta.url), { type: 'module' })`,
      'features/upload/private.ts': "import '../../shared/a'",
    }), ['ownership: shared/a.ts -> features/upload/private.ts']);
  }
});
