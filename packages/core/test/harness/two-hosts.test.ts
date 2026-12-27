/**
 * Random scripts of messages, some delivered again, decisions, wakes and host deaths over a shared thread:
 * none loses an accepted message, runs one twice, drops a turn that was decided about, or runs
 * one with options that are not for it (spec 23 § One writer per turn, § A message for a parked
 * thread, § Which options a turn runs with).
 *
 * The seeds are fixed, so a failure can be run again. To run others by hand:
 * `TWO_HOSTS_RUNS=10000 TWO_HOSTS_FROM=1 bun test test/harness/two-hosts.test.ts`.
 */

import { describe, expect, it, onTestFinished } from 'bun:test';
import assert from 'node:assert';
import { isOpen } from './_stored-thread';
import type { Outcome } from './_two-hosts';
import { play, shrink } from './_two-hosts';
import type { Script, StorageKind } from './_two-hosts-scripts';
import {
  cutScriptOf,
  failingScriptOf,
  graphScriptOf,
  keptAgainScriptOf,
  reasoning,
  scriptOf,
  variedScriptOf,
} from './_two-hosts-scripts';

/** By seed, what both hosts that had the message must say. */
const SAID: Readonly<Record<number, string>> = {
  119060000048: 'says that ask-0 has no answer: Cancelled',
};

