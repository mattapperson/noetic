/**
 * Every protocol version over every transport it has, against real servers:
 * the current SDK for 2026-07-28, and for each older version the SDK release
 * whose newest version it was.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { McpAnswer } from '../src/questions';
import { CURRENT_PROTOCOL_VERSION } from '../src/versions';
import { McpNotification } from '../src/wire';
import { currentState } from './_current';
import { said, waitFor } from './_helpers';
import type { OlderVersion } from './_real';
import { cleanup, connectTo, currentTarget, olderTarget } from './_real';

afterEach(cleanup);

const { signal } = new AbortController();

const OLDER: ReadonlyArray<
  readonly [
    OlderVersion,
    'stdio' | 'http' | 'sse',
  ]
> = [
  [
    '2025-11-25',
    'stdio',
  ],
  [
    '2025-11-25',
    'http',
  ],
  [
    '2025-11-25',
    'sse',
  ],
  [
    '2025-06-18',
    'stdio',
  ],
  [
    '2025-06-18',
    'http',
  ],
  [
    '2025-03-26',
    'stdio',
  ],
  [
    '2025-03-26',
    'http',
  ],
  [
    '2024-11-05',
    'stdio',
  ],
  [
    '2024-11-05',
    'sse',
  ],
];

const answer: McpAnswer = {
  sampling: async ({ route, from }) => {
    expect(route).toBe('open-request');
    expect(from).toBeUndefined();
    return {
      model: 'test',
      role: 'assistant',
      content: {
        type: 'text',
        text: 'hi',
      },
    };
  },
  roots: async () => [
    {
      uri: 'file:///work',
    },
  ],
};

describe('older servers', () => {
  it.each([
    ...OLDER,
  ])('speaks %s over %s', async (version, transport) => {
    const connection = await connectTo(await olderTarget(version, transport), {
      answer,
    });
    expect(connection.server).toMatchObject({
      protocolVersion: version,
      name: 'older',
      answers: 'open-request',
    });
    const call = (op: string, args = {}) =>
      connection.call(op, args, {
        signal,
        idempotencyKey: crypto.randomUUID(),
      });
    expect(
      await call('echo', {
        text: 'hi',
      }),
    ).toMatchObject(said('hi'));
    expect(await call('folders')).toMatchObject(said('file:///work (0 changes)'));
    await connection.announceRootsChanged();
    expect(await call('folders')).toMatchObject(said('file:///work (1 changes)'));
    const thought = await call('think');
    assert(thought.status === 'ok');
    expect(JSON.stringify(thought.output)).toContain('hi');

    const [prompt] = await connection.listPrompts({
      signal,
    });
    expect(prompt?.name).toBe('greet');
    const filled = await connection.getPrompt(
      'greet',
      {
        city: 'Bern',
      },
      {
        signal,
      },
    );
    expect(filled.messages[0]?.content.text).toBe('Hello from Bern');
    expect(
      (
        await connection.listResources({
          signal,
        })
      )[0]?.uri,
    ).toBe('note://main');
    expect(
      (
        await connection.listResourceTemplates({
          signal,
        })
      )[0]?.uriTemplate,
    ).toBe('city://{name}');
    expect(
      (
        await connection.readResource('city://Bern', {
          signal,
        })
      )[0]?.text,
    ).toBe('read city://Bern');

    let updates = 0;
    const stop = await connection.subscribeResource(
      'note://main',
      () => {
        updates += 1;
      },
      {
        signal,
      },
    );
    await call('touch');
    await waitFor(() => updates === 1);
    await stop();

    await call('grow');
    await waitFor(() => 'grown-1' in connection.manifest.operations);
  });

  it('offers one version when told to', async () => {
    const connection = await connectTo(await olderTarget('2025-11-25', 'stdio'), {
      protocolVersions: [
        '2025-03-26',
      ],
    });
    expect(connection.server.protocolVersion).toBe('2025-03-26');
  });

  it('refuses a server that speaks no version it may use', async () => {
    await expect(
      connectTo(await olderTarget('2025-06-18', 'stdio'), {
        protocolVersions: [
          CURRENT_PROTOCOL_VERSION,
        ],
        timeoutMs: 5e3,
      }),
    ).rejects.toMatchObject({
      noeticError: {
        kind: 'connection_unavailable',
      },
    });
  });
});

describe(`${CURRENT_PROTOCOL_VERSION} servers`, () => {
  it.each([
    'memory',
    'stdio',
    'http',
  ] as const)('speaks over %s', async (transport) => {
    const connection = await connectTo(currentTarget(transport, currentState()));
    expect(connection.server).toMatchObject({
      protocolVersion: CURRENT_PROTOCOL_VERSION,
      name: 'current',
      version: '2.0.0',
      instructions: 'Be kind.',
      answers: 'new-request',
    });
    const call = (op: string, args = {}) =>
      connection.call(op, args, {
        signal,
        idempotencyKey: crypto.randomUUID(),
      });
    expect(
      await call('sum', {
        a: 1,
        b: 2,
      }),
    ).toEqual({
      status: 'ok',
      output: {
        total: 3,
      },
    });
    expect(
      (
        await connection.listPrompts({
          signal,
        })
      )[0]?.arguments,
    ).toMatchObject([
      {
        name: 'city',
      },
    ]);
    expect(
      (
        await connection.getPrompt(
          'greet',
          {
            city: 'Bern',
          },
          {
            signal,
          },
        )
      ).messages[0]?.content.text,
    ).toBe('Hello from Bern');
    expect(
      (
        await connection.complete(
          {
            ref: {
              type: 'ref/prompt',
              name: 'greet',
            },
            argument: {
              name: 'city',
              value: 'Ber',
            },
          },
          {
            signal,
          },
        )
      ).values,
    ).toEqual([
      'Berlin',
      'Bern',
    ]);
    expect(
      (
        await connection.complete(
          {
            ref: {
              type: 'ref/resource',
              uri: 'city://{name}',
            },
            argument: {
              name: 'name',
              value: 'P',
            },
          },
          {
            signal,
          },
        )
      ).values,
    ).toEqual([
      'Paris',
    ]);
    expect(
      (
        await connection.listResourceTemplates({
          signal,
        })
      )[0]?.uriTemplate,
    ).toBe('city://{name}');
    expect(
      (
        await connection.readResource('city://Bern', {
          signal,
        })
      )[0]?.text,
    ).toBe('City of Bern');
    await expect(
      connection.readResource('nothing://here', {
        signal,
      }),
    ).rejects.toMatchObject({
      noeticError: {
        kind: 'connection_failed',
        error: {
          code: 'not_found',
        },
      },
    });

    const progress: number[] = [];
    await connection.call(
      'progress',
      {},
      {
        signal,
        idempotencyKey: 'p',
        onProgress: (at) => progress.push(at.progress),
      },
    );
    expect(progress).toEqual([
      1,
      2,
    ]);
  });

  it('opens a server of either kind with `initialize` when offered only older versions', async () => {
    const connection = await connectTo(currentTarget('memory', currentState()), {
      protocolVersions: [
        '2025-11-25',
        '2025-06-18',
      ],
    });
    expect(connection.server.protocolVersion).toBe('2025-11-25');
    expect(connection.server.answers).toBe('open-request');
  });

  it('hears log lines at the level asked for', async () => {
    const connection = await connectTo(currentTarget('memory', currentState()), {
      logLevel: 'info',
    });
    const lines: unknown[] = [];
    connection.onNotification(McpNotification.Message, (params) => lines.push(params.data));
    await connection.call(
      'log',
      {},
      {
        signal,
        idempotencyKey: 'log',
      },
    );
    expect(lines).toEqual([
      'a line',
    ]);
  });
});
