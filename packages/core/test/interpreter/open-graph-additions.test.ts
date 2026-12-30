// Paths added to an open graph while it runs, waits or is parked, and how it ends.
// See specs/03-control-flow § Adding Paths.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { DecisionItem, PathsItem, WorkflowDocument, WorkflowNode } from '@noetic-tools/types';
import { frameworkCast, WorkflowDocumentSchema } from '@noetic-tools/types';
import { z } from 'zod';
import { tool } from '../../src/builders/tool-builder';
import { tryParseWorkflow } from '../../src/builders/workflow-document-check';
import { workflow } from '../../src/builders/workflow-step';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep } from '../_helpers';
import {
  adding,
  begin,
  beginTool,
  CLOSE,
  check,
  complete,
  dropping,
  host,
  mortal,
  openDocument,
  outside,
  parks,
  reaches,
  refusal,
  resultText,
  started,
  statuses,
  swapStorage,
  THREAD,
} from './_open-graph-fixtures';
import { eventually, gate } from './_path-fixtures';

const isOver = async (harness: ReturnType<typeof host>): Promise<boolean> =>
  (await harness.getStoredThread('t'))?.turn === undefined;

describe('adding paths to an open graph', () => {
  it('starts with no paths, parks, takes paths, and ends once it is closed', async () => {
    const world = outside();
    const harness = await started(host(swapStorage(), world));
    expect((await harness.getStoredThread('t'))?.turn?.parked).toEqual({});

    expect(
      await harness.execute(
        adding(
          'k1',
          check('a'),
          begin('s', [
            'a',
          ]),
        ),
        THREAD,
      ),
    ).toEqual({
      status: 'applied',
    });
    await reaches(harness, 'a:held s:blocked');
    await harness.execute(complete('a', 'by hand'), THREAD);
    await reaches(harness, 'a:done s:done');
    expect(world.log).toEqual([
      'a',
      's<{"a":"by hand"}',
    ]);
    // Every path has ended, and still it waits for more.
    await parks(harness);

    expect(await refusal(harness, CLOSE)).toBe('applied');
    await eventually(() => isOver(harness));
    expect(JSON.parse(await resultText(harness))).toEqual([
      {
        stepId: 'a',
        status: 'fulfilled',
        value: 'by hand',
      },
      {
        stepId: 's',
        status: 'fulfilled',
        value: 'began s',
      },
    ]);
    await harness.close();
  });

  it('takes an addition while a path runs, without waiting for it', async () => {
    const world = outside();
    const slow = gate();
    world.gates.set('slow', slow.promise);
    world.finished.add('slow');
    const harness = host(swapStorage(), world, {
      document: openDocument([
        check('slow'),
      ]),
    });
    await harness.execute('go', THREAD);
    await eventually(() => world.log.includes('slow'));
    expect(await refusal(harness, adding('k', begin('s')))).toBe('applied');
    await eventually(() => world.log.includes('s'));
    await reaches(harness, 'slow:running s:done');
    slow.open();
    await reaches(harness, 'slow:done s:done');
    await harness.close();
  });

  it('takes additions one after another at rest, while the first runs, without waiting for it', async () => {
    const world = outside();
    const slow = gate();
    world.gates.set('slow', slow.promise);
    world.finished.add('slow');
    const harness = await started(host(swapStorage(), world));
    const both = Promise.all([
      refusal(harness, adding('k1', check('slow'))),
      refusal(harness, adding('k1', check('slow'))),
      refusal(harness, adding('k2', begin('s'))),
    ]);
    expect(
      await Promise.race([
        both,
        sleep(2e3).then(() => 'waits'),
      ]),
    ).toEqual([
      'applied',
      'duplicate',
      'applied',
    ]);
    await reaches(harness, 'slow:running s:done');
    slow.open();
    await reaches(harness, 'slow:done s:done');
    await harness.close();
  });

  it('counts paths that finished before as satisfied, and gives their output', async () => {
    const world = outside();
    world.finished.add('a');
    const storage = swapStorage();
    const first = await started(
      host(storage, world, {
        document: openDocument([
          check('a'),
        ]),
      }),
    );
    await first.close();
    const second = host(storage, world, {
      document: openDocument([
        check('a'),
      ]),
    });
    expect(
      await refusal(
        second,
        adding(
          'k',
          begin('s', [
            'a',
          ]),
        ),
      ),
    ).toBe('applied');
    await reaches(second, 'a:done s:done');
    expect(world.log).toEqual([
      'a',
      's<{"a":"a is done"}',
    ]);
    await second.close();
  });

  it('may depend on a held path, and on one added after it in the same item', async () => {
    const world = outside();
    const harness = await started(
      host(swapStorage(), world, {
        document: openDocument([
          check('a'),
        ]),
      }),
    );
    await harness.execute(
      adding(
        'k',
        begin('s', [
          'b',
          'a',
        ]),
        begin('b'),
      ),
      THREAD,
    );
    await reaches(harness, 'a:held s:blocked b:done');
    await harness.execute(complete('a', 1), THREAD);
    await reaches(harness, 'a:done s:done b:done');
    expect(world.log.at(-1)).toBe('s<{"b":"began b","a":1}');
    await harness.close();
  });

  it('keeps added paths over a restart, and runs no finished one again', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.execute(adding('k', begin('s'), check('a')), THREAD);
    await reaches(first, 's:done a:held');
    await parks(first);
    await first.close();

    world.finished.add('a');
    const second = host(storage, world);
    expect(await statuses(second)).toBe('s:done a:held');
    await second.execute(
      {
        type: 'noetic:decision',
        callId: 'a',
        action: 'allow',
      },
      THREAD,
    );
    await reaches(second, 's:done a:done');
    await refusal(second, CLOSE);
    await eventually(() => isOver(second));
    expect(world.log).toEqual([
      's',
      'a',
      'a',
    ]);
    expect(JSON.parse(await resultText(second))).toMatchObject([
      {
        value: 'began s',
      },
      {
        value: 'a is done',
      },
    ]);
    await second.close();
  });

  it('holds an added path whose tool a later release no longer has', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.execute(adding('k', check('a')), THREAD);
    await parks(first);
    await first.close();
    const second = host(storage, world, {
      tools: [],
    });
    await second.wake(THREAD);
    await reaches(second, 'a:held');
    await second.close();
  });

  it('keeps a finished path finished in a release that can no longer make its step', async () => {
    const world = outside();
    const storage = swapStorage();
    const keyed: WorkflowNode = {
      ...begin('b'),
      replayKey: true,
    };
    const first = await started(host(storage, world));
    await first.execute(adding('k', begin('a'), keyed, check('c')), THREAD);
    await reaches(first, 'a:done b:done c:held');
    await parks(first);
    await first.close();

    const second = host(storage, world, {
      tools: [],
    });
    await second.wake(THREAD);
    await refusal(second, CLOSE);
    await second.execute(complete('c', 'x'), THREAD);
    await eventually(() => isOver(second));
    expect(JSON.parse(await resultText(second))).toMatchObject([
      {
        stepId: 'a',
        value: 'began a',
      },
      {
        stepId: 'b',
        value: 'began b',
      },
      {
        stepId: 'c',
      },
    ]);
    expect(world.log).toEqual([
      'a',
      'b',
      'c',
    ]);
    await second.close();
  });

  it('goes on in a release that no longer declares a path that an added one depends on', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(
      host(storage, world, {
        document: openDocument([
          {
            ...begin('base'),
            replayKey: true,
          },
          check('held'),
        ]),
      }),
    );
    await first.execute(
      adding(
        'k',
        begin('t', [
          'base',
        ]),
        begin('u', [
          'held',
        ]),
      ),
      THREAD,
    );
    await reaches(first, 'base:done held:held t:done u:blocked');
    await parks(first);
    await first.close();

    // Without its tool, what the turn started on cannot be built again.
    const later = {
      tools: [
        beginTool(world),
      ],
    };
    const second = host(storage, world, later);
    expect(await refusal(second, adding('k2', begin('n')))).toBe('applied');
    await reaches(second, 'base:done held:held t:done u:blocked n:done');
    await refusal(second, CLOSE);
    await second.execute(complete('held', 'x'), THREAD);
    await eventually(() => isOver(second));
    expect(
      JSON.parse(await resultText(second)).map(({ stepId }: { stepId: string }) => stepId),
    ).toEqual(
      expect.arrayContaining([
        'base',
        'held',
        't',
        'u',
        'n',
      ]),
    );
    expect(world.log).toEqual([
      'base',
      'held',
      't<{"base":"began base"}',
      'n',
      'u<{"held":"x"}',
    ]);
    await second.close();
  });

  it('closes a graph whose held path still waits, and ends when that is settled', async () => {
    const world = outside();
    const harness = await started(host(swapStorage(), world));
    await harness.execute(adding('k', check('a')), THREAD);
    await reaches(harness, 'a:held');
    expect(await refusal(harness, CLOSE)).toBe('applied');
    expect(await refusal(harness, CLOSE)).toBe('duplicate');
    expect(await refusal(harness, adding('late', begin('s')))).toStartWith('closed:');
    // The same addition again is still a repeat of one that was taken.
    expect(await refusal(harness, adding('k', check('a')))).toBe('duplicate');
    await sleep(60);
    expect(await isOver(harness)).toBe(false);
    await harness.execute(complete('a', 'x'), THREAD);
    await eventually(() => isOver(harness));
    expect(await refusal(harness, adding('k', check('a')))).toStartWith('not_open:');
    await harness.close();
  });

  it('can be closed without a path ever being added', async () => {
    const harness = await started(host(swapStorage(), outside()));
    await refusal(harness, CLOSE);
    await eventually(() => isOver(harness));
    expect(await resultText(harness)).toBe('[]');
    await harness.close();
  });

  it('ends an idle graph when its turn is aborted', async () => {
    const harness = host(swapStorage(), outside(), {
      document: openDocument([
        begin('s'),
      ]),
    });
    await harness.execute('go', THREAD);
    await reaches(harness, 's:done');
    await harness.abort(THREAD);
    await harness.getAgentResponse(THREAD).catch(() => undefined);
    expect(await refusal(harness, adding('k', begin('x')))).toStartWith('not_open:');
    await harness.close();
  });

  it('works without storage', async () => {
    const world = outside();
    const harness = new AgentHarness({
      name: 'memory',
      params: {},
      agentGraph: workflow({
        id: 'flow',
        document: openDocument(
          [
            {
              kind: 'compute',
              id: 'c',
              expr: '1 + 1',
            },
          ],
          {},
        ),
      }),
    });
    await harness.execute('go', THREAD);
    const more: WorkflowNode = {
      kind: 'compute',
      id: 'd',
      expr: '$steps.c + 1',
      dependsOn: [
        'c',
      ],
    };
    await eventually(async () => (await refusal(harness, adding('k', more))) !== 'x');
    await eventually(async () => (await refusal(harness, adding('k', more))) === 'duplicate');
    await refusal(harness, CLOSE);
    expect(JSON.parse(await resultText(harness))).toMatchObject([
      {
        value: 2,
      },
      {
        value: 3,
      },
    ]);
    expect(world.log).toEqual([]);
    await harness.close();
  });
});

