#!/usr/bin/env bun
/**
 * Build smoke test: the published-shape `dist/` must import under plain Node.js
 * ESM, not just Bun. Spawns the real `node` binary to import `dist/index.js`;
 * fails the build if Node cannot resolve the module graph (e.g. extensionless
 * imports that `add-js-extensions.ts` was supposed to fix).
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const distIndex = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const distConnections = fileURLToPath(new URL('../dist/connections/index.js', import.meta.url));

const program = [
  `Promise.all([import(${JSON.stringify(distIndex)}), import(${JSON.stringify(distConnections)})])`,
  '.then(([m, c]) => {',
  '  const count = Object.keys(m).length;',
  "  if (count < 1) { throw new Error('dist/index.js exported nothing'); }",
  '  const connCount = Object.keys(c).length;',
  "  if (typeof c.gatedAwaitTask !== 'function') { throw new Error('dist/connections/index.js missing gatedAwaitTask'); }",
  "  console.log('verify-node-esm: imported dist/index.js (' + count + ' exports) and dist/connections/index.js (' + connCount + ' exports) under Node');",
  '})',
  '.catch((error) => {',
  "  console.error('verify-node-esm FAILED: ' + (error && error.message ? error.message : error));",
  '  process.exit(1);',
  '});',
].join('\n');

execFileSync(
  'node',
  [
    '--input-type=module',
    '-e',
    program,
  ],
  {
    stdio: 'inherit',
  },
);
