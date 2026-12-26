/**
 * A host that stalls right before it clears what a turn waited on, while another one takes the
 * turn: nothing goes that was stored since (spec 23 § Versions, § One writer per turn).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { runCode, step } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { makeStuck, RESTART } from '../interpreter/_open-graph-board';
import type { Operation } from './_holding-storage';
import { holding } from './_holding-storage';
import {
  allow,
  allowOpen,
  as,
  askOnce,
  askTwiceForA,
  ignore,
  LEASE,
  LEASED,
  leftIn,
  park,
  RECORD,
  settle,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  untilOpen,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const BOTH = [
  'a',
  'b',
];
/** Long enough that no turn parks. */
const LIVE = 6e4;
/** A tool that needs no approval, and that no resumed run repeats unasked. */
const FREE = {
  durable: true,
  needsApproval: false,
};
const NEVER = new Promise<never>(() => {});

const clears =
  (part: string) =>
  ({ name, key }: Operation): boolean =>
    (name === 'clear' || name === 'delete') && key.includes(part);

async function until(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const wait = async (): Promise<void> => {
    while (!(await isSo())) {
      await Bun.sleep(1);
    }
  };
  await within(wait(), what);
}

/**
 * The thread's turn is stuck, and a host that starts it over stalls right before it clears
 * `part`. Its lease runs out. Resolves what lets it go on, and what it then does.
 */
async function restartStalls(
  storage: StorageAdapter,
  part: string,
  open: (storage: StorageAdapter) => AgentHarness,
): Promise<() => Promise<void>> {
  await makeStuck(storage);
  await storage.delete(LEASE);
  const held = holding(storage, clears(part));
  const slow = open(held.adapter);
  void ignore(slow.execute(RESTART, THREAD));
  await within(held.reached, `the slow host to clear ${part}`);
  await storage.delete(LEASE);
  return async () => {
    held.release();
    await within(slow.waitForIdle(), 'the slow host');
    await settle();
  };
}

const wake = (harness: AgentHarness): Promise<unknown> =>
  harness.wake({
    threadId: 't',
  });

//#endregion