const RUNS = Number(process.env.TWO_HOSTS_RUNS ?? 200);
const FROM = Number(process.env.TWO_HOSTS_FROM ?? 1);
/** Seeds past the first ones that a message was run twice in, lost, or left in storage with nothing in it. */
const PAST = {
  none: [
    691,
    1594,
    1730,
    2393,
    8053,
    90046672,
    555002281,
    660000162,
    1030,
    1700007593,
    11000000507,
    24100001760,
    19000004777,
    28000000951,
    27000000231,
    27000000301,
    27000000421,
    27000000488,
    27000001877,
    32000000990,
  ],
  swap: [
    // A steer that its turn left waits behind a message that was sent before it.
    118049000320,
    // An interrupt is sent as a start here is being stopped, while another turn is on record.
    97015190,
    43,
    1026,
    1575,
    2125,
    4168,
    6911,
    206432,
    90005352,
    660004228,
    770001052,
    780220616,
    11000012775,
    17000003599,
    19000003969,
    23000002591,
    24000000098,
    24100004499,
    24300018280,
    401755,
    24400015179,
    251,
    303,
    468,
    473,
    652,
    27000000129,
    27000000531,
    33000001275,
    34000000210,
    60570,
    9202991,
    // An interrupt was sent before the turn began that is parked once it can begin.
    139,
    // A message comes again in one delivery with another that waits behind its turn.
    95400091,
    95100068,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9663134,
    9637710,
    96104179,
    97010561,
    8500053,
    // A steer that a turn had heard comes again ahead of the message that brings the turn back.
    61050000330,
    // A steer comes again as an interrupt is called elsewhere, and storage takes it after that.
    119066000386,
  ],
  swapGuarded: [
    865,
    1073,
    1245,
    3100,
    203653,
    209232,
    7303964,
    30006428,
    30010431,
    90001289,
    90035560,
    660002350,
    333006435,
    777013565,
    17000003969,
    17000021281,
    23000002591,
    24100004276,
    24100004499,
    24100004785,
    10781,
    303,
    468,
    473,
    652,
    162,
    27000001290,
    33000001275,
    34000000210,
    60570,
    9202991,
    // Another host answers a steer that waits here behind an interrupt.
    9204791,
    // A host is told that a message was given up as the turn that has it opens there.
    9502707,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    97010561,
    8500053,
    // A message that goes on with its turn after all is not said to have no answer first.
    97015694,
    // A steer that a turn had heard comes again ahead of the message that brings the turn back.
    61050000330,
  ],
} as const satisfies Record<StorageKind, ReadonlyArray<number>>;
/** The same, for scripts whose messages have options of their own. */
const PAST_VARIED = {
  none: [
    7314843,
    333002298,
    333005647,
    2200011471,
    13000017547,
    14000002597,
    16000004116,
    24100001760,
    19000004616,
    28000000951,
    800010746,
    32000002124,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    8500262,
  ],
  swap: [
    // An interrupt comes as the turn of what the thread had kept opens.
    102200000157,
    104400000236,
    // Another host keeps a copy of a message after an interrupt that was sent behind it here.
    7706404,
    8400799,
    // An interrupt is for a turn that opens here with what the thread kept, and begins elsewhere.
    97013923,
    333000453,
    333001447,
    333004037,
    333010562,
    777002796,
    2200014715,
    2200015255,
    812004674,
    812006542,
    7300104,
    7300433,
    8837632,
    9600005391,
    19000002791,
    19000003969,
    23000002591,
    24300018111,
    251,
    260,
    777,
    303,
    468,
    473,
    652,
    27000000927,
    27000001092,
    33000001275,
    34000000210,
    41000000278,
    9204791,
    // An interrupt was sent before the turn began that is parked once it can begin.
    168,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    96104179,
    8500053,
  ],
  swapGuarded: [
    333002564,
    333002663,
    333002877,
    333011858,
    2200008954,
    2200014715,
    7300168,
    7301224,
    8830492,
    22000004089,
    23000002591,
    24100004276,
    25000001412,
    260,
    566,
    303,
    468,
    473,
    652,
    27000000598,
    33000001275,
    // The same, and a person ends that turn while the interrupt waits for it.
    9105337,
    // An interrupt ended the opening of a kept message, whose turn another host began.
    9305329,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9667815,
    8500291,
  ],
} as const satisfies Record<StorageKind, ReadonlyArray<number>>;
/** The same, for scripts in which the flow is an open graph that decisions change. */
const PAST_GRAPH = {
  none: [
    // An interrupt that another one went ahead of comes again.
    97014255,
    7318547,
    63000117,
    9600005810,
    41000028,
    33000000454,
    // An interrupt replaces a turn in which a path had finished a tool.
    34000000401,
    34000000468,
    8100058,
    8100934,
    // One message resumes a turn that has another, which came again as well.
    95300062,
  ],
  swap: [
    // A steer was kept before a message whose turn an interrupt ends as it opens.
    99101231,
    // A steer was kept behind such a message, but was sent before another one of that opening.
    130000041150,
    // Another host kept a message behind one that this host was sent after it.
    9621824,
    // A turn is restarted as a host that was told to drop kept steers is about to replace it.
    9652437,
    // An interrupt comes again as the first one waits, or as its own turn was stopped.
    97013085,
    97014729,
    97015384,
    97015923,
    // An interrupt that missed its turn comes again once the turn that it waits behind parked again.
    97011950,
    // An interrupt is sent as a start here is being stopped, while another turn is on record.
    9621333,
    255,
    417,
    664,
    854,
    974,
    2445,
    7303081,
    7303661,
    7306815,
    7307268,
    7312723,
    2004173,
    6300000116,
    6300006213,
    6300011821,
    8400008156,
    8800136,
    8800281,
    8804217,
    8804647,
    8825123,
    8831144,
    52000368,
    93003338,
    9600011198,
    150002783,
    17000030157,
    19000000174,
    19000001587,
    19000001995,
    19000002997,
    20000003977,
    23000004383,
    24200003121,
    24300004051,
    24400017644,
    162,
    693,
    103,
    468,
    473,
    41000028,
    33000001267,
    8200816,
    // Another host answers a steer that was sent here as a wake waits.
    52000000018,
    // An interrupt stops a turn, whose message then begins another one elsewhere.
    9110508,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9652125,
    9681238,
    97013046,
    8500628,
  ],
  swapGuarded: [
    // A steer was kept before a message whose turn an interrupt ends as it opens.
    99101231,
    // A message comes again as the turn it was kept behind elsewhere is given up: its place stays.
    9651206,
    // A turn is restarted as a host that was told to drop kept steers is about to replace it.
    9652437,
    97011950,
    97015923,
    // An interrupt whose turn was stopped came again before another turn began.
    96111374,
    // A host clears a turn that another is about to replace, and was told to drop the steers of.
    96111262,
    // A message sent again to a turn that an interrupt gave up, and that finished all the same.
    883000430,
    309,
    389,
    417,
    570,
    925,
    974,
    7306815,
    7307268,
    7311759,
    7313704,
    8400010963,
    7316911,
    6300004472,
    8800798,
    52000368,
    9600011198,
    9600009653,
    9700000681,
    17000007309,
    20000003977,
    20000004787,
    24100000104,
    24200003121,
    28000000995,
    162,
    693,
    103,
    468,
    473,
    41000028,
    33000001267,
    33000000891,
    33000001173,
    881000380,
    34000000009,
    8200816,
    // A look tells whoever waits that their message was given up, as a wake of its turn waits.
    8200534,
    // Another host answers a steer that was sent here as a wake waits.
    52000000018,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9652125,
    9681238,
    97013046,
    // A message that goes on with its turn after all is not said to have no answer first.
    9620273,
  ],
} as const satisfies Record<StorageKind, ReadonlyArray<number>>;
/** The same, for scripts in which a turn fails, so that messages are kept behind one that stopped. */
const PAST_FAILING = {
  none: [],
  swap: [
    53000000069,
    53700000156,
    31,
    356,
    472,
    1875,
    // A host dies as its turn has failed, with a message kept behind that.
    2207,
    2213,
    2509,
    // Another host reads on record that the turn of its message failed.
    71300000168,
    // A host has the message again in a wake that waits, as its turn fails and is replaced.
    70309,
    // A steer that a failed turn had taken goes with an interrupt at the host that was sent both.
    45000000509,
    60779,
    // A message joins a delivery that then opens a turn without it.
    9107395,
    9208697,
    // An interrupt found the turn it was sent for on record with a message more.
    9307054,
    // An interrupt came again after a message that had begun its turn anew.
    9207025,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9650798,
    9610609,
    9610650,
    9610861,
    9610939,
    9637846,
    9637857,
    53000002798,
    97015356,
  ],
  swapGuarded: [
    // An interrupt comes again to a host that a wake has its turn in.
    9638934,
    126,
    356,
    472,
    1875,
    2509,
    71200000106,
    71300000168,
    // An interrupt replaces a parked turn that had taken a steer, and goes on with its input.
    70595,
    80092,
    // An interrupt ends a wake that waits, which a message of the replaced turn came to.
    43100001692,
    420,
    // A message joins a delivery that then opens a turn without it.
    9107395,
    9208697,
    // A message that nothing here has any more: whoever sent it here is told all the same.
    9650670,
    9710217,
    9650798,
    9638683,
    53100000450,
    53100000644,
    53100002647,
    // A message goes behind the turn of an interrupt that came again, and that turn cannot begin.
    64100002695,
  ],
} as const satisfies Record<StorageKind, ReadonlyArray<number>>;