describe('the key of an addition', () => {
  it('makes a repeat a duplicate, also in another process, and refuses other content', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    expect(await refusal(first, adding('k', begin('s')))).toBe('applied');
    expect(await refusal(first, adding('k', begin('s')))).toBe('duplicate');
    await reaches(first, 's:done');
    await parks(first);
    await first.close();

    const second = host(storage, world);
    const { id, kind, ...rest } = begin('s');
    // The same JSON with its fields in another order is the same content.
    expect(
      await refusal(
        second,
        adding(
          'k',
          frameworkCast<WorkflowNode>({
            ...rest,
            kind,
            id,
          }),
        ),
      ),
    ).toBe('duplicate');
    expect(await refusal(second, adding('k', begin('other')))).toStartWith('key_reused:');
    expect(await statuses(second)).toBe('s:done');
    expect(world.log).toEqual([
      's',
    ]);
    await second.close();
  });
});

describe('what an addition may hold', () => {
  const refusals: Array<
    [
      string,
      WorkflowNode[],
      RegExp,
    ]
  > = [
    [
      'an id the graph has',
      [
        begin('a'),
      ],
      /^id_used: .*'a'/,
    ],
    [
      'an id twice',
      [
        begin('x'),
        begin('x'),
      ],
      /^invalid: .*'x'/,
    ],
    [
      'an unknown dependency',
      [
        begin('x', [
          'nope',
        ]),
      ],
      /^invalid: .*'nope'/,
    ],
    [
      'a path that depends on itself',
      [
        begin('x', [
          'x',
        ]),
      ],
      /^invalid: .*itself/,
    ],
    [
      'a cycle',
      [
        begin('x', [
          'y',
        ]),
        begin('y', [
          'x',
        ]),
      ],
      /^invalid: .*cycle/,
    ],
    [
      'a tool the document was not given',
      [
        {
          kind: 'invokeTool',
          id: 'x',
          toolName: 'rm',
        },
      ],
      /^invalid: .*'rm'/,
    ],
    [
      'a connection the document does not declare',
      [
        {
          kind: 'call',
          id: 'x',
          connection: 'db',
          op: 'read',
        },
      ],
      /^invalid: .*'db'/,
    ],
    [
      'a harness param that is not there',
      [
        {
          kind: 'invokeTool',
          id: 'x',
          toolName: 'begin',
          fromParams: {
            args: 'secret',
          },
        },
      ],
      /^invalid: .*'secret'/,
    ],
    [
      'an expression that does not parse, also deep in it',
      [
        {
          kind: 'subflow',
          id: 'x',
          document: {
            version: 1,
            root: {
              kind: 'compute',
              id: 'y',
              expr: '1 +',
            },
          },
        },
      ],
      /^invalid: /,
    ],
    [
      'a graph that takes additions itself',
      [
        {
          ...openDocument().root,
          id: 'x',
        },
      ],
      /^invalid: /,
    ],
    [
      'a subflow that names no workflow',
      [
        {
          kind: 'subflow',
          id: 'x',
          ref: 'nope',
        },
      ],
      /^invalid: .*'nope'/,
    ],
    [
      'a subflow around a tool the document was not given',
      [
        {
          kind: 'subflow',
          id: 'x',
          document: {
            version: 1,
            root: {
              kind: 'invokeTool',
              id: 'y',
              toolName: 'rm',
            },
          },
        },
      ],
      /^invalid: .*'rm'/,
    ],
    [
      'a template around a tool the document was not given',
      [
        {
          kind: 'inParallel',
          id: 'x',
          mode: 'all',
          each: {
            kind: 'invokeTool',
            id: 'y',
            toolName: 'rm',
          },
        },
      ],
      /^invalid: .*'rm'/,
    ],
    [
      'a node of an unknown kind',
      [
        frameworkCast<WorkflowNode>({
          kind: 'nope',
          id: 'x',
        }),
      ],
      /^invalid: /,
    ],
  ];
  for (const [name, nodes, reason] of refusals) {
    it(`is not ${name}, and nothing of it is added`, async () => {
      const world = outside();
      const harness = await started(
        host(swapStorage(), world, {
          document: openDocument([
            check('a'),
          ]),
        }),
      );
      expect(await refusal(harness, adding('k', begin('fine'), ...nodes))).toMatch(reason);
      expect(await statuses(harness)).toBe('a:held');
      // The key is still free.
      expect(await refusal(harness, adding('k', begin('fine')))).toBe('applied');
      await harness.close();
    });
  }

  it('changes nothing for an id that storage has no key for, and takes any key', async () => {
    const world = outside();
    const storage = swapStorage();
    // As a file system does, which takes names up to a length.
    const checked = <T>(key: string, write: () => Promise<T>): Promise<T> =>
      encodeURIComponent(key).length > 240
        ? Promise.reject(new Error('the name is too long'))
        : write();
    const harness = await started(
      host(
        {
          ...storage,
          set: (key, value) => checked(key, () => storage.set(key, value)),
          swap: (key, prev, next) =>
            checked(key, async () => (await storage.swap?.(key, prev, next)) ?? false),
        },
        world,
      ),
    );
    for (const id of [
      'x'.repeat(200),
      '\ud800',
    ]) {
      expect(await refusal(harness, adding('k', begin('ok'), begin(id)))).toStartWith('invalid:');
    }
    expect(await statuses(harness)).toBe('');
    const key = '鍵'.repeat(200);
    expect(await refusal(harness, adding(key, begin('ok')))).toBe('applied');
    expect(await refusal(harness, adding(key, begin('ok')))).toBe('duplicate');
    await reaches(harness, 'ok:done');
    await harness.close();
  });

  it('is not refused as invalid when storage fails', async () => {
    const world = outside();
    const storage = swapStorage();
    let failures = 0;
    const harness = await started(
      host(
        {
          ...storage,
          set: (key, value) => {
            if (failures > 0) {
              failures -= 1;
              return Promise.reject(new Error('connection reset'));
            }
            return storage.set(key, value);
          },
        },
        world,
      ),
    );
    failures = 1;
    expect(await refusal(harness, adding('k1', begin('a')))).toBe('applied');
    await reaches(harness, 'a:done');
    await parks(harness);
    failures = 2;
    await expect(harness.execute(adding('k2', begin('b')), THREAD)).rejects.toThrow(
      'connection reset',
    );
    expect(await statuses(harness)).toBe('a:done');
    expect(await refusal(harness, adding('k2', begin('b')))).toBe('applied');
    await harness.close();
  });

  it('is refused for a thread with no turn, and a parallel that is not open', async () => {
    const world = outside();
    const harness = host(swapStorage(), world);
    expect(await refusal(harness, adding('k', begin('s')))).toStartWith('not_open:');
    await started(harness);
    expect(
      await refusal(harness, {
        type: 'noetic:paths',
        parallel: 'other',
        key: 'k',
        add: [
          begin('s'),
        ],
      }),
    ).toStartWith('not_open:');
    await harness.close();
  });

  it('is refused by a graph that was not declared open', async () => {
    const harness = await started(
      host(swapStorage(), outside(), {
        document: openDocument(
          [
            check('a'),
          ],
          {
            open: undefined,
          },
        ),
      }),
    );
    expect(await refusal(harness, adding('k', begin('s')))).toMatch(/^not_open: .*open/);
    await harness.close();
  });

  it('changes nothing when the item itself is malformed', async () => {
    const harness = await started(host(swapStorage(), outside()));
    for (const item of [
      {
        key: '',
        add: [
          begin('s'),
        ],
      },
      {
        key: '\ud800',
        add: [
          begin('s'),
        ],
      },
      {
        key: 'k',
        add: [],
      },
      {
        add: [
          begin('s'),
        ],
      },
      {
        key: 'k',
        add: [
          begin('s'),
        ],
        close: true,
      },
      {},
    ]) {
      expect(
        await refusal(
          harness,
          frameworkCast<PathsItem>({
            type: 'noetic:paths',
            parallel: 'tasks',
            ...item,
          }),
        ),
      ).toStartWith('invalid:');
    }
    expect(await statuses(harness)).toBe('');
    await harness.close();
  });
});

