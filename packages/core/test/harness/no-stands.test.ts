/**
 * A person's no holds for the call it was about. A host that dies before the step's failure is on
 * record leaves it there, and the one that goes on applies it with nobody asked again (spec 08 § Held
 * tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  Context,
  ContextData,
  StorageAdapter,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

type Ctx = Context<ContextData>;
type Kind = 'plain' | 'swap' | 'guarded';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

async function until(what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1500; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`it did not come to that: ${what}`);
}

const pay = (did: string[], needsApproval: boolean) =>
  tool({
    name: 'pay',
    description: 'Pays',
    needsApproval,
    input: z.object({
      to: z.string(),
    }),
    output: z.string(),
    execute: async ({ to }) => {
      did.push(to);
      return 'paid';
    },
  });
const ANN = {
  to: 'ann',
};

/** How a flow comes to the call. */
const ROUTES: Record<
  string,
  (ctx: Ctx, did: string[], needsApproval: boolean) => Promise<unknown>
> = {
  invokeTool: (ctx, did, needsApproval) =>
    ctx.harness.run(
      invokeTool({
        id: 'pay',
        tool: pay(did, needsApproval),
        args: ANN,
      }),
      'x',
      ctx,
    ),
  'step.call': (ctx) =>
    ctx.harness.run(
      step.call({
        id: 'pay',
        connection: 'bank',
        op: 'pay',
        args: ANN,
      }),
      'x',
      ctx,
    ),
  'tool.execute()': (ctx) => {
    const found = ctx.unifiedTools?.find(({ name }) => name === 'bank_pay') ?? assert.fail();
    return Promise.resolve(
      found.execute(
        ANN,
        frameworkCast<ToolExecutionContext>({
          ctx,
          harness: ctx.harness,
        }),
      ),
    );
  },
};

/** What the code makes of the no. */
const MAKES = {
  'its step fails': async (call: () => Promise<unknown>) => String(await call()),
  /** On purpose: another question. */
  'it calls again': async (call: () => Promise<unknown>) => {
    const said = await call().then(String, () => 'no');
    return `${said}, ${await call().then(String, () => 'no')}`;
  },
  'it goes on': async (call: () => Promise<unknown>, ctx: Ctx) => {
    const said = await call().then(String, (error: unknown) => `no: ${error}`);
    await ctx.harness.run(
      runCode({
        id: 'after',
        execute: async () => 'done',
      }),
      'x',
      ctx,
    );
    return said;
  },
} as const;

interface Row {
  readonly kind: Kind;
  readonly route: string;
  readonly action: 'deny' | 'guide';
  readonly makes: keyof typeof MAKES;
}

const SENT = {
  ...THREAD,
  messageId: 'm',
};

/** A turn that asks a person about the payment. Its first host dies at an operation of storage. */
class Refused {
  readonly did: string[] = [];
  readonly storage: StorageAdapter;
  private left = Number.POSITIVE_INFINITY;
  isDead = false;

  constructor(private readonly row: Row) {
    this.storage = storageOf(row.kind);
  }

  private async op<T>(run: () => Promise<T>): Promise<T> {
    this.left -= 1;
    if (this.left < 0) {
      this.isDead = true;
      return new Promise(() => undefined);
    }
    return run();
  }

  /** The storage of the first host, which dies after `left` more operations. */
  diesAfter(left: number): void {
    this.left = left;
  }

  first(): StorageAdapter {
    const { storage } = this;
    const { swap, swapGuarded } = storage;
    return {
      get: (key) => this.op(() => storage.get(key)),
      list: (prefix) => this.op(() => storage.list(prefix)),
      set: (key, value) => this.op(() => storage.set(key, value)),
      delete: (key) => this.op(() => storage.delete(key)),
      ...(swap && {
        swap: (key, prev, next) => this.op(() => swap(key, prev, next)),
      }),
      ...(swapGuarded && {
        swapGuarded: (change) => this.op(() => swapGuarded(change)),
      }),
    };
  }

