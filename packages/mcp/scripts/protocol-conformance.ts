#!/usr/bin/env bun
/**
 * Runs the official MCP conformance suite against `mcp()`, for the newest
 * version with a handshake and the newest without one. The client it drives is
 * `test/conformance/client.ts`.
 */

import { fileURLToPath } from 'node:url';

const REVISIONS = [
  '2026-07-28',
  '2025-11-25',
];

const root = fileURLToPath(new URL('..', import.meta.url));
let failed = false;

for (const revision of REVISIONS) {
  const run = Bun.spawnSync(
    [
      'node',
      'node_modules/@modelcontextprotocol/conformance/dist/index.js',
      'client',
      '--command',
      `${process.execPath} test/conformance/client.ts`,
      '--requirements',
      revision,
    ],
    {
      cwd: root,
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  failed ||= run.exitCode !== 0;
}
process.exit(failed ? 1 : 0);