describe('additions from several processes', () => {
  it('are all kept', async () => {
    const world = outside();
    const storage = swapStorage();
    const runner = await started(host(storage, world));
    const others = Array.from(
      {
        length: 6,
      },
      () => host(storage, world),
    );
    const results = await Promise.all(
      others.flatMap((other, i) =>
        [
          0,
          1,
        ].map((n) => refusal(other, adding(`k${i}-${n}`, begin(`s${i}-${n}`)))),
      ),
    );
    expect(results).toEqual(Array(12).fill('applied'));
    await eventually(async () => {
      const paths = (await runner.getStoredThread('t'))?.paths ?? [];
      return paths.length === 12 && paths.every(({ status }) => status === 'done');
    });
    expect(new Set(world.log).size).toBe(12);
    expect(world.log).toHaveLength(12);
    await Promise.all(
      [
        runner,
        ...others,
      ].map((harness) => harness.close()),
    );
  });

  it('are taken whole, though a runner looks while another process has written half of one', async () => {
    const world = outside();
    const slow = gate();
    world.gates.set('slow', slow.promise);
    world.finished.add('slow');
    const storage = swapStorage();
    const [half, rest] = [
      gate(),
      gate(),
    ];
    let writes = 0;
    const onWrite = async (key: string): Promise<void> => {
      const isPath = key.includes(':path:');
      writes += isPath ? 1 : 0;
      if (isPath && writes === 2) {
        half.open();
        await rest.promise;
      }
    };
    const adder = host(
      {
        ...storage,
        swap: async (key, prev, next) => {
          await onWrite(key);
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
        ...(storage.swapGuarded && {
          swapGuarded: async (write) => {
            await onWrite(write.key);
            return (await storage.swapGuarded?.(write)) ?? false;
          },
        }),
      },
      world,
    );
    const other = host(storage, world);
    let added: Promise<string> | undefined;
    let hasSeenNews = false;
    // It has read the graph's record, and is about to read those of the paths.
    const runner = host(
      {
        ...storage,
        get: async <T>(key: string) => {
          const value = await storage.get<T>(key);
          hasSeenNews ||=
            key.includes(':graph:') && JSON.stringify(value).includes('"isNews":true');
          return value;
        },
        list: async (prefix) => {
          if (hasSeenNews && !added && prefix.includes(':path:')) {
            added = refusal(
              adder,
              adding(
                'k2',
                begin('s', [
                  'a',
                ]),
                begin('a'),
              ),
            );
            await half.promise;
          }
          return storage.list(prefix);
        },
      },
      world,
      {
        document: openDocument([
          check('slow'),
        ]),
      },
    );
    await runner.execute('go', THREAD);
    await eventually(() => world.log.includes('slow'));
    expect(await refusal(other, adding('k1', begin('first')))).toBe('applied');
    await eventually(() => world.log.includes('first'));
    rest.open();
    expect(await added).toBe('applied');
    slow.open();
    await reaches(runner, 'slow:done first:done s:done a:done');
    expect(world.log).toEqual([
      'slow',
      'first',
      'a',
      's<{"a":"began a"}',
    ]);
    await Promise.all(
      [
        runner,
        adder,
        other,
      ].map((harness) => harness.close()),
    );
  });

  it('take one of two that give the same id, and one of two with the same key', async () => {
    const world = outside();
    const storage = swapStorage();
    const harness = await started(host(storage, world));
    const other = host(storage, world);
    const same = await Promise.all([
      refusal(harness, adding('k1', begin('s'))),
      refusal(other, adding('k2', begin('s'))),
    ]);
    expect(same.map((result) => result.split(':')[0]).sort()).toEqual([
      'applied',
      'id_used',
    ]);
    const repeated = await Promise.all([
      refusal(harness, adding('k3', begin('u'))),
      refusal(other, adding('k3', begin('u'))),
    ]);
    expect(repeated.sort()).toEqual([
      'applied',
      'duplicate',
    ]);
    await eventually(() => world.log.length === 2);
    await harness.close();
    await other.close();
  });
});

describe('dropping finished paths', () => {
  const keysOf = async (storage: StorageAdapter, part: string): Promise<string[]> =>
    (await storage.list('')).filter((key) => key.includes(part));

  it('removes what is stored of them, and their id and key never run again', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.execute(
      adding(
        'k',
        begin('a'),
        begin('b', [
          'a',
        ]),
        check('c'),
      ),
      THREAD,
    );
    await reaches(first, 'a:done b:done c:held');
    expect(await refusal(first, dropping('a'))).toMatch(/^in_use: .*'b'/);
    expect(await refusal(first, dropping('c'))).toMatch(/^in_use: .*'c'/);
    expect(await refusal(first, dropping('nope'))).toStartWith('invalid:');
    expect(await refusal(first, dropping('a', 'b'))).toBe('applied');
    expect(await refusal(first, dropping('a', 'b'))).toBe('duplicate');
    expect(await statuses(first)).toBe('c:held');
    await parks(first);
    await first.close();

    const second = host(storage, world);
    // One that was dropped counts as satisfied, but its output is gone.
    expect(
      await refusal(
        second,
        adding(
          'k2',
          begin('d', [
            'a',
          ]),
        ),
      ),
    ).toBe('applied');
    await reaches(second, 'c:held d:done');
    expect(world.log.at(-1)).toBe('d<{}');
    expect(await refusal(second, adding('k3', begin('a')))).toMatch(/^id_used: .*dropped/);
    expect(
      await refusal(
        second,
        adding(
          'k',
          begin('a'),
          begin('b', [
            'a',
          ]),
          check('c'),
        ),
      ),
    ).toBe('duplicate');
    await eventually(async () => (await keysOf(storage, 'ledger')).length > 0);
    const entries = await Promise.all(
      (await keysOf(storage, ':ledger:')).map((key) => storage.get(key)),
    );
    expect(JSON.stringify(entries)).not.toContain('began a');
    await parks(second);
    await second.close();

    const third = host(storage, world);
    await refusal(third, CLOSE);
    await third.execute(complete('c', 'x'), THREAD);
    await eventually(() => isOver(third));
    expect(JSON.parse(await resultText(third))).toMatchObject([
      {
        stepId: 'c',
      },
      {
        stepId: 'd',
      },
    ]);
    expect(world.log.filter((entry) => entry === 'a' || entry.startsWith('b'))).toHaveLength(2);
    // Nothing of the graph is left behind once it is over.
    expect(
      (await storage.list('execution:')).filter((key) =>
        /:(graph|addition|dropped|gone|path):/.test(key),
      ),
    ).toEqual([]);
    await third.close();
  });

  it('starts what was added meanwhile, though what is left of them cannot be deleted yet', async () => {
    const world = outside();
    const slow = gate();
    world.gates.set('slow', slow.promise);
    world.finished.add('slow');
    const storage = swapStorage();
    let isFailing = false;
    let failures = 0;
    const flaky: StorageAdapter = {
      ...storage,
      get: (key) => storage.get(key),
      set: (key, value) => storage.set(key, value),
      delete: (key) => storage.delete(key),
      swap: storage.swap?.bind(storage),
      swapGuarded: storage.swapGuarded?.bind(storage),
      list: (prefix) => {
        if (!isFailing || !prefix.includes('pending')) {
          return storage.list(prefix);
        }
        failures += 1;
        return Promise.reject(new Error('storage is away'));
      },
    };
    const harness = await started(host(flaky, world));
    await harness.execute(adding('k1', begin('a'), check('slow')), THREAD);
    await reaches(harness, 'a:done slow:running');
    isFailing = true;
    expect(await refusal(harness, dropping('a'))).toBe('applied');
    expect(await refusal(harness, adding('k2', begin('n')))).toBe('applied');
    await eventually(() => world.log.includes('n'));
    expect(failures).toBeGreaterThan(0);
    isFailing = false;
    slow.open();
    await reaches(harness, 'slow:done n:done');
    await parks(harness);
    await harness.close();
  });

  it('deletes a record that was made of one again', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.execute(adding('k', begin('a')), THREAD);
    await reaches(first, 'a:done');
    const [key] = await keysOf(storage, ':path:');
    const record = await storage.get<Record<string, unknown>>(key);
    expect(await refusal(first, dropping('a'))).toBe('applied');
    await parks(first);
    await first.close();
    // As a slow process does that added the path as well, and died.
    await storage.set(key, {
      ...record,
      state: 'pending',
    });
    const second = host(storage, world);
    await second.execute(adding('k2', begin('b')), THREAD);
    await reaches(second, 'b:done');
    expect(world.log).toEqual([
      'a',
      'b',
    ]);
    await second.close();
  });

  it('takes a drop of a path behind an ended one just as the graph closes', async () => {
    const world = outside();
    const slow = gate();
    world.gates.set('slow', slow.promise);
    world.finished.add('slow');
    const storage = swapStorage();
    const harness = host(storage, world, {
      document: openDocument([
        check('a'),
        begin('b', [
          'a',
        ]),
        check('slow'),
      ]),
    });
    await harness.execute('go', THREAD);
    await reaches(harness, 'a:held b:blocked slow:running');
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'a',
        action: 'deny',
      },
      THREAD,
    );
    await refusal(harness, CLOSE);
    await reaches(harness, 'a:failed b:skipped slow:running');
    await sleep(20);
    // The process that runs the graph hears of it only at its next look.
    const other = host(storage, world);
    expect(await refusal(other, dropping('b'))).toBe('applied');
    slow.open();
    expect(JSON.parse(await resultText(harness))).toMatchObject([
      {
        stepId: 'a',
        status: 'rejected',
      },
      {
        stepId: 'slow',
        status: 'fulfilled',
      },
    ]);
    await harness.close();
    await other.close();
  });

  it('are followed by a path that a later release declares and that depends on one', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(
      host(storage, world, {
        document: openDocument([
          begin('a'),
          check('held'),
        ]),
      }),
    );
    await reaches(first, 'a:done held:held');
    expect(await refusal(first, dropping('a'))).toBe('applied');
    await first.close();
    const second = host(storage, world, {
      document: openDocument([
        begin('a'),
        begin('b', [
          'a',
        ]),
      ]),
      tools: [
        beginTool(world),
      ],
    });
    await refusal(second, adding('k', begin('n')));
    await reaches(second, 'held:held b:done n:done');
    expect(world.log.toSorted()).toEqual([
      'a',
      'b<{}',
      'held',
      'n',
    ]);
    await second.close();
  });

  it('leaves a dropped path of the document out, also after a restart', async () => {
    const world = outside();
    const storage = swapStorage();
    const opts = {
      document: openDocument([
        begin('a'),
      ]),
    };
    const first = await started(host(storage, world, opts));
    expect(await refusal(first, dropping('a'))).toBe('applied');
    await first.close();
    const second = host(storage, world, opts);
    await refusal(second, CLOSE);
    await eventually(() => isOver(second));
    expect(await resultText(second)).toBe('[]');
    expect(world.log).toEqual([
      'a',
    ]);
    await second.close();
  });
});