/**
 * Everything needed to look into a failure: the shortest script that still fails, and its trace.
 * When it fails no more, what was `seen` of it the first time.
 */
async function report(script: Script, seen: Pick<Outcome, 'problems' | 'trace'>): Promise<string> {
  const smallest = await shrink(script);
  const again = await play(smallest);
  const { problems, trace } = again.problems.length > 0 ? again : seen;
  return [
    `seed ${script.seed} on '${script.storage}': ${problems.join('; ')}`,
    JSON.stringify(smallest.steps),
    ...trace,
  ].join('\n');
}

/** A stuck turn, a message for the thread, and `gap` storage operations later the turn's end on another host. */
function abandonedAfter(gap: number, seed: number): Script {
  const from = {
    host: 0,
    mode: 'next-turn',
  } as const;
  return {
    seed,
    storage: 'swap',
    graceMs: 0,
    // It keeps the message once the other host is done with the turn.
    slowHost: 0,
    steps: [
      {
        ...from,
        kind: 'send',
        asks: true,
        after: 0,
      },
      {
        kind: 'stick',
        after: 200,
      },
      {
        ...from,
        kind: 'send',
        asks: false,
        after: 0,
      },
      {
        ...from,
        host: 1,
        kind: 'settle',
        withText: false,
        action: 'abandon',
        after: gap,
      },
    ],
  };
}