  host(storage: StorageAdapter = this.storage, needsApproval = true): AgentHarness {
    const { route, makes } = this.row;
    return new AgentHarness({
      name: 'refused',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) =>
          MAKES[makes](() => (ROUTES[route] ?? assert.fail())(ctx, this.did, needsApproval), ctx),
      }),
      connections: {
        bank: {
          provider: createInMemoryConnection({
            instance: 'same',
            operations: {
              pay: {
                inputSchema: {
                  type: 'object',
                },
                run: async () => {
                  this.did.push('ann');
                  return 'paid';
                },
              },
            },
          }),
          policy: {
            approve: needsApproval
              ? [
                  'pay',
                ]
              : [],
          },
        },
      },
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
  }

  async say(host: AgentHarness, thread = THREAD): Promise<void> {
    const [held] = await host.pending(thread);
    assert(held);
    const { action } = this.row;
    await host.execute(
      {
        type: 'noetic:decision',
        callId: held.callId,
        questionId: held.questionId,
        action,
        guidance: 'not today',
      },
      thread,
    );
  }

  /** The turn of `SENT` fails on the no that a person gives, and its host closes. */
  async fails(): Promise<void> {
    const host = this.host();
    open.push(host);
    await host.execute('go', SENT);
    await until('the question', async () => (await host.pending(THREAD)).length > 0);
    await this.say(host);
    await until('its end', () => this.isOver());
    await host.waitForIdle();
    await host.close();
  }

  /** The denials on record that say that the turn of `threadId` was sent again. */
  async noted(threadId = THREAD.threadId): Promise<unknown[]> {
    const noted: unknown[] = [];
    for (const key of await this.storage.list('')) {
      const held = await this.storage.get<{
        threadId?: string;
        sentAgain?: unknown;
      }>(key);
      if (key.includes(':held:') && held?.threadId === threadId) {
        noted.push(held.sentAgain);
      }
    }
    return noted;
  }

  /** Nothing holds the thread for a host that died. */
  async freeLease(): Promise<void> {
    for (const key of await this.storage.list('')) {
      if (key.includes('lease')) {
        await this.storage.delete(key);
      }
    }
  }

  async turn(): Promise<
    | {
        stopped?: {
          at: number;
        };
      }
    | undefined
  > {
    return (
      await this.storage.get<{
        turn?: {
          stopped?: {
            at: number;
          };
        };
      }>(`session:${THREAD.threadId}`)
    )?.turn;
  }

  async isOver(): Promise<boolean> {
    const turn = await this.turn();
    return turn === undefined || turn.stopped !== undefined;
  }
}

/** What comes of the turn when its host dies after `left` operations. Undefined once it is over by then. */
async function diesAfter(row: Row, left: number, isSentAgain = false) {
  const refused = new Refused(row);
  if (isSentAgain) {
    await refused.fails();
  }
  const first = refused.host(refused.first());
  await first.execute('go', SENT);
  await until('the question', async () => (await first.pending(THREAD)).length > 0);
  if (row.kind !== 'plain') {
    await first.waitForIdle();
  }
  refused.diesAfter(left);
  void refused.say(first).catch(() => undefined);
  await until('its end', async () => refused.isDead || (await refused.isOver()));
  if (!refused.isDead) {
    open.push(first);
    return undefined;
  }
  await refused.freeLease();
  const next = refused.host();
  open.push(next);
  const said: string[] = [];
  const isAsked = async (): Promise<boolean> => (await next.pending(THREAD)).length > 0;
  // A no that was not stored yet is still to be given.
  const isStored = !(await isAsked());
  if (!(await refused.isOver())) {
    void next.wake(THREAD).catch(() => undefined);
    if (!isStored) {
      await refused.say(next);
    }
    await until('an end or a question', async () => (await refused.isOver()) || (await isAsked()));
  }
  if (await isAsked()) {
    said.push('asked again');
  }
  return {
    left,
    said,
    did: refused.did,
  };
}

/** Waits for what comes of the turn on `host`: true once its call is asked about. */
async function isAskedOn(host: AgentHarness): Promise<boolean> {
  const isAsked = async (): Promise<boolean> => (await host.pending(THREAD)).length > 0;
  await Promise.race([
    host.waitForIdle(),
    until('a question', isAsked),
  ]);
  return isAsked();
}

/**
 * What comes of a turn that failed on the no, when its message is sent again and that host dies after
 * `left` operations. Undefined once the turn waits or is over by then.
 */