describe('a graph over releases with other documents', () => {
  /** A tool that only the later release has, which so cannot run what the first one started. */
  const other = (fails: { now: boolean }) =>
    tool({
      name: 'other',
      description: 'Fails when told to.',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        if (fails.now) {
          throw new Error('not now');
        }
        return 'other';
      },
    });
  const callOther = (id: string, dependsOn?: string[]): WorkflowNode => ({
    kind: 'invokeTool',
    id,
    toolName: 'other',
    args: {},
    dependsOn,
  });

  /** An open graph and what runs beside it, in one path that is held when any of it fails. */
  const beside = (paths: WorkflowNode[], ...sides: WorkflowNode[]): WorkflowDocument => ({
    version: 1,
    root: {
      kind: 'inParallel',
      id: 'outer',
      mode: 'settle',
      onFailure: 'hold',
      merge: 'results',
      paths: [
        {
          kind: 'inParallel',
          id: 'both',
          mode: 'all',
          merge: 'results',
          paths: [
            openDocument(paths).root,
            ...sides,
          ],
        },
      ],
    },
  });
  const allow = (callId: string): DecisionItem => ({
    type: 'noetic:decision',
    callId,
    action: 'allow',
  });

  /** The turn has acted on every change of its graph. */
  const takenUp = (storage: StorageAdapter): Promise<void> =>
    eventually(async () => {
      const keys = (await storage.list('execution:')).filter((key) => key.includes(':graph:'));
      return !JSON.stringify(await Promise.all(keys.map((key) => storage.get(key)))).includes(
        'isNews',
      );
    });

  it('keeps an added path that one of them declared at another position', async () => {
    const world = outside();
    const storage = swapStorage();
    const opts = {
      document: openDocument([
        check('gate'),
      ]),
    };
    const first = await started(host(storage, world, opts));
    await first.execute(
      adding(
        'k',
        begin('a', [
          'gate',
        ]),
      ),
      THREAD,
    );
    await takenUp(storage);
    await parks(first);
    await first.close();
    const second = host(storage, world, {
      document: openDocument([
        callOther('x'),
        callOther('y'),
        callOther('z'),
        callOther('a', [
          'x',
        ]),
      ]),
      tools: [
        other({
          now: true,
        }),
      ],
    });
    await second.execute(adding('k2', callOther('n')), THREAD);
    await eventually(async () => (await statuses(second)).includes('n:held'));
    await parks(second);
    await second.close();

    const third = host(storage, world, opts);
    // It waits for what the last release that had it said.
    await third.execute(complete('x', 'y'), THREAD);
    await eventually(() => world.log.includes('a<{"x":"y"}'));
    await third.close();
  });

  it('runs again after a sibling failed, with a path that only the first one declared', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = host(storage, world, {
      document: beside([
        check('gate'),
      ]),
    });
    await first.execute('go', THREAD);
    await eventually(async () => (await statuses(first)).includes('gate:held'));
    expect(
      await refusal(
        first,
        adding(
          'k',
          begin('a', [
            'gate',
          ]),
        ),
      ),
    ).toBe('applied');
    await takenUp(storage);
    await parks(first);
    await first.close();

    const fails = {
      now: true,
    };
    const second = host(storage, world, {
      document: beside([], callOther('side')),
      tools: [
        beginTool(world),
        other(fails),
      ],
    });
    await second.wake(THREAD);
    await eventually(async () => (await statuses(second)).includes('both:held'));
    fails.now = false;
    await second.execute(allow('both'), THREAD);
    await eventually(async () => (await statuses(second)).includes('gate:held'));
    await second.execute(complete('gate', 'x'), THREAD);
    await eventually(() => world.log.includes('a<{"gate":"x"}'));
    await second.close();
  });

  it('has an added path wait again when the graph runs again after a sibling failed', async () => {
    const world = outside();
    const [side, slow] = [
      gate(),
      gate(),
    ];
    world.gates.set('side', side.promise);
    world.gates.set('slow', slow.promise);
    const harness = host(swapStorage(), world, {
      document: beside(
        [
          check('slow'),
        ],
        check('side'),
      ),
    });
    await harness.execute('go', THREAD);
    await eventually(() => world.log.length === 2);
    await harness.execute(
      adding(
        'k',
        begin('a', [
          'slow',
        ]),
      ),
      THREAD,
    );
    side.open();
    await sleep(50);
    // Cut off by the other one's failure, it ends without a result.
    slow.open();
    await eventually(async () => (await statuses(harness)).includes('both:held'));
    const again = gate();
    world.gates.set('slow', again.promise);
    world.finished.add('slow').add('side');
    await harness.execute(allow('both'), THREAD);
    await eventually(() => world.log.filter((entry) => entry === 'slow').length === 2);
    await reaches(harness, 'both:running slow:running a:pending');
    expect(await refusal(harness, dropping('a'))).toStartWith('in_use:');
    again.open();
    await eventually(() => world.log.at(-1) === 'a<{"slow":"slow is done"}');
    await harness.close();
  });

  it('keeps what only an earlier one declared, for a path that is added after it ran again', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(
      host(storage, world, {
        document: beside([
          check('gate'),
        ]),
      }),
    );
    await first.close();
    const fails = {
      now: true,
    };
    const second = host(storage, world, {
      document: beside([], callOther('side')),
      tools: [
        beginTool(world),
        other(fails),
      ],
    });
    await second.wake(THREAD);
    await eventually(async () => (await statuses(second)).includes('both:held'));
    fails.now = false;
    await second.execute(allow('both'), THREAD);
    await eventually(async () => (await statuses(second)).includes('both:running'));
    const add = adding(
      'k',
      begin('a', [
        'gate',
      ]),
    );
    await eventually(async () => !(await refusal(second, add)).startsWith('not_open'));
    await eventually(async () => (await statuses(second)).includes('gate:held'));
    await second.execute(complete('gate', 'x'), THREAD);
    await eventually(() => world.log.includes('a<{"gate":"x"}'));
    await second.close();
  });
});

