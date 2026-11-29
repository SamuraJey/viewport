import { readdirSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { resolveConfig } from 'vite';
import { analyze, isSource } from './import-graph.mjs';
import { owner, publicLeaves } from './ownership.mjs';

const config = await resolveConfig({}, 'serve');
const root = resolve(config.root, 'src');
const aliases = config.resolve.alias.map(({find, replacement}) => ({find,
  replacement: replacement.startsWith(root + sep) || replacement === root
    ? '/src' + replacement.slice(root.length) : replacement,
}));
const files = new Map(readdirSync(root, {recursive: true}).filter(isSource)
  .map(file => [file, readFileSync(resolve(root, file), 'utf8')]));
const current = new Set(analyze(files, aliases, owner, publicLeaves));
const baseline = new Set(readFileSync(new URL('./legacy-imports.txt', import.meta.url), 'utf8').split('\n').filter(Boolean));
const added = [...current].filter(edge => !baseline.has(edge));
const removed = [...baseline].filter(edge => !current.has(edge));
if (added.length || removed.length) {
  if (added.length) console.error('Forbidden imports (fix the dependency):\n' + added.join('\n'));
  if (removed.length) console.error('Resolved legacy imports (remove these exceptions):\n' + removed.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Checked ${files.size} modules; ${baseline.size} exact legacy exceptions.`);
}