/** An interrupt comes `gap` after a stuck turn is abandoned, as the messages kept behind that open. */
function interruptedAfter(gap: number, seed: number, storage: StorageKind): Script {
  const from = {
    host: 1,
    mode: 'next-turn',
    asks: false,
  } as const;
  const { steps, ...script } = abandonedAfter(31, seed);
  const [asked, stick, waiting, settle] = steps;
  assert(asked && stick && waiting && settle);
  const kept = {
    ...waiting,
    ...from,
  };
  return {
    ...script,
    storage,
    slowHost: undefined,
    steps: [
      asked,
      stick,
      kept,
      kept,
      kept,
      settle,
      {
        ...from,
        kind: 'send',
        mode: 'interrupt',
        after: gap,
      },
      {
        ...from,
        kind: 'send',
        host: 0,
        after: 60,
      },
    ],
  };
}

/** What the trace of `lostAfter` shows of its interrupt. */
const INTERRUPTS = {
  runs: /A0: turn none -> \w+\(say-0\).*A0: turn \w+\(say-0\) -> none.*none -> \w+\(ask-1\)/s,
  refused: /A0: say-0 refused.*none -> \w+\(ask-1\)/s,
} as const;

/**
 * An interrupt that is over, one way or the other, on the first host. A turn then parks on the
 * second, which dies, and the message comes again to a third. The first loses the turn.
 */
function lostAfter(state: keyof typeof INTERRUPTS, storage: StorageKind): Script {
  const interrupt = {
    host: 0,
    mode: 'interrupt',
    after: 0,
  } as const;
  return {
    seed: 1,
    storage,
    graceMs: 0,
    steps: [
      state === 'runs'
        ? {
            ...interrupt,
            kind: 'send',
            asks: false,
          }
        : {
            // Refused, as no turn is stuck.
            ...interrupt,
            kind: 'settle',
            action: 'abandon',
            withText: true,
          },
      {
        kind: 'send',
        host: 1,
        mode: 'next-turn',
        asks: true,
        after: 200,
      },
      {
        kind: 'kill',
        host: 1,
        lands: false,
        after: 200,
      },
      {
        kind: 'redeliver',
        host: 1,
        which: 0,
        after: 0,
      },
      {
        // The third host has taken the message by then, and waits for the lease of the dead one.
        kind: 'lose',
        host: 0,
        after: 10,
      },
    ],
  };
}

/**
 * A turn fails, is given up, and begins again with its message on a third host, which parks it and
 * dies. The message comes again to a fourth, and the first loses the turn. The interrupt that had
 * given the turn up is over by then.
 */
function lostOnceBegunAgain(storage: StorageKind): Script {
  const first = {
    kind: 'kill',
    lands: true,
    after: 60,
  } as const;
  return {
    seed: 1,
    storage,
    graceMs: 0,
    failsAt: 1,
    steps: [
      {
        kind: 'send',
        host: 0,
        mode: 'next-turn',
        asks: true,
        after: 0,
      },
      {
        ...first,
        host: 0,
      },
      {
        kind: 'send',
        host: 1,
        mode: 'interrupt',
        asks: false,
        after: 3,
      },
      {
        ...first,
        host: 1,
        after: 1,
      },
      {
        kind: 'redeliver',
        host: 1,
        which: 0,
        after: 4,
      },
      {
        ...first,
        host: 1,
        after: 200,
      },
      {
        // It waits for the lease of the dead one.
        kind: 'redeliver',
        host: 1,
        which: 0,
        after: 0,
      },
      {
        kind: 'lose',
        host: 0,
        after: 10,
      },
    ],
  };
}