describe('a graph in a loop', () => {
  const looped: WorkflowDocument = {
    version: 1,
    root: {
      kind: 'loop',
      id: 'l',
      body: openDocument().root,
      until: {
        kind: 'maxSteps',
        n: 2,
      },
    },
  };

  it('takes additions each time, though what the last one left could not be deleted', async () => {
    const world = outside();
    const storage = swapStorage();
    const failing: StorageAdapter = {
      ...storage,
      delete: (key) =>
        /:(graph|addition|path):/.test(key)
          ? Promise.reject(new Error('storage is down'))
          : storage.delete(key),
    };
    const harness = await started(
      host(failing, world, {
        document: looped,
      }),
    );
    expect(await refusal(harness, adding('k', begin('a')))).toBe('applied');
    await eventually(() => world.log.length === 1);
    expect(await refusal(harness, CLOSE)).toBe('applied');
    // The next one is another graph: its ids are its own.
    await eventually(async () => !/:/.test(await refusal(harness, adding('k2', begin('a')))));
    await eventually(() => world.log.length === 2);
    expect(await refusal(harness, CLOSE)).toBe('applied');
    await eventually(() => isOver(harness));
    await harness.close();
  });
});

describe('a process that dies', () => {
  it('with only the change itself written leaves a turn that a routine wake brings back', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.close();
    const doomed = host(
      mortal(storage, {
        writes: 0,
        // After the two that try whether storage has a key for it.
        dieAt: 4,
      }),
      world,
    );
    void refusal(doomed, adding('k', begin('s')));
    await sleep(20);
    const next = host(storage, world);
    expect(await next.wake()).toEqual([
      't',
    ]);
    await reaches(next, 's:done');
    await parks(next);
    expect(await next.wake()).toEqual([]);
    await next.close();
  });

  it('at any write of an addition leaves all of it or none, and a repeat puts it right', async () => {
    const item = adding(
      'k',
      begin('s', [
        'r',
      ]),
      begin('r'),
    );
    let isKilled = true;
    let time = 0;
    for (let dieAt = 1; isKilled; dieAt += 1) {
      const world = outside();
      const storage = swapStorage();
      const now = (): number => Date.now() + time;
      const first = await started(
        host(storage, world, {
          now,
        }),
      );
      await first.close();
      const life = {
        writes: 0,
        dieAt,
      };
      const doomed = host(mortal(storage, life), world, {
        now,
      });
      const outcome = await Promise.race([
        refusal(doomed, item),
        sleep(80).then(() => 'lost'),
      ]);
      await sleep(30);
      isKilled = life.writes >= dieAt;
      // What the dead process had taken over is free again.
      time += 36e5;
      const next = host(storage, world, {
        now,
      });
      if (outcome === 'lost') {
        const again = await refusal(next, item);
        expect([
          'applied',
          'duplicate',
        ]).toContain(again);
      }
      await next.wake(THREAD);
      await reaches(next, 's:done r:done');
      const path = (await next.getStoredThread('t'))?.paths?.map(({ callId }) => callId);
      expect(new Set(path).size).toBe(2);
      expect(world.log).toContain('s<{"r":"began r"}');
      await next.close();
    }
  }, 6e4);
});