async function sentAgainDiesAfter(row: Row, left: number) {
  const refused = new Refused(row);
  await refused.fails();
  const again = refused.host(refused.first());
  refused.diesAfter(left);
  let isDone = false;
  void again
    .execute('go', SENT)
    .then(() => isAskedOn(again))
    .then(
      () => {
        isDone = true;
      },
      () => undefined,
    );
  await until('its end', () => refused.isDead || isDone);
  if (!refused.isDead) {
    open.push(again);
    return undefined;
  }
  await refused.freeLease();
  const next = refused.host();
  open.push(next);
  // A turn that had not begun is over still: its message is sent once more.
  await ((await refused.isOver()) ? next.execute('go', SENT) : next.wake(THREAD)).catch(() => 0);
  return {
    left,
    isAsked: await isAskedOn(next),
    did: refused.did,
  };
}

/** `storage`, whose write number `at` of a held call fails: before it lands, or after. */
function failingAt(storage: StorageAdapter, at: number, lands: boolean) {
  let writes = 0;
  const { swap, swapGuarded } = storage;
  const write = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const fails = key.includes(':held:') && writes++ === at;
    if (fails && !lands) {
      throw new Error('storage is down');
    }
    const result = await run();
    if (fails) {
      throw new Error('storage is down');
    }
    return result;
  };
  const failing: StorageAdapter = {
    get: (key) => storage.get(key),
    list: (prefix) => storage.list(prefix),
    delete: (key) => storage.delete(key),
    set: (key, value) => write(key, () => storage.set(key, value)),
    ...(swap && {
      swap: (key, prev, next) => write(key, () => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => write(change.key, () => swapGuarded(change)),
    }),
  };
  return {
    storage: failing,
    hasFailed: () => writes > at,
  };
}

const rows: Row[] = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  Object.keys(ROUTES).flatMap((route) =>
    (
      [
        'deny',
        'guide',
      ] as const
    ).flatMap((action) =>
      (
        [
          'its step fails',
          'it goes on',
        ] as const
      ).map((makes) => ({
        kind,
        route,
        action,
        makes,
      })),
    ),
  ),
);

