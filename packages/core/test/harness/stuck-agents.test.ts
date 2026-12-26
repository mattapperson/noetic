/**
 * Agents that an earlier release left after a round that paid, and which code starts in another order
 * now. The turn stops for each, and a person says of each that it may go on.
 */

import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { hostOf, startPayingModel } from './_stuck-agents';
import { leaseElsewhere, quickLooks, storageOf, THREAD } from './_worker';

quickLooks();

let warn: ReturnType<typeof spyOn>;
let model: FakeOpenRouter;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  model = startPayingModel();
});
afterEach(() => {
  warn.mockRestore();
  model.stop();
});

it('go on once a person has said so of each', async () => {
  // Written by core 5.22.0-next.40. Do not write it with the code under test.
  const file = Bun.file(`${import.meta.dir}/../fixtures/stuck-agents-5.22.0-next.40.json.gz`);
  const records = z
    .array(
      z.tuple([
        z.string(),
        z.unknown(),
      ]),
    )
    .parse(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))));
  const storage = storageOf('swap');
  for (const [key, value] of records) {
    await storage.set(key, value);
  }
  await leaseElsewhere(storage, 0);
  const release = {
    AgentHarness,
    callModel,
    createInMemoryConnection,
    inMemoryRefusal,
    inParallel,
    invokeTool,
    runCode,
    spawn,
    step,
    tool,
  };
  const second = hostOf(release, {
    model,
    storage,
    order: [
      1,
      0,
    ],
    pays: async () => 'paid',
  });
  await second.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  let continued = 0;
  const endOf = (): Promise<string> =>
    second.getAgentResponse(THREAD).then(
      ({ text }) => text,
      (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
    );
  let end = endOf();
  let isOver = false;
  const last = Date.now() + 3e3;
  while (!isOver && continued < 6 && Date.now() < last) {
    const found = await Promise.race([
      end,
      Bun.sleep(5).then(() => undefined),
    ]);
    if (found === 'turn_stuck') {
      continued += 1;
      await second.execute(
        {
          type: 'noetic:decision',
          action: 'continue',
        },
        THREAD,
      );
      end = endOf();
      continue;
    }
    isOver = found !== undefined && found !== '';
    if (found === '') {
      end = endOf();
    }
    for (const { callId, questionId, argsHash } of await second.pending(THREAD)) {
      await second.execute(
        {
          type: 'noetic:decision',
          callId,
          questionId,
          argsHash,
          action: 'allow',
        },
        THREAD,
      );
    }
  }
  await second.close();
  expect({
    end: isOver ? await end : 'open',
    continued,
  }).toEqual({
    end: 'paid,paid',
    continued: 2,
  });
});
