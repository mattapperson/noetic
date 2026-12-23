// Paths added to an open graph over file storage, whose keys are file names of a limited length.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentHarness, workflow } from '@noetic-tools/core';
import { createFileStorage } from '../src/file-storage';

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
});
