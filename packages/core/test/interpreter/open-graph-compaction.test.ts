// Open graph compaction semantics, retention boundaries, declarative retention,
// hot-path O(live paths) behavior, and zombie-writer fencing.
// See specs/03-control-flow § Adding Paths ("Compacting").

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { PathsItem } from '@noetic-tools/types';
import { WorkflowDocumentSchema } from '@noetic-tools/types';
import { z } from 'zod';
import { tool } from '../../src/builders/tool-builder';
import { createStepLedgerStore } from '../../src/runtime/durable/step-ledger';
import { HeldCalls } from '../../src/runtime/held-calls';
import { lacking } from './_open-graph-board';
import {
  adding,
  begin,
  CLOSE,
  check,
  complete,
  dropping,
  host,
  openDocument,
  outside,
  parks,
  reaches,
  refusal,
  started,
  swapStorage,
  THREAD,
} from './_open-graph-fixtures';
import { eventually } from './_path-fixtures';

//#region Helpers

const compacting = (compact: { beforeRevision?: number; beforeMs?: number } = {}): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  compact,
});

async function keysMatching(storage: StorageAdapter, pattern: RegExp): Promise<string[]> {
  return (await storage.list('execution:')).filter((key) => pattern.test(key));
}

async function graphRecordOf(storage: StorageAdapter): Promise<Record<string, unknown>> {
  const [key] = await keysMatching(storage, /:graph:/);
  assert(key);
  const record = await storage.get<Record<string, unknown>>(key);
  assert(record);
  return record;
}

//#endregion

