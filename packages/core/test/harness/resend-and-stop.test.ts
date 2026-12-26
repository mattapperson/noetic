// A message of a turn that a live host A runs is sent again to host B, before or after that turn
// is stopped by abort() or an interrupt (specs/23a-step-level-resume § New or a copy).
//
// A copy sent before the stop goes with the turn. One sent once execute(interrupt) or abort() has
// resolved is new, and runs, also while the stopped turn is still on record. One whose turn was
// only left by a dead host, or replaced without a stop, is never lost.
import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/context';
import type { CallModelRequest, ContextData, DeliveryMode } from '@noetic-tools/types';
import { callModel } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { sleep, textOnlyResponse } from '../_helpers';
import type { StoredRecord } from './_stored-thread';
import { LeaseSchema, RecordSchema, SESSION_KEY } from './_stored-thread';
import { gated, storageOf, THREAD } from './_worker';

const TTL = 200;
// Two live hosts need a lease, so storage with no swap has no such case.
const stores: Record<string, () => StorageAdapter> = {
  'guarded swap': () => storageOf('guarded'),
  'plain swap': () => storageOf('swap'),
};

function lastText({ items }: CallModelRequest): string {
  const message = items.findLast((item) => item.type === 'message');
  return message?.type === 'message'
    ? message.content.map((part) => ('text' in part ? part.text : '')).join('')
    : '';
}

/** A harness that hears one text per turn. The first time it hears `hang.on`, it hangs until stopped. */
function host(
  storage: StorageAdapter,
  heard: string[],
  hang?: {
    on: string;
    act?: () => void;
  },
): AgentHarness {
  let hasHung = false;
  return new AgentHarness({
    name: 'host',
    params: {},
    agentGraph: callModel<ContextData, string, string>({
      id: 'respond',
      model: 'test/model',
    }),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          ttlMs: TTL,
          waitMs: TTL * 10,
        },
      },
    },
    _testCallModel: async (request) => {
      const text = lastText(request);
      heard.push(text);
      if (text !== hang?.on || hasHung) {
        return textOnlyResponse(`re: ${text}`);
      }
      hasHung = true;
      hang.act?.();
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('stopped')));
      });
    },
  });
}

function send(harness: AgentHarness, text: string, deliveryMode?: DeliveryMode): Promise<void> {
  return harness.execute(text, {
    ...THREAD,
    messageId: text,
    deliveryMode,
  });
}

interface World {
  storage: StorageAdapter;
  a: AgentHarness;
  b: AgentHarness;
  heardByA: string[];
  heardByB: string[];
  /** A's next write that ends or marks its turn waits until the returned function is called. */
  holdEnd(): () => void;
  /** A does nothing more, and nothing of it lands. */
  kill(): void;
}

/** What B is doing as the message comes again. */
type Busy = 'idle' | 'waits with another message' | 'waits with a stale copy';

/** A runs a turn of `one` (and `two`, with a stale copy) and hangs in it. B is as `busy` says. */
async function world(make: () => StorageAdapter, busy: Busy): Promise<World> {
  const storage = make();
  const heardByA: string[] = [];
  const heardByB: string[] = [];
  const hanging = Promise.withResolvers<void>();
  let isDead = false;
  let end: PromiseWithResolvers<void> | undefined;
  const hangsOn = busy === 'waits with a stale copy' ? 'two' : 'one';
  const a = host(
    gated(storage, async (key, next) => {
      if (isDead) {
        await new Promise(() => undefined);
      }
      const turn = RecordSchema.safeParse(next).data?.turn;
      if (key === SESSION_KEY && next !== undefined && (!turn || turn.stopped)) {
        await end?.promise;
      }
    }),
    heardByA,
    {
      on: hangsOn,
      act: hanging.resolve,
    },
  );
  const rest = {
    storage,
    a,
    heardByA,
    heardByB,
    holdEnd: () => {
      end = Promise.withResolvers();
      return end.resolve;
    },
    kill: () => {
      isDead = true;
    },
  };
  if (busy !== 'waits with a stale copy') {
    await send(a, 'one');
    await hanging.promise;
    const b = host(storage, heardByB);
    if (busy !== 'idle') {
      await send(b, 'other');
      await sleep(5);
    }
    return {
      ...rest,
      b,
    };
  }
  // The record keeps `one` for the turn of `go` that a dead host left. B finishes that turn with
  // `one` in its queue. Before B has the lease again, A's turn of [one, two] takes it.
  const dead = host(storage, [], {
    on: 'go',
  });
  await send(dead, 'go');
  while (!(await storage.get<StoredRecord>(SESSION_KEY))?.turn) {
    await sleep(1);
  }
  const disk = make();
  await disk.set(SESSION_KEY, {
    ...(await storage.get<object>(SESSION_KEY)),
    steers: [
      {
        id: 'one',
        input: 'one',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      },
    ],
  });
  await dead.abort(THREAD);
  for (const key of await storage.list('')) {
    await storage.delete(key);
  }
  await storage.set(SESSION_KEY, await disk.get(SESSION_KEY));
  let taking: Promise<void> | undefined;
  const b = host(
    gated(storage, async (key, next) => {
      const heldUntil = LeaseSchema.safeParse(next).data?.heldUntil ?? 0;
      if (
        key !== 'turn-lease:t' ||
        heldUntil === 0 ||
        (await storage.get<StoredRecord>(SESSION_KEY))?.turn
      ) {
        return;
      }
      taking ??= send(a, 'two').then(() => hanging.promise);
      await taking;
    }),
    heardByB,
  );
  await send(b, 'go');
  await hanging.promise;
  await sleep(5);
  expect((await storage.get<StoredRecord>(SESSION_KEY))?.turn?.messageIds).toEqual([
    'one',
    'two',
  ]);
  return {
    ...rest,
    b,
  };
}

