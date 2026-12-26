/**
 * A turn that an earlier release left, whose code starts its steps in the same order again, goes on
 * as it does on that release: `numbered-steps-5.22.0-next.40.json.gz` has what core 5.22.0-next.40
 * left of each turn, and what it made of that on another host. Do not write either with the code
 * under test.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { allTurns, goesOn, nameOf } from './_numbered-steps';
import { quickLooks, storageOf } from './_worker';

quickLooks();

const LeftSchema = z.record(
  z.string(),
  z.object({
    records: z.array(
      z.tuple([
        z.string(),
        z.unknown(),
      ]),
    ),
    outcome: z.object({
      ran: z.array(z.number()),
      asked: z.array(z.string()),
      end: z.string(),
    }),
  }),
);

let left: z.infer<typeof LeftSchema> = {};
beforeAll(async () => {
  const file = Bun.file(`${import.meta.dir}/../fixtures/numbered-steps-5.22.0-next.40.json.gz`);
  const text = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  left = LeftSchema.parse(JSON.parse(text));
});

describe('steps that an earlier release numbered, started in the same order', () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it.each(
    allTurns().map((turn) => ({
      name: nameOf(turn),
      turn,
    })),
  )('go on as on that release: $name', async ({ name, turn }) => {
    const was = left[name];
    assert(was);
    const storage = storageOf('swap');
    for (const [key, value] of was.records) {
      await storage.set(key, value);
    }
    const release = {
      AgentHarness,
      invokeTool,
      runCode,
      tool,
    };
    expect(
      await goesOn(release, {
        turn,
        storage,
      }),
    ).toEqual(was.outcome);
  });
});