describe('open graph compaction', () => {
  it('prunes older records up to beforeRevision while preserving newer ones and applying post-compaction semantics', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    // Batch 1: add (rev 1), run, drop (rev 2)
    expect(
      await harness.execute(
        adding(
          'k1',
          begin('a1'),
          begin('b1', [
            'a1',
          ]),
        ),
        THREAD,
      ),
    ).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'a1:done b1:done');
    await parks(harness);
    expect(await harness.execute(dropping('a1', 'b1'), THREAD)).toEqual({
      status: 'applied',
    });

    // Batch 2: add (rev 3, wakes & drains batch 1 leftovers), run, drop (rev 4)
    expect(
      await harness.execute(
        adding(
          'k2',
          begin('a2'),
          begin('b2', [
            'a2',
          ]),
        ),
        THREAD,
      ),
    ).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'a2:done b2:done');
    await parks(harness);
    expect(await harness.execute(dropping('a2', 'b2'), THREAD)).toEqual({
      status: 'applied',
    });

    // Wake to drain batch 2 leftovers and advance `heard` to rev 4.
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Compact only batch 1 (revisions <= 2).
    const firstCompact = await harness.execute(
      compacting({
        beforeRevision: 2,
      }),
      THREAD,
    );
    expect(firstCompact.status).toBe('applied');
    assert(firstCompact.compacted);
    expect(firstCompact.compacted.additions).toBe(1);
    expect(firstCompact.compacted.tombstones).toBe(2);
    expect(firstCompact.compacted.clearedMarks).toBeGreaterThanOrEqual(2);
    expect(firstCompact.compacted.throughRevision).toBe(2);

    // Repeating the same beforeRevision is a no-op duplicate.
    const repeatCompact = await harness.execute(
      compacting({
        beforeRevision: 2,
      }),
      THREAD,
    );
    expect(repeatCompact).toEqual({
      status: 'duplicate',
      compacted: {
        additions: 0,
        tombstones: 0,
        clearedMarks: 0,
        throughRevision: 2,
      },
    });

    // Batch 2 (rev 3..4) is preserved: duplicate key, id_used, and dependsOn still work.
    expect(
      await refusal(
        harness,
        adding(
          'k2',
          begin('a2'),
          begin('b2', [
            'a2',
          ]),
        ),
      ),
    ).toBe('duplicate');
    expect(await refusal(harness, adding('k-new-1', begin('a2')))).toMatch(/^id_used/);
    expect(
      await refusal(
        harness,
        adding(
          'k-dep-2',
          begin('c2', [
            'a2',
          ]),
        ),
      ),
    ).toBe('applied');
    await reaches(harness, 'c2:done');
    await parks(harness);

    // Batch 1 (rev 1..2) was compacted:
    // - dependsOn a compacted path is refused as unknown dependency
    expect(
      await refusal(
        harness,
        adding(
          'k-dep-1',
          begin('c1', [
            'a1',
          ]),
        ),
      ),
    ).toMatch(/^invalid: .*does not have/);

    // - reusing a compacted key and compacted path ID is now allowed!
    expect(await harness.execute(adding('k1', begin('a1')), THREAD)).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'c2:done a1:done');
    await parks(harness);

    await harness.close();
  });

  it('respects beforeMs boundaries using the harness clock', async () => {
    let now = 10_000;
    const world = outside();
    const storage = swapStorage();
    const harness = await started(
      host(storage, world, {
        now: () => now,
      }),
    );

    // Batch 1 at t = 10,000
    await harness.execute(adding('old-key', begin('old-a')), THREAD);
    await reaches(harness, 'old-a:done');
    await parks(harness);
    await harness.execute(dropping('old-a'), THREAD);

    // Batch 2 at t = 50,000
    now = 50_000;
    await harness.execute(adding('new-key', begin('new-a')), THREAD);
    await reaches(harness, 'new-a:done');
    await parks(harness);
    await harness.execute(dropping('new-a'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Before either batch: nothing compacted, status is duplicate.
    const tooEarly = await harness.execute(
      compacting({
        beforeMs: 5_000,
      }),
      THREAD,
    );
    expect(tooEarly.status).toBe('duplicate');
    expect(tooEarly.compacted?.tombstones).toBe(0);
    expect(tooEarly.compacted?.additions).toBe(0);

    // Between batch 1 and batch 2: prunes only batch 1.
    const mid = await harness.execute(
      compacting({
        beforeMs: 25_000,
      }),
      THREAD,
    );
    expect(mid.status).toBe('applied');
    expect(mid.compacted?.additions).toBe(1);
    expect(mid.compacted?.tombstones).toBe(1);

    // Batch 2 is still protected; batch 1 is free.
    expect(await refusal(harness, adding('new-key', begin('new-a')))).toBe('duplicate');
    expect(await refusal(harness, adding('other', begin('new-a')))).toMatch(/^id_used/);
    expect(await refusal(harness, adding('old-key', begin('old-a')))).toBe('applied');
    await reaches(harness, 'old-a:done');
    await parks(harness);

    // Advancing beforeMs past batch 2 prunes batch 2 as well.
    const later = await harness.execute(
      compacting({
        beforeMs: 60_000,
      }),
      THREAD,
    );
    expect(later.status).toBe('applied');
    expect(later.compacted?.tombstones).toBe(1);
    expect(await refusal(harness, adding('new-key', begin('new-a')))).toBe('applied');
    await reaches(harness, 'old-a:done new-a:done');
    await harness.close();
  });

  it('never compacts past heard or paths still awaiting leftover cleanup', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    await harness.execute(adding('k1', begin('a')), THREAD);
    await reaches(harness, 'a:done');
    await parks(harness);

    // Drop while parked: `a` is now in `leftovers` and `heard` is still at the add revision (1).
    await harness.execute(dropping('a'), THREAD);
    const graphBefore = await graphRecordOf(storage);
    expect(graphBefore.leftovers).toHaveLength(1);

    // Requesting compaction up to a huge revision must NOT delete `a`'s tombstone while in leftovers.
    const early = await harness.execute(
      compacting({
        beforeRevision: 999,
      }),
      THREAD,
    );
    expect(early.compacted?.tombstones).toBe(0);
    // `a` is still protected by its tombstone.
    expect(await refusal(harness, adding('k2', begin('a')))).toMatch(/^id_used/);

    // Once wake drains leftovers, compaction prunes `a` cleanly.
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    const afterWake = await harness.execute(compacting(), THREAD);
    expect(afterWake.status).toBe('applied');
    expect(afterWake.compacted?.tombstones).toBe(1);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared):/)).toEqual([]);

    // Repeating default `compact: {}` is strictly idempotent (`duplicate`, zero revision churn).
    const revAfterFirst = (await graphRecordOf(storage)).revision;
    const repeatDefault = await harness.execute(compacting(), THREAD);
    expect(repeatDefault.status).toBe('duplicate');
    expect(repeatDefault.compacted?.tombstones).toBe(0);
    expect(repeatDefault.compacted?.additions).toBe(0);
    expect((await graphRecordOf(storage)).revision).toBe(revAfterFirst);

    await harness.close();
  });

  it('never compacts tombstones of statically declared document paths so they are never re-run on resume', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(
      host(storage, world, {
        document: openDocument([
          begin('static-a'),
        ]),
      }),
    );
    await reaches(harness, 'static-a:done');
    expect(world.log).toEqual([
      'static-a',
    ]);

    // Drop the statically declared path + an added path, drain leftovers, then compact everything.
    await harness.execute(adding('k1', begin('dyn-b')), THREAD);
    await reaches(harness, 'static-a:done dyn-b:done');
    await parks(harness);
    await harness.execute(dropping('static-a', 'dyn-b'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    const receipt = await harness.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');
    // Only the dynamic path tombstone is compacted; the declared path tombstone is preserved.
    expect(receipt.compacted?.tombstones).toBe(1);
    expect(receipt.compacted?.additions).toBe(1);

    // Waking and closing on a fresh harness must NOT re-run `static-a`.
    await harness.close();
    const resumed = host(storage, world, {
      document: openDocument([
        begin('static-a'),
      ]),
    });
    await resumed.wake(THREAD);
    await resumed.waitForIdle();
    await parks(resumed);
    expect(world.log).toEqual([
      'static-a',
      'dyn-b',
    ]);
    await resumed.execute(CLOSE, THREAD);
    await eventually(async () => (await resumed.getStoredThread('t'))?.turn === undefined);
    expect(world.log).toEqual([
      'static-a',
      'dyn-b',
    ]);
    await resumed.close();
  });

  it('sweeps cleared intent marks left by durable tools when compacting', async () => {
    const world = outside();
    const storage = swapStorage();
    const durableTool = tool({
      name: 'durable_op',
      description: 'Durable tool that writes an intent record.',
      durable: true,
      input: z.object({
        id: z.string(),
      }),
      output: z.string(),
      execute: async ({ id }) => {
        world.log.push(`durable:${id}`);
        return `ok:${id}`;
      },
    });
    const harness = await started(
      host(storage, world, {
        tools: [
          durableTool,
        ],
      }),
    );
    await harness.execute(
      adding('k-dur', {
        kind: 'invokeTool',
        id: 'd1',
        toolName: 'durable_op',
        args: {
          id: 'd1',
        },
      }),
      THREAD,
    );
    await reaches(harness, 'd1:done');
    await parks(harness);
    await harness.execute(dropping('d1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    const receipt = await harness.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared|intent):/)).toEqual([]);

    // Reusing `d1` in gen 2 must actually re-run `durable_op` (not replay gen 1's done mark).
    await harness.execute(
      adding('k-dur-gen2', {
        kind: 'invokeTool',
        id: 'd1',
        toolName: 'durable_op',
        args: {
          id: 'd1',
        },
      }),
      THREAD,
    );
    await reaches(harness, 'd1:done');
    expect(world.log).toEqual([
      'durable:d1',
      'durable:d1',
    ]);
    await harness.close();
  });

  it('purges in-memory StepLedger/LeftActions and sweeps sent intents so live-turn durable sequence reuse runs fresh with different or same args', async () => {
    const world = outside();
    let releaseKeepalive: () => void = () => {};
    const resetKeepaliveGate = (): void => {
      world.gates.set(
        'keepalive',
        new Promise<void>((resolve) => {
          releaseKeepalive = resolve;
        }),
      );
    };
    const storage = swapStorage();
    const durableTool = tool({
      name: 'durable_op',
      description: 'Durable tool inside a sequence.',
      durable: true,
      input: z.object({
        id: z.string(),
      }),
      output: z.string(),
      execute: async ({ id }) => {
        world.log.push(`durable:${id}`);
        return `ok:${id}`;
      },
    });
    const tools = [
      durableTool,
      tool({
        name: 'check',
        description: 'Fails into held until finished, then waits on gate.',
        input: z.object({
          task: z.string(),
        }),
        output: z.string(),
        execute: async ({ task }) => {
          await world.gates.get(task);
          if (!world.finished.has(task)) {
            throw new Error(`${task} not ready`);
          }
          return `${task} done`;
        },
      }),
    ];
    const doc = openDocument([
      check('keepalive'),
    ]);
    const seqNode = (id: string, argId: string) => ({
      kind: 'sequence' as const,
      id,
      steps: [
        {
          kind: 'invokeTool' as const,
          id: 'run',
          toolName: 'durable_op',
          args: {
            id: argId,
          },
        },
      ],
    });

    // Phase 1: run gen-1 `d1` (sequence + durable tool) while `keepalive` holds, then park so a
    // fresh harness reloads gen-1's action into `StepLedger.actions` (`isEarlier: true`) and `done`.
    const h1 = host(storage, world, {
      tools,
      document: doc,
    });
    await h1.execute('go', THREAD);
    await reaches(h1, 'keepalive:held');
    await h1.execute(adding('k-g1', seqNode('d1', 'gen1')), THREAD);
    await reaches(h1, 'keepalive:held d1:done');
    await parks(h1);
    await h1.close();

    // Seed a non-path-prefixed `sent` intent record beneath `d1` to verify compaction sweeps `raw.sent.place`.
    const graph1 = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const d1CallId = `${String(graph1.graph)}[d1]`;
    await storage.set(`execution:${executionId}:intent:conn@senthash`, {
      argsHash: 'h',
      nonce: 'n',
      sent: {
        name: 'conn.op',
        place: `${d1CallId}/run#0`,
        args: {},
        key: 'k',
        isDone: true,
      },
    });

    // Phase 2: wake a fresh harness by allowing `keepalive` into a gated `running` state so the turn stays live.
    world.finished.add('keepalive');
    resetKeepaliveGate();
    const h2 = host(storage, world, {
      tools,
      document: doc,
    });
    await h2.execute(
      {
        type: 'noetic:decision',
        callId: 'keepalive',
        action: 'allow',
      },
      THREAD,
    );
    await reaches(h2, 'keepalive:running d1:done');

    // Drop gen-1 `d1`, wait for live turn to drain leftovers, and compact (sweeping `sent` intent too).
    await h2.execute(dropping('d1'), THREAD);
    await eventually(async () => {
      const g = await graphRecordOf(storage);
      return !g.leftovers && Number(g.heard ?? 0) >= Number(g.revision);
    });
    const c1 = await h2.execute(compacting(), THREAD);
    expect(c1.status).toBe('applied');
    expect(await keysMatching(storage, /:intent:/)).toEqual([]);

    // Gen 2 in the SAME live turn with DIFFERENT args: must NOT hit `turn_stuck` (`refuseOther`).
    await h2.execute(adding('k-g2', seqNode('d1', 'gen2-diff')), THREAD);
    await reaches(h2, 'keepalive:running d1:done');
    expect(world.log).toEqual([
      'durable:gen1',
      'durable:gen2-diff',
    ]);

    // Drop + compact + reuse in the SAME live turn with SAME args: must re-run (not replay gen 2).
    await h2.execute(dropping('d1'), THREAD);
    await eventually(async () => {
      const g = await graphRecordOf(storage);
      return !g.leftovers && Number(g.heard ?? 0) >= Number(g.revision);
    });
    const c2 = await h2.execute(compacting(), THREAD);
    expect(c2.status).toBe('applied');
    await h2.execute(adding('k-g3', seqNode('d1', 'gen2-diff')), THREAD);
    await reaches(h2, 'keepalive:running d1:done');
    expect(world.log).toEqual([
      'durable:gen1',
      'durable:gen2-diff',
      'durable:gen2-diff',
    ]);

    releaseKeepalive();
    await reaches(h2, 'keepalive:done d1:done');
    await h2.execute(CLOSE, THREAD);
    await eventually(async () => (await h2.getStoredThread('t'))?.turn === undefined);
    await h2.close();
  });

  it('deletes cleared path: marks immediately on drop+wake before compact on swap+deleteIf storage without swapGuarded', async () => {
    const world = outside();
    const storage = lacking('swapGuarded');
    const harness = await started(host(storage, world));

    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'a1:done');
    await parks(harness);
    await harness.execute(dropping('a1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Even BEFORE calling compact, `deleteClearedPaths` via `deleteGuard` must remove the cleared `:path:` mark.
    expect(await keysMatching(storage, /:path:/)).toEqual([]);
    await harness.close();
  });

  it('hides and reclaims a crashed swap-only worker ghost PathRecord without exposing it or waking in a loop', async () => {
    const world = outside();
    const storage = lacking('swapGuarded');
    const harness = await started(host(storage, world));

    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'a1:done');
    await parks(harness);
    await harness.execute(dropping('a1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    const receipt = await harness.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');

    // Simulate a stalled swap-only `add` worker resurrecting gen-1 `PathRecord` after compaction and crashing.
    const graph = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const callId = `${String(graph.graph)}[a1]`;
    await storage.set(`execution:${executionId}:path:${callId}`, {
      callId,
      id: 'a1',
      graph: String(graph.graph),
      graphNonce: String(graph.nonce),
      parallel: 'tasks',
      dependsOn: [],
      index: 0,
      nonce: 'ghost-nonce',
      attempt: 1,
      state: 'pending',
      addedRevision: 1,
      given: [
        'stale-gen1-decision-hash',
      ],
      threadId: 't',
    });

    // Ghost must be hidden from thread paths, pending(), and refused if decided on.
    expect((await harness.getStoredThread('t'))?.paths ?? []).toEqual([]);
    expect(await harness.pending(THREAD)).toEqual([]);
    await expect(harness.execute(complete('a1', 'nope'), THREAD)).rejects.toMatchObject({
      noeticError: {
        kind: 'hold_refused',
      },
    });

    // Waking must reclaim the ghost key cleanly without resurrecting a `:cleared:` mark, and park with no wake timer loop.
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect((await harness.getStoredThread('t'))?.turn?.parked?.until).toBeUndefined();
    expect(await keysMatching(storage, /:(path|cleared):/)).toEqual([]);
    await harness.close();
  });

  it('sweeps cleared approval-held and hashed holdIdAt held/intent marks on compaction', async () => {
    const world = outside();
    const storage = swapStorage();
    const gatedTool = tool({
      name: 'gated_op',
      description: 'Needs approval and is durable.',
      needsApproval: true,
      durable: true,
      input: z.object({
        id: z.string(),
      }),
      output: z.string(),
      execute: async ({ id }) => {
        world.log.push(`gated:${id}`);
        return `done:${id}`;
      },
    });
    const harness = await started(
      host(storage, world, {
        tools: [
          gatedTool,
        ],
      }),
    );

    await harness.execute(
      adding('k-gated', {
        kind: 'invokeTool',
        id: 'g1',
        toolName: 'gated_op',
        args: {
          id: 'g1',
        },
      }),
      THREAD,
    );
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    const [heldCall] = await harness.pending(THREAD);
    assert(heldCall);
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: heldCall.callId,
        questionId: heldCall.questionId,
        action: 'allow',
      },
      THREAD,
    );
    await reaches(harness, 'g1:done');
    await parks(harness);

    // Also seed a cleared hashed `holdIdAt` held mark with `ownerPlace` beneath `g1` (as produced by `closeOne`/`disarm`).
    const graph = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const g1CallId = `${String(graph.graph)}[g1]`;
    await storage.set(`execution:${executionId}:held:tc_1@hashed`, {
      cleared: true,
      writeId: 'w1',
      ownerPlace: `${g1CallId}/round#0`,
      earlier: [
        {
          argsHash: 'a',
          answer: 'b',
        },
      ],
    });
    await storage.set(`execution:${executionId}:intent:tc_1@hashed`, {
      cleared: true,
      writeId: 'w2',
      ownerPlace: `${g1CallId}/round#0`,
    });

    await harness.execute(dropping('g1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    const compacted = await harness.execute(compacting(), THREAD);
    expect(compacted.status).toBe('applied');
    expect(
      await keysMatching(storage, /:(gone|addition|trail|path|cleared|held|intent|pending):/),
    ).toEqual([]);
    await harness.close();
  });

  it('excludes already-satisfied gone dependencies when gen-2 reuses a compacted path ID alongside a live path', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    // Gen 1: `a` completes and is dropped (rev 1..2).
    await harness.execute(adding('k-a1', begin('a')), THREAD);
    await reaches(harness, 'a:done');
    await parks(harness);
    await harness.execute(dropping('a'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Add `c` (held) and `b` depending on `a` (satisfied via `gone`) and `c` (rev 3).
    await harness.execute(
      adding(
        'k-bc',
        check('c'),
        begin('b', [
          'a',
          'c',
        ]),
      ),
      THREAD,
    );
    await reaches(harness, 'c:held b:blocked');
    await parks(harness);

    // Compact gen-1 `a` (rev 1..2) while `c` and `b` (rev 3) remain live.
    const compacted = await harness.execute(compacting(), THREAD);
    expect(compacted.status).toBe('applied');
    expect(compacted.compacted?.tombstones).toBe(1);

    // Gen 2: reuse ID `a` as a failing held path, then deny it -> gen-2 `a` becomes `failed`.
    await harness.execute(adding('k-a2', check('a')), THREAD);
    await reaches(harness, 'c:held b:blocked a:held');
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'a',
        action: 'deny',
      },
      THREAD,
    );
    await reaches(harness, 'c:held b:blocked a:failed');
    await parks(harness);

    // `b` depended on gen-1 `a` (`gone`), NOT gen-2 `a`:
    // 1. `b` must remain `blocked` by `c` (not `skipped`), so dropping `b` is refused with `in_use`.
    const paths = (await harness.getStoredThread('t'))?.paths ?? [];
    expect(paths.find((p) => p.id === 'b')).toMatchObject({
      status: 'blocked',
      blockedBy: 'c',
    });
    expect(await refusal(harness, dropping('b'))).toMatch(/^in_use:/);

    // 2. Dropping gen-2 `a` must succeed (not refused as `in_use` by `b`).
    expect(await harness.execute(dropping('a'), THREAD)).toEqual({
      status: 'applied',
    });

    // 3. Settling `c` lets `b` run to completion cleanly.
    await harness.execute(complete('c', 'ok'), THREAD);
    await reaches(harness, 'c:done b:done');
    await harness.close();
  });

  it('cleans up nested inParallel(onFailure: hold) path/cleared marks on drop and compaction so gen-2 reuse runs fresh', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    const nestedNode = (id: string) => ({
      kind: 'inParallel' as const,
      id,
      mode: 'settle' as const,
      onFailure: 'hold' as const,
      merge: 'results' as const,
      paths: [
        check('sub-a'),
        begin('sub-b'),
      ],
    });

    // Gen 1: add dynamic path `outer` containing a nested `inParallel(onFailure: 'hold')`.
    // Settle `sub-a` via decision so its nested record carries `given` hashes, then drop & drain `outer`.
    await harness.execute(adding('k-nest-1', nestedNode('outer')), THREAD);
    await eventually(async () => (await harness.pending(THREAD)).some((c) => c.name === 'sub-a'));
    await harness.execute(complete('sub-a', 'gen1-sub'), THREAD);
    await reaches(harness, 'outer:done');
    await parks(harness);

    await harness.execute(dropping('outer'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Even before compaction, nested cleared `:path:` marks must be gone from `:path:`.
    expect(await keysMatching(storage, /:path:/)).toEqual([]);

    // Compaction sweeps nested `:cleared:` marks too so zero residual keys remain.
    const compacted = await harness.execute(compacting(), THREAD);
    expect(compacted.status).toBe('applied');
    expect(
      await keysMatching(storage, /:(gone|addition|trail|path|cleared|held|intent|pending):/),
    ).toEqual([]);

    // Gen 2: reuse `outer` and send the SAME decision (`gen1-sub`) to `sub-a` without questionId:
    // must NOT be refused with `MAYBE_A_COPY` from gen 1's compacted nested marks.
    await harness.execute(adding('k-nest-2', nestedNode('outer')), THREAD);
    await eventually(async () => (await harness.pending(THREAD)).some((c) => c.name === 'sub-a'));
    await harness.execute(complete('sub-a', 'gen1-sub'), THREAD);
    await reaches(harness, 'outer:done');
    await harness.close();
  });

  it('does not destroy a live Gen-2 path or its nested/held/intent records when a resurrected Gen-1 tombstone is swept on swap-only storage', async () => {
    const world = outside();
    const storage = lacking('swapGuarded');
    const harness = await started(host(storage, world));

    // Gen 1: add `a`, drop `a`, drain, compact (`compactedRevision >= 2`).
    await harness.execute(adding('k-g1', begin('a')), THREAD);
    await reaches(harness, 'a:done');
    await parks(harness);
    await harness.execute(dropping('a'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    const c1 = await harness.execute(compacting(), THREAD);
    expect(c1.status).toBe('applied');

    // Gen 2: reuse ID `a` with a nested `inParallel(onFailure: 'hold')` that stays live/held.
    const nestedGen2 = {
      kind: 'inParallel' as const,
      id: 'a',
      mode: 'settle' as const,
      onFailure: 'hold' as const,
      merge: 'results' as const,
      paths: [
        check('nested-held'),
      ],
    };
    await harness.execute(adding('k-g2', nestedGen2), THREAD);
    await eventually(async () =>
      (await harness.pending(THREAD)).some((c) => c.name === 'nested-held'),
    );
    await parks(harness);

    // Simulate a stalled swap-only `drop` worker resurrecting Gen-1's compacted tombstone (`revision: 2`)
    // AND another path `b` being added & dropped so a subsequent `compact: {}` runs.
    const graph = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const aCallId = `${String(graph.graph)}[a]`;
    await storage.set(`execution:${executionId}:gone:${String(graph.nonce)}:${aCallId}`, {
      isDone: true,
      revision: 2,
      at: 0,
      graphNonce: String(graph.nonce),
    });

    await harness.execute(adding('k-b', begin('b')), THREAD);
    await reaches(harness, 'a:running b:done nested-held:held');
    await parks(harness);
    await harness.execute(dropping('b'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Compaction sweeps the stray Gen-1 tombstone for `a` WITHOUT touching live Gen-2 `a` or its nested `nested-held`!
    const c2 = await harness.execute(compacting(), THREAD);
    expect(c2.status).toBe('applied');
    expect(
      await storage.get(`execution:${executionId}:gone:${String(graph.nonce)}:${aCallId}`),
    ).toBeNull();
    expect(await storage.get(`execution:${executionId}:path:${aCallId}`)).not.toBeNull();
    expect((await harness.pending(THREAD)).some((c) => c.name === 'nested-held')).toBe(true);

    // Settling `nested-held` completes Gen-2 `a` cleanly.
    await harness.execute(complete('nested-held', 'ok-gen2'), THREAD);
    await reaches(harness, 'a:done');
    await harness.close();
  });

  for (const kind of [
    'swapGuarded',
    'swap',
  ] as const) {
    it(`deletes an uncompacted resurrected Gen-1 PathRecord ghost alongside its active Gen-1 tombstone (${kind})`, async () => {
      const world = outside();
      const storage = kind === 'swapGuarded' ? swapStorage() : lacking('swapGuarded');
      const harness = await started(host(storage, world));

      // Gen 1: add `a` (rev 1), finish, drop `a` (rev 2), wake to drain leftovers.
      await harness.execute(adding('k-g1', begin('a')), THREAD);
      await reaches(harness, 'a:done');
      await parks(harness);
      await harness.execute(dropping('a'), THREAD);
      await harness.wake(THREAD);
      await harness.waitForIdle();
      await parks(harness);
      expect(world.log).toEqual([
        'a',
      ]);

      // Simulate a stalled rev-1 `add` worker resurrecting `path:a` (`state: 'pending'`, `addedRevision: 1`)
      // BEFORE compaction runs (`compactedRevision === 0`) while `gone:a` (`revision: 2`) is active.
      const graph = await graphRecordOf(storage);
      const [graphKey] = await keysMatching(storage, /:graph:/);
      const executionId = graphKey.split(':')[1];
      assert(executionId);
      const aCallId = `${String(graph.graph)}[a]`;
      await storage.set(`execution:${executionId}:path:${aCallId}`, {
        callId: aCallId,
        id: 'a',
        graph: String(graph.graph),
        graphNonce: String(graph.nonce),
        parallel: 'tasks',
        dependsOn: [],
        index: 0,
        nonce: 'stalled-gen1',
        attempt: 1,
        state: 'pending',
        addedRevision: 1,
        node: begin('a'),
        threadId: 't',
      });

      // Compaction must recognize `path:a` as a dropped ghost (superseded by active `gone:a` at rev 2),
      // delete BOTH `path:a` and `gone:a`, advance `compactedRevision`, and NEVER re-run `a` on wake!
      const receipt = await harness.execute(compacting(), THREAD);
      expect(receipt.status).toBe('applied');
      expect(receipt.compacted?.tombstones).toBe(1);
      expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared):/)).toEqual([]);

      await harness.wake(THREAD);
      await harness.waitForIdle();
      await parks(harness);
      expect(world.log).toEqual([
        'a',
      ]);
      await harness.close();
    });
  }

  it('handles pre-upgrade dynamic paths without addedRevision: deletes dropped ghosts and protects live receipts', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    // Seed one live pre-upgrade dynamic path `legacy-live` (no `addedRevision`) + its rev-0 receipt,
    // and one dropped pre-upgrade dynamic path `legacy-drop` with a resurrected ghost `PathRecord` (no `addedRevision`).
    await harness.execute(adding('k-live', check('legacy-live')), THREAD);
    await reaches(harness, 'legacy-live:held');
    await parks(harness);
    await harness.execute(adding('k-drop', begin('legacy-drop')), THREAD);
    await reaches(harness, 'legacy-live:held legacy-drop:done');
    await parks(harness);
    await harness.execute(dropping('legacy-drop'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect(world.log).toEqual([
      'legacy-live',
      'legacy-drop',
    ]);

    const graph = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const liveCallId = `${String(graph.graph)}[legacy-live]`;
    const dropCallId = `${String(graph.graph)}[legacy-drop]`;

    // Strip `addedRevision` from `legacy-live` and `revision` from `k-live`'s addition receipt to simulate pre-upgrade state.
    const livePathRaw = await storage.get<Record<string, unknown>>(
      `execution:${executionId}:path:${liveCallId}`,
    );
    assert(livePathRaw);
    const { addedRevision: _stripLive, ...legacyLivePath } = livePathRaw;
    await storage.set(`execution:${executionId}:path:${liveCallId}`, legacyLivePath);

    const additionKeys = await keysMatching(storage, /:addition:/);
    for (const key of additionKeys) {
      const raw = await storage.get<Record<string, unknown>>(key);
      if (raw && raw.revision === 1) {
        const { revision: _stripRev, ...legacyReceipt } = raw;
        await storage.set(key, legacyReceipt);
      }
    }

    // Plant a resurrected pre-upgrade ghost (no `addedRevision`) for `legacy-drop` alongside its active tombstone.
    await storage.set(`execution:${executionId}:path:${dropCallId}`, {
      callId: dropCallId,
      id: 'legacy-drop',
      graph: String(graph.graph),
      graphNonce: String(graph.nonce),
      parallel: 'tasks',
      dependsOn: [],
      index: 1,
      nonce: 'legacy-ghost',
      attempt: 1,
      state: 'pending',
      node: begin('legacy-drop'),
      threadId: 't',
    });

    // Compaction must:
    // 1. Delete `legacy-drop`'s ghost `PathRecord` AND its tombstone (never resurrecting `legacy-drop`),
    // 2. Preserve `legacy-live`'s rev-0 addition receipt while `legacy-live` is still live.
    const receipt = await harness.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');
    expect(receipt.compacted?.tombstones).toBe(1);
    expect(await storage.get(`execution:${executionId}:path:${dropCallId}`)).toBeNull();
    expect(await refusal(harness, adding('k-live', check('legacy-live')))).toBe('duplicate');

    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect(world.log).toEqual([
      'legacy-live',
      'legacy-drop',
    ]);
    await harness.close();
  });

  it('defers rev-0 tombstones without advancing compactedRevision while record.declared is undefined on a pre-upgrade graph', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    await harness.execute(adding('k1', begin('dyn-a')), THREAD);
    await reaches(harness, 'dyn-a:done');
    await parks(harness);
    await harness.execute(dropping('dyn-a'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Rewrite stored graph + tombstone to mimic a parked pre-upgrade graph (`declared === undefined`, rev-0 tombstone).
    const [graphKey] = await keysMatching(storage, /:graph:/);
    assert(graphKey);
    const graphRaw = await storage.get<Record<string, unknown>>(graphKey);
    assert(graphRaw);
    const { declared: _stripDecl, ...preUpgradeGraph } = graphRaw;
    await storage.set(graphKey, preUpgradeGraph);
    const [goneKey] = await keysMatching(storage, /:gone:/);
    assert(goneKey);
    const goneRaw = await storage.get<Record<string, unknown>>(goneKey);
    assert(goneRaw);
    const { revision: _stripRev, ...preUpgradeGone } = goneRaw;
    await storage.set(goneKey, preUpgradeGone);

    // Compacting BEFORE wake populates `declared`: must NOT advance `compactedRevision` past 0.
    await harness.execute(compacting(), THREAD);
    expect((await graphRecordOf(storage)).compactedRevision ?? 0).toBe(0);
    expect(await storage.get(goneKey)).not.toBeNull();

    // After waking (`open()` sets `declared: []`), compacting sweeps the rev-0 tombstone AND all sub-keys cleanly!
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    const afterWake = await harness.execute(compacting(), THREAD);
    expect(afterWake.status).toBe('applied');
    expect(afterWake.compacted?.tombstones).toBe(1);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared|intent):/)).toEqual([]);
    await harness.close();
  });

  it('preserves live dynamic paths across manual compact and retention while still pruning later dropped paths', async () => {
    let now = 10_000;
    const world = outside();
    const storage = swapStorage();
    const harness = await started(
      host(storage, world, {
        now: () => now,
        document: openDocument([], {
          retention: {
            minAgeMs: 60_000,
            maxTombstones: 1,
          },
        }),
      }),
    );

    // Rev 1: add two live dynamic paths — one stays held, one stays done (not dropped).
    await harness.execute(adding('k-live', check('live-held'), begin('live-done')), THREAD);
    await reaches(harness, 'live-held:held live-done:done');
    await parks(harness);

    // Rev 2..7: add and drop 3 transient paths while the rev-1 paths remain live.
    for (let i = 1; i <= 3; i += 1) {
      now += 1_000;
      await harness.execute(adding(`k-tmp-${i}`, begin(`tmp-${i}`)), THREAD);
      await reaches(harness, `live-held:held live-done:done tmp-${i}:done`);
      await parks(harness);
      await harness.execute(dropping(`tmp-${i}`), THREAD);
    }
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Manual `compact: {}` must prune all 3 dropped paths while keeping both rev-1 live paths intact.
    const compact1 = await harness.execute(compacting(), THREAD);
    expect(compact1.status).toBe('applied');
    expect(compact1.compacted?.tombstones).toBeGreaterThanOrEqual(1);
    expect(await keysMatching(storage, /:gone:/)).toEqual([]);
    expect(await keysMatching(storage, /:path:/)).toHaveLength(2);
    expect(await refusal(harness, adding('k-dup-live', begin('live-held')))).toMatch(/^id_used/);
    expect(await refusal(harness, adding('k-dup-done', begin('live-done')))).toMatch(/^id_used/);
    expect(await refusal(harness, adding('k-live', check('live-held'), begin('live-done')))).toBe(
      'duplicate',
    );

    // Advance past minAgeMs and wake on a fresh harness: live paths remain intact and retention
    // does NOT spin in an empty compaction loop (revision must stay unchanged).
    await harness.close();
    now += 120_000;
    const revBeforeWake = (await graphRecordOf(storage)).revision;
    const resumed = host(storage, world, {
      now: () => now,
      document: openDocument([], {
        retention: {
          minAgeMs: 60_000,
          maxTombstones: 1,
        },
      }),
    });
    await resumed.wake(THREAD);
    await resumed.waitForIdle();
    await parks(resumed);
    expect((await graphRecordOf(storage)).revision).toBe(revBeforeWake);
    await reaches(resumed, 'live-held:held live-done:done');

    // Settle, drop, and drain the formerly live rev-1 paths.
    // Once no longer live, `retention` (`minAgeMs` + `maxTombstones: 1`) automatically prunes
    // both the expired `k-live` addition and the two dropped tombstones on wake.
    await resumed.execute(complete('live-held', 'ok'), THREAD);
    await reaches(resumed, 'live-held:done live-done:done');
    await parks(resumed);
    await resumed.execute(dropping('live-held', 'live-done'), THREAD);
    await resumed.wake(THREAD);
    await resumed.waitForIdle();
    await parks(resumed);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared|intent):/)).toEqual([]);
    await resumed.close();
  });

  it('keeps term-1 live dynamic paths visible and included in merge output after host 2 compacts under term 2', async () => {
    const world = outside();
    const storage = swapStorage();

    // Host 1 (term 1): add `live-held`, `live-done`, and transient `tmp`, then drop `tmp`.
    const host1 = await started(host(storage, world));
    await host1.execute(adding('k-live', check('live-held'), begin('live-done')), THREAD);
    await reaches(host1, 'live-held:held live-done:done');
    await parks(host1);
    await host1.execute(adding('k-tmp', begin('tmp')), THREAD);
    await reaches(host1, 'live-held:held live-done:done tmp:done');
    await parks(host1);
    await host1.execute(dropping('tmp'), THREAD);
    await host1.close();

    // Host 2 (term 2): wake to drain `tmp` and compact, bumping `compactedTerm = 2`.
    // Meanwhile `live-done` still has `term = 1` from Host 1.
    await storage.delete('turn-lease:t');
    const host2 = host(storage, world);
    await host2.wake(THREAD);
    await host2.waitForIdle();
    await parks(host2);
    const receipt = await host2.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');
    const graphAfterCompact = await graphRecordOf(storage);
    expect(Number(graphAfterCompact.compactedTerm)).toBeGreaterThanOrEqual(2);
    await host2.close();

    // Host 3 (term 3): wake, settle `live-held`, close the graph, and confirm BOTH live paths
    // survived compaction and are present in the final merged result.
    await storage.delete('turn-lease:t');
    const host3 = host(storage, world);
    await host3.wake(THREAD);
    await host3.waitForIdle();
    await reaches(host3, 'live-held:held live-done:done');
    await host3.execute(complete('live-held', 'settled'), THREAD);
    await reaches(host3, 'live-held:done live-done:done');
    await host3.execute(CLOSE, THREAD);
    const reply = await host3.getAgentResponse(THREAD);
    const merged = z
      .array(
        z.object({
          stepId: z.string(),
          status: z.string(),
        }),
      )
      .parse(JSON.parse(reply.text));
    expect(merged.map((entry) => entry.stepId)).toEqual([
      'live-held',
      'live-done',
    ]);
    await host3.close();
  });

  it('on swap-only storage without swapGuarded, defers deleting revisions past a live path until it drops', async () => {
    const world = outside();
    const storage = lacking('swapGuarded');
    const harness = await started(host(storage, world));

    // Rev 1: live held path. Rev 2..3: transient path added and dropped.
    await harness.execute(adding('k-live', check('live-1')), THREAD);
    await reaches(harness, 'live-1:held');
    await parks(harness);
    await harness.execute(adding('k-tmp', begin('tmp')), THREAD);
    await reaches(harness, 'live-1:held tmp:done');
    await parks(harness);
    await harness.execute(dropping('tmp'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    // Without `swapGuarded`, `tmp` (rev 2..3) cannot safely be deleted while `live-1` clamps
    // `compactedRevision` to 0, so `gone:[tmp]` remains to fence any stalled worker.
    const deferred = await harness.execute(compacting(), THREAD);
    expect(deferred.status).toBe('duplicate');
    expect(deferred.compacted?.tombstones).toBe(0);
    expect(await refusal(harness, adding('k-reuse-tmp', begin('tmp')))).toMatch(/^id_used/);

    // Once `live-1` finishes and is dropped, both `live-1` and `tmp` compact cleanly together.
    await harness.execute(complete('live-1', 'done'), THREAD);
    await reaches(harness, 'live-1:done');
    await parks(harness);
    await harness.execute(dropping('live-1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    const compacted = await harness.execute(compacting(), THREAD);
    expect(compacted.status).toBe('applied');
    expect(compacted.compacted?.tombstones).toBe(2);
    expect(compacted.compacted?.additions).toBe(2);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared|intent):/)).toEqual([]);
    await harness.close();
  });

  it('avoids O(N^2) retention scans on hot-path adds during minAgeMs and avoids CAS churn without deleteIf', async () => {
    let now = 50_000;
    const world = outside();
    const backing = swapStorage();
    let tombstoneOrAdditionScans = 0;
    const storage: StorageAdapter = {
      ...backing,
      list: async (prefix) => {
        if (prefix.includes(':gone:') || prefix.includes(':addition:')) {
          tombstoneOrAdditionScans += 1;
        }
        return backing.list(prefix);
      },
    };
    const harness = await started(
      host(storage, world, {
        now: () => now,
        document: openDocument([], {
          retention: {
            minAgeMs: 60_000,
          },
        }),
      }),
    );

    // Add 10 paths within the 60s minAgeMs window: retention cache should prevent scanning on every add.
    for (let i = 1; i <= 10; i += 1) {
      now += 100;
      await harness.execute(adding(`k-${i}`, begin(`p-${i}`)), THREAD);
      await harness.waitForIdle();
    }
    expect(tombstoneOrAdditionScans).toBeLessThanOrEqual(4);
    await harness.close();

    // Without `deleteIf`, declarative retention must NOT spin empty CAS cycles across wakes.
    const noDeleteIf = lacking('swapGuarded', 'deleteIf');
    const h2 = await started(
      host(noDeleteIf, outside(), {
        document: openDocument([], {
          retention: {
            maxTombstones: 0,
          },
        }),
      }),
    );
    await h2.execute(adding('k1', begin('a1')), THREAD);
    await reaches(h2, 'a1:done');
    await parks(h2);
    await h2.execute(dropping('a1'), THREAD);
    await h2.wake(THREAD);
    await h2.waitForIdle();
    await parks(h2);
    const revAfterDrain = (await graphRecordOf(noDeleteIf)).revision;
    await h2.wake(THREAD);
    await h2.waitForIdle();
    await parks(h2);
    expect((await graphRecordOf(noDeleteIf)).revision).toBe(revAfterDrain);
    await h2.close();
  });

  it('reuses a compacted path ID (with decisions and dependents) within the same live turn without parking', async () => {
    const world = outside();
    world.finished.add('keepalive');
    let releaseKeepalive: () => void = () => {};
    world.gates.set(
      'keepalive',
      new Promise<void>((resolve) => {
        releaseKeepalive = resolve;
      }),
    );
    const storage = swapStorage();
    // A running declared sibling keeps the single live `OpenGraph` instance alive (never parks)
    // across gen 1 -> drop -> drain -> compact -> gen 2 reuse.
    const harness = host(storage, world, {
      document: openDocument([
        check('keepalive'),
      ]),
    });
    await harness.execute('go', THREAD);
    await reaches(harness, 'keepalive:running');

    // Gen 1: add `a1`, let it finish, drop it, wait for the live turn to drain leftovers, then compact.
    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'keepalive:running a1:done');
    await harness.execute(dropping('a1'), THREAD);
    await eventually(async () => {
      const g = await graphRecordOf(storage);
      return !g.leftovers && Number(g.heard ?? 0) >= Number(g.revision);
    });
    const compacted = await harness.execute(compacting(), THREAD);
    expect(compacted.status).toBe('applied');
    expect(compacted.compacted?.tombstones).toBe(1);

    // Gen 2 (same live turn, no park/restart!): reuse ID `a1` (as a held path!) + dependent `b1`.
    expect(
      await harness.execute(
        adding(
          'k1',
          check('a1'),
          begin('b1', [
            'a1',
          ]),
        ),
        THREAD,
      ),
    ).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'keepalive:running a1:held b1:blocked');

    // Deliver a decision to gen-2 `a1`, verify `b1` runs after it, finish `keepalive`, and close.
    await harness.execute(complete('a1', 'gen2-ok'), THREAD);
    await reaches(harness, 'keepalive:running a1:done b1:done');
    releaseKeepalive();
    await reaches(harness, 'keepalive:done a1:done b1:done');
    await harness.execute(CLOSE, THREAD);
    const reply = await harness.getAgentResponse(THREAD);
    const merged = z
      .array(
        z.object({
          stepId: z.string(),
          status: z.string(),
        }),
      )
      .parse(JSON.parse(reply.text));
    expect(merged.map((entry) => entry.stepId)).toEqual([
      'keepalive',
      'a1',
      'b1',
    ]);
    await harness.close();
  });

  it('does not spin empty CAS cycles under clock-skewed minAgeMs on swap-only storage without swapGuarded', async () => {
    let now = 50_000;
    const world = outside();
    const storage = lacking('swapGuarded');
    const harness = await started(
      host(storage, world, {
        now: () => now,
        document: openDocument([], {
          retention: {
            minAgeMs: 30_000,
          },
        }),
      }),
    );

    // Rev 1..2 recorded at t = 50,000.
    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'a1:done');
    await parks(harness);
    await harness.execute(dropping('a1'), THREAD);

    // Simulate clock skew: Rev 3..4 recorded at earlier timestamp t = 10,000!
    now = 10_000;
    await harness.execute(adding('k2', begin('a2')), THREAD);
    await reaches(harness, 'a2:done');
    await parks(harness);
    await harness.execute(dropping('a2'), THREAD);

    // At t = 45,000 (beforeMs = 15,000): rev 3..4 is <= 15,000, but rev 1..2 (t = 50,000) is NOT.
    // On swap-only storage, rev 3..4 cannot be deleted ahead of rev 1..2, so repeated wakes must
    // NOT increment graph.revision in empty CAS cycles.
    now = 45_000;
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    const revAfterFirstWake = (await graphRecordOf(storage)).revision;
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect((await graphRecordOf(storage)).revision).toBe(revAfterFirstWake);

    // Once t = 80,000 (beforeMs = 50,000): rev 1..2 expires too, so BOTH pairs compact cleanly!
    now = 80_000;
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared|intent):/)).toEqual([]);
    await harness.close();
  });

  it('does not advance compactedRevision past undeleted keys on swap-only storage without deleteIf', async () => {
    const world = outside();
    const storage = lacking('swapGuarded', 'deleteIf');
    const harness = await started(host(storage, world));

    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'a1:done');
    await parks(harness);
    await harness.execute(dropping('a1'), THREAD);
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);

    const receipt = await harness.execute(compacting(), THREAD);
    expect(receipt.status).toBe('duplicate');
    expect(receipt.compacted?.tombstones).toBe(0);
    expect(receipt.compacted?.additions).toBe(0);
    const graph = await graphRecordOf(storage);
    expect(graph.compactedRevision ?? 0).toBe(0);
    expect(await refusal(harness, adding('k1', begin('a1')))).toBe('duplicate');
    await harness.close();
  });

  it('keeps live-path prefix strictly O(live paths) even without compaction and keeps forever-retention semantics', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));

    for (let i = 1; i <= 10; i += 1) {
      await harness.execute(adding(`k${i}`, begin(`p${i}`)), THREAD);
      await reaches(harness, `p${i}:done`);
      await parks(harness);
      await harness.execute(dropping(`p${i}`), THREAD);
    }
    // Add one live held path so we have 1 live path and 10 dropped paths.
    await harness.execute(adding('k-live', check('live')), THREAD);
    await reaches(harness, 'live:held');
    await parks(harness);

    // Only the 1 live path occupies `:path:` — none of the 10 dropped paths remain under `:path:`.
    const pathKeys = await keysMatching(storage, /:path:/);
    expect(pathKeys).toHaveLength(1);
    expect(pathKeys[0]).toEndWith('[live]');

    // Legacy `:dropped:` duplicate keys are not written when graph.nonce is set.
    expect(await keysMatching(storage, /:dropped:/)).toEqual([]);
    expect(await keysMatching(storage, /:gone:/)).toHaveLength(10);

    // Without calling compact or configuring retention, forever-retention semantics still hold.
    expect(await refusal(harness, adding('k1', begin('p1')))).toBe('duplicate');
    expect(await refusal(harness, adding('k1', begin('other')))).toMatch(/^key_reused/);
    expect(await refusal(harness, adding('k-reuse', begin('p1')))).toMatch(/^id_used/);
    expect(
      await refusal(
        harness,
        adding(
          'k-dep',
          begin('after-p1', [
            'p1',
          ]),
        ),
      ),
    ).toBe('applied');
    await reaches(harness, 'live:held after-p1:done');

    await harness.execute(complete('live', 'ok'), THREAD);
    await harness.execute(CLOSE, THREAD);
    await eventually(async () => (await harness.getStoredThread('t'))?.turn === undefined);
    await harness.close();
  });

  it('automatically compacts expired tombstones via declarative retention.minAgeMs on wake', async () => {
    let now = 100_000;
    const world = outside();
    const storage = swapStorage();
    const harness = await started(
      host(storage, world, {
        now: () => now,
        document: openDocument([], {
          retention: {
            minAgeMs: 60_000,
          },
        }),
      }),
    );

    await harness.execute(adding('k1', begin('a1')), THREAD);
    await reaches(harness, 'a1:done');
    await parks(harness);
    await harness.execute(dropping('a1'), THREAD);

    // Wake 10s later: within minAgeMs (60s), so tombstone & receipt are retained.
    now += 10_000;
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect(await refusal(harness, adding('k1', begin('a1')))).toBe('duplicate');
    expect(await refusal(harness, adding('k2', begin('a1')))).toMatch(/^id_used/);

    // Advance past minAgeMs and wake: background compaction prunes `k1` and `a1`.
    now += 60_000;
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await parks(harness);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared):/)).toEqual([]);
    expect(await harness.execute(adding('k1', begin('a1')), THREAD)).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'a1:done');
    await harness.close();
  });

  it('validates retention schema and compact item shape', async () => {
    // `retention` is only allowed on an `open: true` inParallel node.
    const invalidDoc = WorkflowDocumentSchema.safeParse({
      version: 1,
      root: {
        kind: 'inParallel',
        id: 'tasks',
        mode: 'settle',
        onFailure: 'hold',
        retention: {
          maxTombstones: 10,
        },
        paths: [
          begin('a'),
        ],
      },
    });
    expect(invalidDoc.success).toBe(false);

    // Malformed `compact` item is refused as `invalid`.
    const world = outside();
    const harness = await started(host(swapStorage(), world));
    const bad = await refusal(harness, {
      type: 'noetic:paths',
      parallel: 'tasks',
      compact: {
        beforeRevision: -1,
      },
    });
    expect(bad).toMatch(/^invalid:/);
    await harness.close();
  });
});