describe('where a graph may take additions', () => {
  const graph = openDocument().root;
  const refusedDocument = (root: WorkflowNode): string =>
    WorkflowDocumentSchema.safeParse({
      version: 1,
      root,
    }).error?.issues[0]?.message ?? 'fine';

  it('is a graph of static paths that holds its failures, with ids of its own', () => {
    const inGraph = (more: object): string =>
      refusedDocument(
        frameworkCast<WorkflowNode>({
          ...graph,
          ...more,
        }),
      );
    expect(inGraph({})).toBe('fine');
    expect(
      inGraph({
        open: undefined,
      }),
    ).toMatch(/at least one node/);
    expect(
      inGraph({
        onFailure: undefined,
      }),
    ).toMatch(/'onFailure': 'hold'/);
    expect(
      inGraph({
        paths: undefined,
        over: '$input',
        each: begin('x'),
      }),
    ).toMatch(/'paths'/);
    expect(
      inGraph({
        paths: [
          begin('x'),
          begin('x'),
        ],
      }),
    ).toMatch(/same id/);
    expect(
      refusedDocument({
        kind: 'sequence',
        id: 'both',
        steps: [
          graph,
          graph,
        ],
      }),
    ).toMatch(/have the id 'tasks'/);
    expect(
      refusedDocument({
        kind: 'subflow',
        id: 'sub',
        document: openDocument(),
      }),
    ).toMatch(/subflow/);
  });

  it('is not a workflow that another one names, nor one a model wrote', async () => {
    expect(() =>
      workflow({
        id: 'flow',
        document: {
          version: 1,
          root: {
            kind: 'subflow',
            id: 'sub',
            ref: 'inner',
          },
        },
        workflows: new Map([
          [
            'inner',
            openDocument(),
          ],
        ]),
      }),
    ).toThrow(/open/);
    const harness = new AgentHarness({
      name: 'planner',
      params: {},
    });
    const parsed = tryParseWorkflow(openDocument(), 5, {
      grants: {
        connections: {},
        cwd: '/',
      },
      params: [],
      ctx: harness.createContext(),
    });
    await harness.close();
    expect(parsed).toMatchObject({
      ok: false,
      error: expect.stringContaining("'open'"),
    });
  });

  it('is not a run outside a thread, where nobody could reach it', async () => {
    const harness = new AgentHarness({
      name: 'bare',
      params: {},
    });
    const step = workflow({
      id: 'flow',
      document: openDocument(),
    });
    await expect(harness.run(step, 'go', harness.createContext())).rejects.toThrow(
      /OPEN_GRAPH_UNREACHABLE|is 'open'/,
    );
    await harness.close();
  });

  it('is not one of two with the same id in a flow', async () => {
    const twice = (id: string) =>
      workflow({
        id,
        document: openDocument(),
      });
    const harness = new AgentHarness({
      name: 'two',
      params: {},
      agentGraph: [
        twice('one'),
        twice('two'),
      ],
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
    });
    await expect(harness.execute('go', THREAD)).rejects.toThrow(/two workflows/);
    await harness.close();
  });

  it('is not a turn that a cassette records', async () => {
    const harness = new AgentHarness({
      name: 'recorded',
      params: {},
      agentGraph: workflow({
        id: 'flow',
        document: openDocument(),
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: {},
    });
    await expect(harness.execute('go', THREAD)).rejects.toThrow(/cassette/);
    await harness.close();
  });
});

describe('an added path that starts over on another input of its graph', () => {
  it('takes no copy of an earlier decision for its next failure', async () => {
    const world = outside();
    const storage = swapStorage();
    const first = await started(host(storage, world));
    await first.execute(adding('k', check('a')), THREAD);
    await reaches(first, 'a:held');
    const again: DecisionItem = {
      type: 'noetic:decision',
      callId: 'a',
      action: 'allow',
    };
    await first.execute(again, THREAD);
    await eventually(() => world.log.length === 2);
    await reaches(first, 'a:held');
    await parks(first);
    await first.close();
    const [key] = (await storage.list('execution:')).filter((one) => one.includes(':path:'));
    assert(key);
    await storage.set(key, {
      ...z.looseObject({}).parse(await storage.get(key)),
      inputHash: 'another',
    });

    const second = host(storage, world);
    await second.wake(THREAD);
    await eventually(() => world.log.length === 3);
    await reaches(second, 'a:held');
    const refused = await second.execute(again, THREAD).then(
      () => 'taken',
      (error: unknown) => String(error),
    );
    expect(refused).toContain('give the questionId');
    expect(world.log).toHaveLength(3);
    await second.close();
  });
});
