/** Two harnesses in one process that are given the same storage adapter, which cannot compare and set. */

import { expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createScopedStorage } from '../../src/unstable';
import { gated, storageOf } from './_worker';

/** The storage that a harness over `adapter` hands to its layers. */
function seenBy(adapter: StorageAdapter): StorageAdapter {
  const { config } = new AgentHarness({
    name: 'shares',
    params: {},
    environment: {
      storage: {
        adapter,
      },
    },
  });
  expect(config.storage).toBeDefined();
  return config.storage ?? adapter;
}

it('keep what the layers of both write to one record', async () => {
  const adapter = gated(storageOf('plain'), () => Bun.sleep(1));
  const layers = [
    adapter,
    adapter,
    // A harness that is given what another one goes by.
    seenBy(adapter),
  ].map((given) =>
    createScopedStorage(seenBy(given), 'notes', {
      key: 't',
      namespace: 'shared',
    }),
  );
  await Promise.all(layers.map((layer, at) => layer.set(`from-${at}`, at)));
  expect((await layers[0]?.list())?.sort()).toEqual([
    'from-0',
    'from-1',
    'from-2',
  ]);
});
