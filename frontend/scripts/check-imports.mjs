import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { normalizePath, resolveConfig } from 'vite';
import { analyze, isSource } from './import-graph.mjs';
import { owner, publicLeaves } from './ownership.mjs';

const config = await resolveConfig({}, 'serve');
const root = normalizePath(resolve(config.root, 'src'));
const aliases = config.resolve.alias.map(({find, replacement}) => {
  replacement = normalizePath(replacement);
  return {find, replacement: replacement === root || replacement.startsWith(`${root}/`)
    ? `/src${replacement.slice(root.length)}` : replacement};
});
const paths = new Set(readdirSync(root, {recursive: true, withFileTypes: true})
  .filter(entry => entry.isFile())
  .map(entry => normalizePath(relative(root, resolve(entry.parentPath, entry.name)))));
const files = new Map([...paths].filter(isSource)
  .map(file => [file, readFileSync(resolve(root, file), 'utf8')]));
const current = new Set(analyze(files, aliases, owner, publicLeaves, {
  extensions: config.resolve.extensions,
  hasFile: file => paths.has(file),
}));
const baseline = new Set(readFileSync(new URL('./legacy-imports.txt', import.meta.url), 'utf8').split(/\r?\n/).filter(Boolean));
const added = [...current].filter(edge => !baseline.has(edge));
const removed = [...baseline].filter(edge => !current.has(edge));
if (added.length || removed.length) {
  if (added.length) console.error('Forbidden imports (fix the dependency):\n' + added.join('\n'));
  if (removed.length) console.error('Resolved legacy imports (remove these exceptions):\n' + removed.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Checked ${files.size} modules; ${baseline.size} exact legacy exceptions.`);
}