describe('a call that a person refused', () => {
  const plainRows = Object.keys(ROUTES).flatMap((route) =>
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).map((kind) => ({
      kind,
      route,
      action: 'deny' as const,
    })),
  );
  const isAsked = async (host: AgentHarness): Promise<boolean> =>
    (await host.pending(THREAD)).length > 0;

  it.each(plainRows)('is asked about when the code makes it again: %j', async (row) => {
    const refused = new Refused({
      ...row,
      makes: 'it calls again',
    });
    const host = refused.host();
    open.push(host);
    await host.execute('go', THREAD);
    await until('the question', () => isAsked(host));
    const [first] = await host.pending(THREAD);
    await refused.say(host);
    await until('another', async () => {
      const [held] = await host.pending(THREAD);
      return held !== undefined && held.questionId !== first?.questionId;
    });
    if (row.kind !== 'plain') {
      // Its own no is found again by the host that goes on, and this question is the only one.
      await host.waitForIdle();
      const [second] = await host.pending(THREAD);
      const next = refused.host();
      open.push(next);
      await next.wake(THREAD).catch(() => undefined);
      expect((await next.pending(THREAD)).map(({ questionId }) => questionId)).toEqual([
        second?.questionId,
      ]);
    }
    expect(refused.did).toEqual([]);
  });

  it.each(
    // What the code of a tool or step asked itself is kept beneath it, the no too.
    plainRows.filter(({ route }) => route !== 'tool.execute()'),
  )('is asked about when its failed turn is sent again: %j', async (row) => {
    const refused = new Refused({
      ...row,
      makes: 'its step fails',
    });
    const host = refused.host();
    open.push(host);
    const sent = {
      ...THREAD,
      messageId: 'm',
    };
    await host.execute('go', sent);
    await until('the question', () => isAsked(host));
    await refused.say(host);
    await until('its end', async () => (await refused.turn())?.stopped !== undefined);
    await host.waitForIdle();
    await host.execute('go', sent);
    await until('the question again', () => isAsked(host));
    expect(refused.did).toEqual([]);
  });

  /** The two whose question a turn sent again puts anew. What code asked itself is kept beneath it. */
  const askedAnew = rows.filter(
    ({ route, makes }) => route !== 'tool.execute()' && makes === 'its step fails',
  );

  it.each(
    rows.filter(({ makes }) => makes === 'its step fails'),
  )('has its failed turn sent again to a host that dies anywhere: %j', async (row) => {
    const other: number[] = [];
    for (let left = 0; ; left += 1) {
      const came = await sentAgainDiesAfter(row, left);
      if (!came) {
        break;
      }
      expect(came.did).toEqual([]);
      if (came.isAsked !== (row.route !== 'tool.execute()')) {
        other.push(left);
      }
    }
    expect(other).toEqual([]);
  });

  it.each(
    askedAnew,
  )('is refused again after its turn was sent again, and that stands: %j', async (row) => {
    const asked: number[] = [];
    for (let left = 0; ; left += 1) {
      const came = await diesAfter(row, left, true);
      if (!came) {
        break;
      }
      expect(came.did).toEqual([]);
      if (came.said.length > 0) {
        asked.push(left);
      }
    }
    expect(asked).toEqual([]);
  });

  it.each(
    askedAnew.flatMap((row) =>
      [
        false,
        true,
      ].map((lands) => ({
        ...row,
        lands,
      })),
    ),
  )('is asked about though a write of a held call fails as its turn is sent again: %j', async ({
    lands,
    ...row
  }) => {
    for (let at = 0; at < 3; at += 1) {
      const refused = new Refused(row);
      await refused.fails();
      const before = await refused.turn();
      const { storage, hasFailed } = failingAt(refused.storage, at, lands);
      const again = refused.host(storage);
      await again.execute('go', SENT).catch(() => undefined);
      await isAskedOn(again);
      await again.close();
      if (at === 0) {
        // The note that the turn is sent again: without it, the turn does not begin.
        expect(hasFailed()).toBe(true);
        expect((await refused.turn())?.stopped).toEqual(before?.stopped);
      }
      await refused.freeLease();
      const next = refused.host();
      open.push(next);
      await ((await refused.isOver()) ? next.execute('go', SENT) : next.wake(THREAD)).catch(
        () => 0,
      );
      expect(await isAskedOn(next)).toBe(true);
      expect(refused.did).toEqual([]);
    }
  });

  it.each(
    askedAnew,
  )('is refused still if it needs no approval by the time its turn is sent again: %j', async (row) => {
    const refused = new Refused(row);
    await refused.fails();
    const next = refused.host(refused.storage, false);
    open.push(next);
    await next.execute('go', SENT);
    expect(await isAskedOn(next)).toBe(false);
    expect(refused.did).toEqual([]);
  });

  it.each(
    askedAnew,
  )('is asked about anew in the thread alone that is sent again: %j', async (row) => {
    const refused = new Refused(row);
    const other = {
      threadId: 'other',
    };
    const host = refused.host();
    open.push(host);
    await host.execute('go', other);
    await until('the question', async () => (await host.pending(other)).length > 0);
    await refused.say(host, other);
    await until('its no', async () => (await host.pending(other)).length === 0);
    await host.waitForIdle();
    await refused.fails();
    const next = refused.host();
    open.push(next);
    await next.execute('go', SENT);
    expect(await isAskedOn(next)).toBe(true);
    expect(await refused.noted(other.threadId)).toEqual([
      undefined,
    ]);
  });

  it.each(rows)('stays refused, wherever its host dies: %j', async (row) => {
    let asked: number[] = [];
    let lasts = true;
    for (let from = 0; lasts; from += 16) {
      const all = await Promise.all(
        Array.from(
          {
            length: 16,
          },
          (_, at) => diesAfter(row, from + at),
        ),
      );
      lasts = all.every((one) => one !== undefined);
      const some = all.filter((one) => one !== undefined);
      expect(some.flatMap(({ did }) => did)).toEqual([]);
      asked = [
        ...asked,
        ...some.filter(({ said }) => said.length > 0).map(({ left }) => left),
      ];
    }
    expect(asked).toEqual([]);
  });
});
