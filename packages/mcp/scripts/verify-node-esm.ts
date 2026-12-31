#!/usr/bin/env bun
/**
 * Build smoke test: the published-shape `dist/` must import under plain Node.js
 * ESM, not just Bun. Spawns the real `node` binary to import each entry;
 * fails the build if Node cannot resolve the module graph (e.g. extensionless
 * imports that `add-js-extensions.ts` was supposed to fix).
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENTRIES = [
  'index.js',
  'conformance.js',
  'server.js',
];

for (const entry of ENTRIES) {
  verify(entry);
}

function verify(entry: string): void {
  const path = fileURLToPath(new URL(`../dist/${entry}`, import.meta.url));

  const program = [
    `import(${JSON.stringify(path)})`,
    '.then((m) => {',
    '  const count = Object.keys(m).length;',
    `  if (count < 1) { throw new Error('dist/${entry} exported nothing'); }`,
    `  console.log('verify-node-esm: imported dist/${entry} under Node with ' + count + ' exports');`,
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
}