/** What comes after the first host of `lostBefore` lost the turn, in its trace. */
const ENDINGS = {
  dies: /A1: turn \w+\(ask-0 parked\) -> none.*A1: dies/s,
  other: /A1: turn \w+\(ask-0 parked\) -> none.*?turn none -> \w+\(say-2\)/s,
} as const;

/**
 * An interrupt waits on the first host for the turn of the second, which began too late to be
 * marked. The second parks and dies, and the message comes again to a third. The first loses the
 * turn, and its interrupt does not replace it: the host dies, or another turn is next.
 */
function lostBefore(ending: keyof typeof ENDINGS, storage: StorageKind): Script {
  const next = {
    mode: 'next-turn',
    after: 0,
  } as const;
  const first = {
    host: 0,
    lands: false,
  } as const;
  return {
    seed: 1,
    storage,
    graceMs: 0,
    steps: [
      {
        ...next,
        kind: 'send',
        host: 1,
        asks: true,
      },
      {
        kind: 'send',
        host: 0,
        mode: 'interrupt',
        asks: false,
        after: 10,
      },
      {
        ...first,
        kind: 'kill',
        host: 1,
        after: 0,
        onceRested: true,
      },
      {
        kind: 'redeliver',
        host: 1,
        which: 0,
        after: 0,
      },
      {
        kind: 'lose',
        host: 0,
        after: 10,
      },
      ending === 'dies'
        ? {
            ...first,
            kind: 'kill',
            after: 0,
          }
        : {
            ...next,
            kind: 'send',
            host: 1,
            asks: false,
          },
    ],
  };
}

/**
 * A steer left behind with no turn, by a host that dies `gap` operations into taking it up. It
 * comes again to the next host, which can still be waiting for the dead one's lease.
 */
function sentAgainAfter(gap: number, seed: number): Script {
  const wake = {
    kind: 'wake',
    host: 1,
    routine: false,
  } as const;
  const { steps, ...script } = abandonedAfter(60, seed);
  return {
    ...script,
    storage: 'swapGuarded',
    slowHost: undefined,
    steps: [
      ...steps.map((step) => ({
        ...step,
        ...(step.kind === 'send' && !step.asks
          ? {
              mode: seed % 2 === 0 ? ('next-item' as const) : ('between-rounds' as const),
              asks: seed % 4 < 2,
            }
          : {}),
        ...(step.kind === 'settle'
          ? {
              host: 0,
            }
          : {}),
      })),
      {
        kind: 'kill',
        host: 0,
        lands: true,
        after: gap,
      },
      {
        ...wake,
        after: 0,
      },
      {
        kind: 'redeliver',
        host: 1,
        // The last one sent.
        which: 0.9,
        after: 20,
      },
      {
        ...wake,
        after: 200,
      },
    ],
  };
}

// A runner timeout leaves play() using global virtual timers while the next test
// starts. Give bounded groups their own deadlines, including the regression seeds.
const BATCH_SIZE = 50;

async function runBatch(
  {
    start,
    end,
  }: {
    start: number;
    end: number;
  },
  scriptAt: (index: number) => Script,
  observe?: (outcome: Outcome) => void,
): Promise<void> {
  // Bun can finish a timed-out test while play() still owns the clock. Let the
  // current script restore it, and don't start another script after timeout.
  let stopped = false;
  let current: Promise<Outcome> | Promise<string> | undefined;
  onTestFinished(async () => {
    stopped = true;
    await current;
  });
  for (let i = start; i < end && !stopped; i++) {
    const script = scriptAt(i);
    current = play(script);
    const outcome = await current;
    observe?.(outcome);
    if (!stopped && outcome.problems.length > 0) {
      current = report(script, outcome);
      expect(await current).toBe('');
    }
  }
}