describe.each([
  {
    kind: 'swapGuarded',
    make: () => lacking(),
  },
  {
    kind: 'swap',
    make: () => lacking('swapGuarded'),
  },
])('zombie-writer fencing after compaction ($kind)', ({ make }) => {
  it('rejects stale-term path and ledger writes without resurrecting compacted keys', async () => {
    const storage = make();
    const world = outside();

    // Start turn on host 1 (term 1), add & drop `a`, and capture execution id + graph key.
    const first = await started(host(storage, world));
    await first.execute(adding('k1', begin('a')), THREAD);
    await reaches(first, 'a:done');
    await parks(first);
    await first.execute(dropping('a'), THREAD);
    const graphBefore = await graphRecordOf(storage);
    const [graphKey] = await keysMatching(storage, /:graph:/);
    const executionId = graphKey.split(':')[1];
    assert(executionId);
    const staleTerm = Number(graphBefore.term);
    expect(staleTerm).toBeGreaterThan(0);

    await first.close();

    // Host 2 takes over under a newer lease term, wakes to drain leftovers, and compacts.
    await storage.delete('turn-lease:t');
    const second = host(storage, world);
    await second.wake(THREAD);
    await second.waitForIdle();
    await parks(second);
    const graphAfterWake = await graphRecordOf(storage);
    const newerTerm = Number(graphAfterWake.term);
    expect(newerTerm).toBeGreaterThan(staleTerm);

    const receipt = await second.execute(compacting(), THREAD);
    expect(receipt.status).toBe('applied');
    const graphAfterCompact = await graphRecordOf(storage);
    expect(graphAfterCompact.compactedTerm).toBe(newerTerm);
    expect(await keysMatching(storage, /:(gone|addition|trail|path|cleared):/)).toEqual([]);

    // Now simulate a zombie writer holding `staleTerm` attempting:
    // 1. A delayed PathRecord resurrection under `execution:<id>:path:` (via swapGuarded / mayWrite).
    const holds = new HeldCalls(storage, Date.now);
    const callId = `${String(graphAfterCompact.graph)}[a]`;
    const staleGuard = storage.swapGuarded
      ? {
          key: 'turn-lease:t',
          check: (stored: unknown) =>
            typeof stored === 'object' &&
            stored !== null &&
            Reflect.get(stored, 'term') === staleTerm,
        }
      : undefined;
    const fencedTerm = await holds.graphs.fencedTermOf({
      executionId,
      graph: String(graphAfterCompact.graph),
    });
    expect(fencedTerm).toBe(newerTerm);

    const resurrectedPath = await holds.paths.change(
      executionId,
      callId,
      (record) => {
        if (!record && fencedTerm > staleTerm) {
          return undefined;
        }
        return {
          callId,
          id: 'a',
          graph: String(graphAfterCompact.graph),
          parallel: 'tasks',
          dependsOn: [],
          index: 0,
          nonce: 'zombie',
          attempt: 1,
          state: 'done',
          term: staleTerm,
        };
      },
      staleGuard,
    );
    expect(resurrectedPath).toBeUndefined();
    expect(await keysMatching(storage, /:path:/)).toEqual([]);

    // 2. Also verify swapGuarded itself rejects a raw stale-term PathRecord write even if caller bypassed fencedTerm check.
    if (staleGuard) {
      const blockedByGuard = await holds.paths.change(
        executionId,
        callId,
        () => ({
          callId,
          id: 'a',
          graph: String(graphAfterCompact.graph),
          parallel: 'tasks',
          dependsOn: [],
          index: 0,
          nonce: 'zombie-guard',
          attempt: 1,
          state: 'done',
          term: staleTerm,
        }),
        staleGuard,
      );
      expect(blockedByGuard).toBeUndefined();
      expect(await keysMatching(storage, /:path:/)).toEqual([]);
    }

    // 3. A delayed StepLedger write from the stale lease term is rejected (via swapGuarded) or ignored on reload (term < highestTerm).
    const ledgerStore = createStepLedgerStore({
      storage,
    });
    if (staleGuard && ledgerStore.claimGuarded) {
      const claimed = await ledgerStore.claimGuarded(
        {
          executionId,
          seq: 0,
          entry: {
            path: callId,
            stepId: 'a',
            kind: 'invokeTool',
            output: 'zombie',
            completedAt: new Date().toISOString(),
            term: staleTerm,
          },
        },
        staleGuard,
      );
      expect(claimed).toBe(false);
      expect(await keysMatching(storage, /:ledger:/)).toEqual([]);
    } else {
      // On swap-only storage without swapGuarded, a stale-term entry written at seq 0 into an
      // empty post-compaction ledger is rejected on reload via GraphRecord.compactedTerm,
      // AND remains rejected even after gen 2 reuses the compacted path ID (`bornTerm = newerTerm`).
      await ledgerStore.append(executionId, 0, {
        path: callId,
        stepId: 'a',
        kind: 'invokeTool',
        output: 'zombie',
        completedAt: new Date().toISOString(),
        term: staleTerm,
      });
      const reloadedEmpty = await ledgerStore.load(executionId);
      expect(reloadedEmpty.entries.has(callId)).toBe(false);

      // Reuse ID `a` in gen 2 (gets `bornTerm = newerTerm`) and verify stale-term ledger entry is STILL rejected.
      await second.execute(adding('k1-gen2', begin('a')), THREAD);
      await reaches(second, 'a:done');
      await parks(second);
      await ledgerStore.append(executionId, 99, {
        path: `${callId}/sub`,
        stepId: 'a-sub',
        kind: 'invokeTool',
        output: 'zombie-after-reuse',
        completedAt: new Date().toISOString(),
        term: staleTerm,
      });
      const reloadedAfterReuse = await ledgerStore.load(executionId);
      expect(reloadedAfterReuse.entries.has(`${callId}/sub`)).toBe(false);
    }

    await second.close();
  });
});
