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
