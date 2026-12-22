/**
 * A host with no keeper script on disk (a single-file executable) starts itself as the
 * keeper: `keeper: { args }` names the arguments that make it one.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalLink } from '../src/stdio';

const POSIX = process.platform !== 'win32';
const HOST = fileURLToPath(new URL('./fixtures/keeper-entry-host.ts', import.meta.url));

describe.skipIf(!POSIX)('a host that is its own keeper', () => {
  it('runs this executable with the given arguments, and keeps the agent there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-keeper-entry-'));
    const marker = join(dir, 'marker');
    const link = await openLocalLink({
      keeper: {
        args: [
          HOST,
          'keeper',
          marker,
        ],
      },
    });
    try {
      assert(link.launch);
      const transport = await link.launch({
        command: process.execPath,
        args: [
          '-e',
          'setInterval(() => {}, 1000)',
        ],
      });
      expect(readFileSync(marker, 'utf8')).toBe('started');
      // A kept agent can be reattached by a later host; a plain child cannot.
      expect(transport.reattach).toBeDefined();
    } finally {
      await link.close();
      rmSync(dir, {
        recursive: true,
      });
    }
  }, 20e3);
});
