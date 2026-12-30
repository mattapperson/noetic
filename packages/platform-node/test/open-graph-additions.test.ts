// Paths added to an open graph over file storage, whose keys are file names of a limited length.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StorageAdapter } from '@noetic-tools/core';
import { AgentHarness, workflow } from '@noetic-tools/core';
import { createFileStorage } from '../src/file-storage';
import { createSqliteStorage } from '../src/sqlite-storage';

const thread = {
  threadId: 't',
};

describe('an open graph over file storage', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'noetic-open-graph-'));
  });

  afterEach(() => {
    rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  it('refuses an id too long for a file name, and goes on with the next addition', async () => {
    const harness = new AgentHarness({
      name: 'open',
      params: {},
      agentGraph: workflow({
        id: 'flow',
        document: {
          version: 1,
          root: {
            kind: 'inParallel',
            id: 'tasks',
            mode: 'settle',
            onFailure: 'hold',
            open: true,
            merge: 'results',
            paths: [],
          },
        },
      }),
      environment: {
        storage: {
          adapter: createFileStorage({
            root,
          }),
          park: {
            graceMs: 20,
          },
        },
      },
    });
    const add = (key: string, id: string) =>
      harness.execute(
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          key,
          add: [
            {
              kind: 'compute',
              id,
              expr: '1',
            },
          ],
        },
        thread,
      );
    await harness.execute('go', thread);
    await harness.getAgentResponse(thread);
    await expect(add('k', '長'.repeat(60))).rejects.toMatchObject({
      noeticError: {
        kind: 'paths_refused',
        code: 'invalid',
      },
    });
    const key = '鍵'.repeat(256);
    expect(await add(key, 'a')).toEqual({
      status: 'applied',
    });
    expect(await add(key, 'a')).toEqual({
      status: 'duplicate',
    });
    expect(
      await harness.execute(
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          close: true,
        },
        thread,
      ),
    ).toEqual({
      status: 'applied',
    });
    expect(JSON.parse((await harness.getAgentResponse(thread)).text)).toMatchObject([
      {
        stepId: 'a',
        status: 'fulfilled',
      },
    ]);
    await harness.close();
  });

  for (const kind of [
    'file',
    'sqlite',
  ] as const) {
    it(`compacts dropped paths cleanly over ${kind} storage via deleteIf`, async () => {
      const storage: StorageAdapter =
        kind === 'file'
          ? createFileStorage({
              root,
            })
          : createSqliteStorage({
              database: new Database(':memory:'),
            });
      const harness = new AgentHarness({
        name: `open-${kind}`,
        params: {},
        agentGraph: workflow({
          id: 'flow',
          document: {
            version: 1,
            root: {
              kind: 'inParallel',
              id: 'tasks',
              mode: 'settle',
              onFailure: 'hold',
              open: true,
              merge: 'results',
              paths: [],
            },
          },
        }),
        environment: {
          storage: {
            adapter: storage,
            park: {
              graceMs: 20,
              autoWake: false,
            },
          },
        },
      });
      await harness.execute('go', thread);
      await harness.getAgentResponse(thread);
      await harness.execute(
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          key: 'k1',
          add: [
            {
              kind: 'compute',
              id: 'a',
              expr: '1',
            },
          ],
        },
        thread,
      );
      await harness.waitForIdle();
      await harness.execute(
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          drop: [
            'a',
          ],
        },
        thread,
      );
      await harness.wake(thread);
      await harness.waitForIdle();

      // Even before compaction, `deleteClearedPaths` must remove cleared `:path:` marks via `deleteGuard`.
      const pathKeysBeforeCompact = (await storage.list('execution:')).filter((k) =>
        /:path:/.test(k),
      );
      expect(pathKeysBeforeCompact).toEqual([]);

      const receipt = await harness.execute(
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          compact: {},
        },
        thread,
      );
      expect(receipt.status).toBe('applied');
      expect(receipt.compacted?.tombstones).toBe(1);
      expect(receipt.compacted?.additions).toBe(1);
      const remaining = (await storage.list('execution:')).filter((k) =>
        /:(gone|addition|trail|path|cleared|intent):/.test(k),
      );
      expect(remaining).toEqual([]);
      await harness.close();
    });
  }

  it('serializes guarded deleteIf against concurrent guard swaps on file storage without leaking locks', async () => {
    const storage = createFileStorage({
      root,
    });
    const guardKey = 'guard-key';
    await storage.set(guardKey, {
      id: 'p1',
    });
    const targets = Array.from(
      {
        length: 12,
      },
      (_, i) => `target-${i}`,
    );
    for (const key of targets) {
      await storage.set(key, {
        value: key,
      });
    }
    const deleted = await Promise.all([
      ...targets.map((key) =>
        storage.deleteIf?.({
          key,
          prev: {
            value: key,
          },
          guard: {
            key: guardKey,
            check: (raw) =>
              typeof raw === 'object' && raw !== null && Reflect.get(raw, 'id') === 'p1',
          },
        }),
      ),
      storage.swap?.(
        guardKey,
        {
          id: 'p1',
        },
        {
          id: 'p2',
        },
      ),
    ]);
    // The guard swap succeeded, and every target key's final state matches its deleteIf return value.
    expect(deleted.at(-1)).toBe(true);
    for (let i = 0; i < targets.length; i += 1) {
      const stillPresent = (await storage.get(targets[i])) !== null;
      expect(stillPresent).toBe(!deleted[i]);
    }
    // No leftover `.lock` directories remain on disk.
    expect(readdirSync(root).some((name) => name.endsWith('.lock'))).toBe(false);
  });
});
