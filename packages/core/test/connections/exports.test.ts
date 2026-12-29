import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as connections from '@noetic-tools/core/connections';
import { z } from 'zod';
import type { PendingConnectionEntry } from '../../src/index';
import {
  gatedAwaitTask,
  resumeDecision,
  sameInstance,
  stepIdempotencyKey,
  toolIdempotencyKey,
} from '../../src/index';

const PackageExportsSchema = z.object({
  exports: z.record(z.string(), z.unknown()),
});

describe('@noetic-tools/core connections exports', () => {
  it('exposes ./connections in package.json exports', () => {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const pkg = PackageExportsSchema.parse(JSON.parse(readFileSync(pkgPath, 'utf8')));
    expect(pkg.exports['./connections']).toEqual({
      bun: './src/connections/index.ts',
      types: './dist/connections/index.d.ts',
      default: './dist/connections/index.js',
    });
  });

  it('exports durability helpers and gatedAwaitTask from both ./connections and root', () => {
    expect(typeof connections.gatedAwaitTask).toBe('function');
    expect(connections.gatedAwaitTask).toBe(gatedAwaitTask);
    expect(connections.stepIdempotencyKey).toBe(stepIdempotencyKey);
    expect(connections.toolIdempotencyKey).toBe(toolIdempotencyKey);
    expect(connections.sameInstance).toBe(sameInstance);
    expect(connections.resumeDecision).toBe(resumeDecision);

    const entry: PendingConnectionEntry & connections.PendingConnectionEntry = {
      key: stepIdempotencyKey('exec-1', 'step-1'),
      connection: 'app',
      identity: {
        surface: 'browser',
        instance: 'i-1',
      },
      taskId: 't-1',
    };
    expect(entry.key).toBe('exec-1:step-1');
    expect(
      sameInstance(entry.identity, {
        surface: 'browser',
        instance: 'i-1',
        epoch: 2,
      }),
    ).toBe(true);
  });
});