describe.each([
  ...LEASED,
])('a host that stalls as it starts a turn over (storage: $kind)', ({ make }) => {
  it('leaves the questions of the new run open', async () => {
    const storage = make();
    const { runs, server, open } = twoHolds();
    await park(open(storage), as('start'));
    const goOn = await restartStalls(storage, ':held:', open);
    const next = open(storage, LIVE);
    void ignore(wake(next));
    await until(() => server.rounds.length === 2, 'the new run');
    await untilOpen(next, BOTH);

    await goOn();
    await untilOpen(next, BOTH);
    await next.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(next.waitForIdle(), 'the turn');
    expect(runs.toSorted()).toEqual(BOTH);
    expect(toldOf(server)).toEqual({
      a: 'a',
      b: 'b',
    });
  });

  it('leaves the decision that a person gave the new run', async () => {
    const storage = make();
    const { runs, server, open } = twoHolds();
    await park(open(storage), as('start'));
    const goOn = await restartStalls(storage, ':held:', open);
    const next = open(storage);
    await wake(next);
    await until(() => server.rounds.length === 2, 'the new run');
    await untilOpen(next, BOTH);
    await within(next.waitForIdle(), 'the new run to park');
    // Decided as another host would: nothing runs it yet.
    await next.close();
    const answer = holding(storage, ({ name, key }) => name === 'write' && key === LEASE);
    const other = open(answer.adapter);
    void ignore(
      other.execute(
        [
          allow('a'),
        ],
        THREAD,
      ),
    );
    await within(answer.reached, 'the decision');
    await goOn();
    answer.release();
    await untilOpen(other, [
      'b',
    ]);
    await other.execute(
      [
        allow('b'),
      ],
      THREAD,
    );
    await within(other.waitForIdle(), 'the turn');
    expect(runs.toSorted()).toEqual(BOTH);
  });

  it('leaves the note that a tool of the new run had begun', async () => {
    const rig = twoHolds(() => NEVER, undefined, FREE);
    const storage = make();
    await rig.open(storage, LIVE).execute('go', as('start'));
    await until(() => rig.runs.length === 1, 'the tool');
    const left = await leftIn(storage, make);
    const goOn = await restartStalls(left, ':intent:', rig.open);
    const next = rig.open(left, LIVE);
    void ignore(wake(next));
    await until(() => rig.runs.length === 2, 'the tool to run again');

    await goOn();
    const last = twoHolds(undefined, undefined, FREE);
    const harness = last.open(await leftIn(left, make), LIVE);
    void ignore(harness.execute('go', as('start')));
    await until(async () => (await harness.pending(THREAD)).length > 0, 'a question');
    expect((await harness.pending(THREAD)).find(({ callId }) => callId === 'call_a')?.reason).toBe(
      'outcome',
    );
    expect(last.runs).toEqual([]);
  });

  it('leaves the note that a call of the new run was sent', async () => {
    let sent = 0;
    const open = (storage: StorageAdapter): AgentHarness =>
      new AgentHarness({
        name: 'restarted',
        params: {},
        connections: {
          app: createInMemoryConnection({
            operations: {
              'app.send': {
                effects: true,
                run: () => {
                  sent += 1;
                  return NEVER;
                },
              },
            },
          }),
        },
        agentGraph: [
          step.call<ContextData, string>({
            id: 'send',
            connection: 'app',
            op: 'app.send',
            args: {},
          }),
          runCode<ContextData, unknown, string>({
            id: 'say',
            execute: async (output) => String(output),
          }),
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const storage = make();
    await open(storage).execute('go', as('start'));
    await until(() => sent === 1, 'the call');
    const left = await leftIn(storage, make);
    const goOn = await restartStalls(left, ':pending:', open);
    void ignore(wake(open(left)));
    await until(() => sent === 2, 'the call to be sent again');

    await goOn();
    const harness = open(await leftIn(left, make));
    await harness.execute('go', as('start'));
    const failure = await within(
      harness.getAgentResponse(THREAD).then(String, String),
      'the last host',
    );
    expect(failure).toContain('unknown');
    expect(sent).toBe(2);
  });
});

describe.each([
  ...LEASED,
])('a host that stalls as a call ends, whose id comes again (storage: $kind)', ({ make }) => {
  /** A host that stalls right before it clears `part` of the first call. Its lease runs out. */
  const stalled = async (storage: StorageAdapter, part: string, tools?: typeof FREE) => {
    const held = holding(storage, clears(part));
    const slow = twoHolds(undefined, askTwiceForA, tools).open(held.adapter, LIVE);
    void ignore(slow.execute('go', as('start')));
    return {
      slow,
      goOn: async () => {
        held.release();
        await settle();
      },
      takenOver: async () => {
        await within(held.reached, `the slow host to clear ${part}`);
        await storage.delete(LEASE);
      },
    };
  };

  it('leaves the note that the second call had begun', async () => {
    const storage = make();
    const { goOn, takenOver } = await stalled(storage, ':intent:', FREE);
    await takenOver();
    const second = twoHolds(() => NEVER, askTwiceForA, FREE);
    void ignore(second.open(storage, LIVE).execute('go', as('start')));
    await until(() => second.runs.length === 1, 'the second call');

    await goOn();
    const last = twoHolds(undefined, askTwiceForA, FREE);
    const harness = last.open(await leftIn(storage, make), LIVE);
    void ignore(harness.execute('go', as('start')));
    await untilOpen(harness, [
      'a',
    ]);
    expect((await harness.pending(THREAD))[0]?.reason).toBe('outcome');
    expect(last.runs).toEqual([]);
  });

  it('leaves the question about the second call open', async () => {
    const storage = make();
    const { slow, goOn, takenOver } = await stalled(storage, ':held:');
    await untilOpen(slow, [
      'a',
    ]);
    void ignore(
      slow.execute(
        [
          allow('a'),
        ],
        THREAD,
      ),
    );
    await takenOver();
    const { runs, open } = twoHolds(undefined, askTwiceForA);
    const next = open(storage, LIVE);
    void ignore(next.execute('go', as('start')));
    await untilOpen(next, [
      'a',
    ]);

    await goOn();
    await allowOpen(next, 'a');
    await within(next.waitForIdle(), 'the turn');
    expect(runs).toEqual([
      'a',
    ]);
  });
});

/** As `askTwiceForA`, but the second round asks with other arguments. */
function askForAnother(input: ReadonlyArray<unknown>): unknown[] {
  const isSecond = JSON.stringify(input).includes('"function_call_output"');
  return askTwiceForA(input).map((item) =>
    isSecond && typeof item === 'object' && 'arguments' in (item ?? {})
      ? {
          ...item,
          arguments: '{"n":2}',
        }
      : item,
  );
}

describe.each([
  ...LEASED,
])('a host whose read comes back after its lease ran out (storage: $kind)', ({ make }) => {
  /** Two hosts by one clock, which `passLease` puts past the lease of the first. */
  const hosts = (reply: typeof askTwiceForA) => {
    const storage = make();
    let late = 0;
    const lease = {
      now: () => Date.now() + late,
    };
    const [first, second] = [
      twoHolds(undefined, reply),
      twoHolds(undefined, reply),
    ];
    return {
      storage,
      first,
      second,
      passLease: () => {
        late = LIVE;
      },
      open: (host: typeof first, adapter = storage, parkGraceMs = LIVE) =>
        host.open(adapter, parkGraceMs, {
          lease,
        }),
    };
  };
  const readsHeld = ({ name, key }: Operation): boolean =>
    name === 'read' && key.includes(':held:');
  const allowA = (harness: AgentHarness): Promise<void> => allowOpen(harness, 'a');

  it('does not close the question that another host asked since', async () => {
    const { storage, first, second, passLease, open } = hosts(askTwiceForA);
    // The first read once the tool has run is the one that `close` begins with.
    const held = holding(storage, (operation) => first.runs.length === 1 && readsHeld(operation));
    const slow = open(first, held.adapter);
    void ignore(slow.execute('go', as('start')));
    await untilOpen(slow, [
      'a',
    ]);
    void ignore(allowA(slow));
    await within(held.reached, 'the slow host to close the call');
    passLease();
    const next = open(second);
    void ignore(next.execute('go', as('start')));
    await untilOpen(next, [
      'a',
    ]);

    held.release();
    await settle();
    await allowA(next);
    await within(next.waitForIdle(), 'the turn');
    expect(second.runs).toEqual([
      'a',
    ]);
  });

  it('does not ask in place of the question that another host asked since', async () => {
    const { storage, first, second, passLease, open } = hosts(askForAnother);
    // Two reads look whether the call was asked about before; the third is the one of `open`.
    let reads = 0;
    const held = holding(storage, (operation) => {
      reads += readsHeld(operation) ? 1 : 0;
      return reads === 3;
    });
    const slow = open(first, held.adapter);
    void ignore(slow.execute('go', as('start')));
    await within(held.reached, 'the slow host to ask');
    passLease();
    const next = open(second);
    void ignore(next.execute('go', as('start')));
    await untilOpen(next, [
      'a',
    ]);
    await allowA(next);
    await until(() => second.server.rounds.length === 1, 'the second round');
    await untilOpen(next, [
      'a',
    ]);

    held.release();
    await settle();
    await allowA(next);
    await within(next.waitForIdle(), 'the turn');
    expect(second.runs).toEqual([
      'a',
      'a',
    ]);
  });

  it('does not take up the answer that a third host stored since', async () => {
    const { storage, first, second, passLease, open } = hosts(askOnce);
    const parked = open(first, storage, 0);
    await park(parked, as('start'));
    await parked.close();
    // It goes on with b, and lists the turn's answers once that has begun.
    let isBegun = false;
    const held = holding(storage, ({ name, key }) => {
      isBegun ||= name === 'write' && key === RECORD;
      return isBegun && name === 'list' && key.endsWith(':held:');
    });
    const slow = open(first, held.adapter);
    void ignore(
      slow.execute(
        [
          allow('b'),
        ],
        THREAD,
      ),
    );
    await within(held.reached, 'the slow host to list the answers');
    passLease();
    const next = open(second, storage, 0);
    await wake(next);
    await until(() => second.runs.includes('b'), 'b');
    await untilOpen(next, [
      'a',
    ]);
    await within(next.waitForIdle(), 'the turn to park');
    await next.close();
    // The third host dies as soon as the answer is there.
    let isAnswered = false;
    const dying = open(second, {
      ...storage,
      get: (key) => (isAnswered ? NEVER : storage.get(key)),
      swap: async (key, prev, next) => {
        if (isAnswered) {
          return NEVER;
        }
        const isSwapped = (await storage.swap?.(key, prev, next)) ?? false;
        isAnswered = isSwapped && key.includes(':held:');
        return isSwapped;
      },
    });
    void ignore(allowA(dying));
    await until(() => isAnswered, 'the answer');

    held.release();
    await settle();
    const last = open(second);
    await last.wake();
    await within(last.waitForIdle(), 'the turn');
    expect(second.runs).toEqual([
      'b',
      'a',
    ]);
    expect(first.runs).toEqual([]);
  });
});