const settle = async ({ a, b }: World): Promise<void> => {
  await a.waitForIdle();
  await b.waitForIdle();
  await b.wake();
  await b.waitForIdle();
};

/** The messages of A's turn that ran after it, on either host. A heard its own turn first. */
const again = ({ heardByA, heardByB }: World): string[] =>
  [
    ...heardByA.slice(1),
    ...heardByB,
  ].filter((text) => text === 'one' || text === 'two');

for (const [kind, make] of Object.entries(stores)) {
  for (const busy of [
    'idle',
    'waits with another message',
    'waits with a stale copy',
  ] satisfies Busy[]) {
    const ids =
      busy === 'waits with a stale copy'
        ? [
            'one',
            'two',
          ]
        : [
            'one',
          ];
    // An idle host has no turn to steer.
    const modes: DeliveryMode[] =
      busy === 'idle'
        ? [
            'next-turn',
          ]
        : [
            'next-turn',
            'between-rounds',
          ];
    for (const id of ids) {
      for (const mode of modes) {
        describe(`'${id}' sent again as ${mode} to B (${busy}), on ${kind}`, () => {
          for (const stop of [
            'abort',
            'interrupt',
          ] as const) {
            const stopTurn = ({ a }: World): Promise<unknown> =>
              stop === 'abort' ? a.abort(THREAD) : send(a, 'stop', 'interrupt');

            it(`before the ${stop}: goes with the turn`, async () => {
              const w = await world(make, busy);
              await send(w.b, id, mode);
              // Hosts need no equal clocks for this: it is only not the same millisecond.
              await sleep(5);
              await stopTurn(w);
              await settle(w);
              expect(again(w)).toEqual([]);
            });

            it(`after the ${stop} is done: runs`, async () => {
              const w = await world(make, busy);
              await stopTurn(w);
              while (true) {
                const turn = (await w.storage.get<StoredRecord>(SESSION_KEY))?.turn;
                if (!turn?.messageIds.includes('one') || turn.stopped) {
                  break;
                }
                await sleep(1);
              }
              await sleep(5);
              await send(w.b, id, mode);
              await settle(w);
              // On plain swap an aborted turn stays on record, and its message brings all of it back.
              const isBack = stop === 'abort' && kind === 'plain swap' && ids.length === 2;
              if (isBack && again(w).includes('two')) {
                expect(again(w)).toEqual([
                  'two',
                ]);
                return;
              }
              expect(again(w)).toEqual([
                id,
              ]);
            });
          }

          it('after the interrupt was accepted, with the stopped turn still on record: runs', async () => {
            const w = await world(make, busy);
            const release = w.holdEnd();
            await send(w.a, 'stop', 'interrupt');
            await sleep(5);
            expect((await w.storage.get<StoredRecord>(SESSION_KEY))?.turn?.messageIds).toContain(
              id,
            );
            // It may wait for the stopped turn to end, so it is not awaited before that.
            const sent = send(w.b, id, mode);
            await sleep(20);
            release();
            await sent;
            await settle(w);
            expect(again(w)).toEqual([
              id,
            ]);
          });

          it('control, its host dies instead: is not lost', async () => {
            const w = await world(make, busy);
            await send(w.b, id, mode);
            w.kill();
            await w.b.waitForIdle();
            await w.b.wake();
            await w.b.waitForIdle();
            const { items } = (await w.storage.get<{
              items: unknown[];
            }>(SESSION_KEY)) ?? {
              items: [],
            };
            expect(JSON.stringify(items)).toContain(`"${id}"`);
          });
        });
      }
    }
  }
}