describe('a thread that hosts share', () => {
  for (const { what, past, from } of [
    {
      what: 'keeps every message and every decided turn',
      past: PAST,
      from: scriptOf,
    },
    {
      what: 'runs each turn with the options of its own messages',
      past: PAST_VARIED,
      from: variedScriptOf,
    },
    {
      what: 'has a decision about a graph or a call count until the turn next rests',
      past: PAST_GRAPH,
      from: graphScriptOf,
    },
    {
      what: 'wakes what is kept behind a turn that failed',
      past: PAST_FAILING,
      from: failingScriptOf,
    },
  ]) {
    for (const storage of [
      'none',
      'swap',
      'swapGuarded',
    ] satisfies StorageKind[]) {
      const seeds = past[storage];
      for (let start = 0; start < seeds.length + RUNS; start += BATCH_SIZE) {
        const end = Math.min(start + BATCH_SIZE, seeds.length + RUNS);
        it(`${what} (storage: ${storage}, scripts ${start + 1}–${end})`, async () => {
          await runBatch(
            {
              start,
              end,
            },
            (i) => {
              const seed = seeds[i];
              return seed === undefined
                ? reasoning(from(FROM + i - seeds.length, storage))
                : from(seed, storage);
            },
          );
        }, 2e4);
      }
    }
  }

  it.each([
    // It waits to steer its own turn, and the thread keeps another copy of it.
    {
      what: 'hears a message sent again once more, and not twice',
      from: variedScriptOf,
      storage: 'swapGuarded',
      seed: 114270000239,
    },
    // The turn here had it from the thread, and failed.
    {
      what: 'tells of a message that came again to a turn that had it',
      from: failingScriptOf,
      storage: 'swapGuarded',
      seed: 114390000259,
    },
    // Another host died in a turn that it began after the interrupt.
    {
      what: 'has a kept message go ahead of the interrupt that ended its opening, whatever turn came since',
      from: keptAgainScriptOf,
      storage: 'swap',
      seed: 117080002411,
    },
    // The turn that came since has the interrupt itself, which was sent to both hosts.
    ...[
      118056000342,
      118062000297,
    ].map((seed) => ({
      what: `leaves the turn that another host began with the same interrupt (${seed})`,
      from: keptAgainScriptOf,
      storage: 'swapGuarded' as const,
      seed,
    })),
    {
      what: 'leaves the turn that another host began with the same interrupt and a kept message',
      from: keptAgainScriptOf,
      storage: 'swap',
      seed: 118005000298,
    },
    // Given up, the turn began again with its message, and another interrupt ended it.
    {
      what: 'tells whoever sent a message that began a given-up turn again',
      from: failingScriptOf,
      storage: 'swap',
      seed: 119060000048,
    },
    // The host that was sent the interrupt died, and another ends the turn that it gave up.
    {
      what: 'tells whoever sent a copy that went with a turn which another host had given up',
      from: variedScriptOf,
      storage: 'swapGuarded',
      seed: 120112000568,
    },
    {
      what: 'runs a steer once more that storage took after the interrupt',
      from: variedScriptOf,
      storage: 'swapGuarded',
      seed: 119104000475,
    },
    {
      what: 'has a kept message go ahead of all that was sent after it, also to another host',
      from: graphScriptOf,
      storage: 'swapGuarded',
      seed: 119110000066,
    },
    {
      what: 'has it go ahead of what another host kept behind such a message',
      from: variedScriptOf,
      storage: 'swap',
      seed: 121000000323,
    },
    // A steer ended the round behind its reasoning, and was dropped as the turn went on elsewhere.
    {
      what: 'keeps no reasoning of a round that a steer ended when the steer is dropped',
      from: variedScriptOf,
      storage: 'swap',
      seed: 130323000190,
    },
    // A wake takes the turn off the record that an interrupt gave up, and the copy waits here.
    {
      what: 'tells nobody that a message has no answer which was sent again and still runs',
      from: scriptOf,
      storage: 'swapGuarded',
      seed: 772086,
    },
    // Another host ran it once more, as the thread had kept it: this one has its own copy.
    ...(
      [
        'swap',
        'swapGuarded',
      ] as const
    ).map((storage) => ({
      what: `runs a steer that is sent again elsewhere once more, and not on each host (${storage})`,
      from: variedScriptOf,
      storage,
      seed: 130310000009,
    })),
    // The turn that had `ask-0` is replaced: as it is kept again, it was sent after `ask-3`.
    ...(
      [
        'swap',
        'swapGuarded',
      ] as const
    ).map((storage) => ({
      what: `leaves what was sent again after its turn behind a message sent before that (${storage})`,
      from: graphScriptOf,
      storage,
      seed: 810343,
    })),
    // Another host's turn has all that was about to open here as the interrupt came.
    {
      what: 'has an interrupt replace the turn whose opening it stopped here, on another host too',
      from: failingScriptOf,
      storage: 'swap',
      seed: 118038000244,
    },
  ] as const)('$what', async ({ from, storage, seed }) => {
    const script = reasoning(from(seed, storage));
    const { problems, trace } = await play(script);
    const says = SAID[seed];
    if (says) {
      expect(trace.filter((line) => line.includes(says))).toHaveLength(2);
    }
    expect(
      problems.length > 0
        ? await report(script, {
            problems,
            trace,
          })
        : '',
    ).toBe('');
  });

  for (let start = FROM; start < FROM + RUNS; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, FROM + RUNS);
    it.each([
      'swap',
      'swapGuarded',
    ] as const)(`goes on with what a cut turn had finished, on %s, seeds ${start}–${end - 1}`, async (storage) => {
      await runBatch(
        {
          start,
          end,
        },
        (seed) => reasoning(cutScriptOf(seed, storage)),
      );
    }, 2e4);
  }

  const keptSeeds = [
    // The first one kept comes again just after the interrupt.
    98800436,
    98811499,
    // An interrupt ends the opening of another one, with what that had ended.
    118200000234,
    // A steer waited here as a turn began, which heard it, got stuck and was restarted.
    150000032002,
    ...Array.from(
      {
        length: 200,
      },
      (_, at) => at + 1,
    ),
  ];
  for (let start = 0; start < keptSeeds.length; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, keptSeeds.length);
    it.each([
      'swap',
      'swapGuarded',
    ] as const)(`has a kept message that comes again go ahead of an interrupt, on %s, scripts ${start + 1}–${end}`, async (storage) => {
      await runBatch(
        {
          start,
          end,
        },
        (i) => keptAgainScriptOf(keptSeeds[i]!, storage),
      );
    }, 2e4);
  }

  for (let start = 1; start <= 300; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, 301);
    const range = `seeds ${start}–${end - 1}`;
    const stores = [
      'none',
      'swap',
      'swapGuarded',
    ] satisfies StorageKind[];
    it.each(
      stores,
    )(`keeps each result with its call when all calls have one id, on %s, ${range}`, async (storage) => {
      await runBatch(
        {
          start,
          end,
        },
        (seed) => ({
          ...scriptOf(seed, storage),
          repeatsIds: true,
        }),
      );
    }, 2e4);

    it.each(
      stores,
    )(`loses nothing when a model request times out, on %s, ${range}`, async (storage) => {
      let failed = 0;
      await runBatch(
        {
          start,
          end,
        },
        (seed) => ({
          ...scriptOf(seed, storage),
          hangsAt: 1 + (seed % 5),
        }),
        ({ trace }) => {
          failed += trace.some((line) => line.includes(' stopped)')) ? 1 : 0;
        },
      );
      // The others were interrupted, or their host died, before the request could time out.
      expect(failed).toBeGreaterThan((end - start) / 3);
    }, 2e4);
  }

  for (let start = 1; start <= 200; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, 201);
    const range = `seeds ${start}–${end - 1}`;
    it(`leaves no message behind that comes just before another host abandons its turn, ${range}`, async () => {
      await runBatch(
        {
          start,
          end,
        },
        (seed) => abandonedAfter(seed % 20, seed),
      );
    }, 2e4);

    it.each([
      'swap',
      'swapGuarded',
    ] as const)(`puts what the thread kept ahead of the interrupt that ends its opening, on %s, ${range}`, async (storage) => {
      await runBatch(
        {
          start,
          end,
        },
        (seed) => interruptedAfter(seed % 20, seed, storage),
      );
    }, 2e4);

    it(`takes a kept steer once when it comes again before its turn is on record, ${range}`, async () => {
      await runBatch(
        {
          start,
          end,
        },
        (seed) => sentAgainAfter(seed % 41, seed),
      );
    }, 2e4);

    it(`runs a message that comes again while the copy a host starts of another one runs nothing, ${range}`, async () => {
      // In the seed's own order the message is safe by luck: it is lost in others only.
      const script = scriptOf(9800002557, 'swapGuarded');
      await runBatch(
        {
          start,
          end,
        },
        (seed) => ({
          ...script,
          seed,
        }),
      );
    }, 2e4);
  }

  it.each([
    'swap',
    'swapGuarded',
  ] as const)('reports a lost message that began a given-up turn again, on %s', async (storage) => {
    const { problems, trace } = await play(lostOnceBegunAgain(storage));
    expect(trace.join('\n')).toMatch(
      /ask-0 stopped.*B1: sends interrupt.*B1: dies.*B2: is sent ask-0 again.*ask-0 parked.*B3: is sent ask-0 again.*A\d+: loses the turn of ask-0/s,
    );
    expect(problems).toEqual([
      expect.stringMatching(/^ask-0 \(next-turn, .*\) was lost$/),
    ]);
  });

  for (const storage of [
    'swap',
    'swapGuarded',
  ] satisfies StorageKind[]) {
    it.each([
      {
        interrupt: 'has run',
        state: 'runs',
      },
      {
        interrupt: 'was refused',
        state: 'refused',
      },
    ] as const)(`reports a lost message, though its host was sent an interrupt before that $interrupt (storage: ${storage})`, async ({
      state,
    }) => {
      const { problems, trace } = await play(lostAfter(state, storage));
      const lines = trace.join('\n');
      // The interrupt is over before the turn that is lost begins, which the third host is sent.
      expect(lines).toMatch(INTERRUPTS[state]);
      expect(lines).toMatch(
        /\(ask-1 parked\).*B\d+: is sent ask-1 again.*A0: loses the turn of ask-1/s,
      );
      expect(problems).toEqual([
        expect.stringMatching(/^ask-1 \(next-turn, .*\) was lost$/),
      ]);
    });
  }

  it.each(
    (
      [
        'swap',
        'swapGuarded',
      ] as const
    ).flatMap((storage) =>
      (
        [
          'dies',
          'other',
        ] as const
      ).map((ending) => ({
        storage,
        ending,
      })),
    ),
  )('reports a lost message, though its host has an interrupt that never replaces the turn ($ending, storage: $storage)', async ({
    storage,
    ending,
  }) => {
    const { problems, trace } = await play(lostBefore(ending, storage));
    const lines = trace.join('\n');
    expect(lines).toMatch(
      /A1: sends interrupt.*turn none -> \w+\(ask-0\).*\(ask-0 parked\).*B\d+: is sent ask-0 again.*A1: loses the turn of ask-0/s,
    );
    expect(lines).toMatch(ENDINGS[ending]);
    expect(problems).toEqual([
      expect.stringMatching(/^ask-0 \(next-turn, .*\) was lost$/),
    ]);
  });

  it('answers only the calls that a person can still answer', () => {
    const calls = {
      open: {},
      // Its host died before it deleted the record: `pending()` does not list it, and the harness
      // refuses an answer, which would have the driver ask again for ever.
      closed: {
        closed: true,
      },
      answered: {
        resolution: {
          action: 'allow',
        },
      },
      spent: {
        spent: true,
      },
    };
    const open = Object.entries(calls).filter(([, call]) => isOpen(call));
    expect(open.map(([name]) => name)).toEqual([
      'open',
    ]);
  });

  it('plays a seed the same way each time', async () => {
    const script = scriptOf(7, 'swapGuarded');
    const kinds = (trace: ReadonlyArray<string>): string[] =>
      // Execution ids are random.
      trace.map((line) => line.replace(/[0-9a-f]{4}\(/g, '('));
    expect(kinds((await play(script)).trace)).toEqual(kinds((await play(script)).trace));
  });
});
