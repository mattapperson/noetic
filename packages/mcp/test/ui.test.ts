import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { defineProfile } from '@noetic-tools/types';
import { z } from 'zod';
import type { McpConnection, McpOptions } from '../src/index';
import { UI_EXTENSION, UI_RESOURCE_MIME_TYPE } from '../src/index';
import type { TestResource, TestTool } from './_helpers';
import { connectOptions, TestServer, waitFor } from './_helpers';

//#region Fixtures

const BOARD = 'ui://board/main';

const boardTool: TestTool = {
  name: 'show_board',
  meta: {
    ui: {
      resourceUri: BOARD,
    },
  },
  handler: () => ({
    content: [
      {
        type: 'text',
        text: 'one card',
      },
    ],
    structuredContent: {
      cards: 1,
    },
    _meta: {
      cursor: 'c1',
    },
  }),
};

const boardResource: TestResource = {
  uri: BOARD,
  name: 'Board',
  mimeType: UI_RESOURCE_MIME_TYPE,
  meta: {
    ui: {
      csp: {
        connectDomains: [
          'https://api.example.com',
          7,
        ],
        frameDomains: 'not a list',
      },
      prefersBorder: true,
      theme: 'dark',
      domain: 9,
    },
  },
  read: () => ({
    text: '<h1>Board</h1>',
  }),
};

const DECLARATION = {
  profiles: {
    acme: '1.0.0',
  },
};

const IDENTITY: TestResource = {
  uri: 'noetic://identity',
  name: 'identity',
  read: () => ({
    text: JSON.stringify({
      surface: 'web',
      instance: 'one',
    }),
  }),
};

const opened: McpConnection[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.release()));
});

async function connect(fixture: TestServer, options?: McpOptions): Promise<McpConnection> {
  const [connection] = await fixture.provider(options).connect(connectOptions('board'));
  assert(connection !== undefined);
  opened.push(connection);
  return connection;
}

const UI = {
  enableUiExtension: true,
} as const;

const callOpts = {
  signal: new AbortController().signal,
  idempotencyKey: 'k1',
};

//#endregion

describe('MCP Apps', () => {
  it('advertises the extension only when asked to', async () => {
    const fixture = new TestServer({
      tools: [
        boardTool,
      ],
    });
    await connect(fixture);
    await connect(fixture, UI);
    const advertised = fixture.servers.map(
      (server) => server.getClientCapabilities()?.extensions?.[UI_EXTENSION],
    );
    expect(advertised).toEqual([
      undefined,
      {
        mimeTypes: [
          UI_RESOURCE_MIME_TYPE,
        ],
      },
    ]);
  });

  it("carries a tool's UI, from _meta.ui or the older key, and drops what is malformed", async () => {
    const tool = (name: string, meta: Record<string, unknown>): TestTool => ({
      name,
      meta,
      handler: () => ({
        content: [],
      }),
    });
    const connection = await connect(
      new TestServer({
        tools: [
          boardTool,
          tool('older', {
            'ui/resourceUri': 'ui://older/view',
          }),
          tool('app_only', {
            ui: {
              visibility: [
                'app',
                'app',
                'robot',
              ],
            },
          }),
          tool('bad_uri', {
            ui: {
              resourceUri: 'https://example.com/page',
            },
          }),
          tool('bad_meta', {
            ui: 'yes',
          }),
          tool('unrelated', {
            other: 1,
          }),
        ],
      }),
    );
    const ui = Object.fromEntries(
      Object.values(connection.manifest.operations).map((op) => [
        op.name,
        op.ui,
      ]),
    );
    expect(ui).toEqual({
      show_board: {
        resourceUri: BOARD,
      },
      older: {
        resourceUri: 'ui://older/view',
      },
      app_only: {
        visibility: [
          'app',
        ],
      },
      bad_uri: undefined,
      bad_meta: undefined,
      unrelated: undefined,
    });
  });

  it('reads a declared UI resource as the server sent it, and no other URI', async () => {
    const secret: TestResource = {
      uri: 'file:///secret',
      name: 'secret',
      read: () => ({
        text: 'secret',
      }),
    };
    const connection = await connect(
      new TestServer({
        tools: [
          boardTool,
        ],
        resources: [
          boardResource,
          secret,
          {
            ...boardResource,
            uri: 'ui://board/other',
          },
        ],
      }),
    );
    // Not listed without the option, but named by its tool.
    expect(connection.uiResources.size).toBe(0);
    const [content] = await connection.readUiResource(BOARD, callOpts);
    assert(content !== undefined);
    expect(content.text).toBe('<h1>Board</h1>');
    expect(content._meta?.ui?.csp?.connectDomains).toEqual([
      'https://api.example.com',
    ]);
    for (const uri of [
      'file:///secret',
      'ui://board/other',
    ]) {
      await expect(connection.readUiResource(uri, callOpts)).rejects.toMatchObject({
        noeticError: {
          kind: 'connection_failed',
          error: {
            code: 'undeclared',
          },
        },
      });
    }
  });

  it('lists UI resources with their checked settings, apart from the reads', async () => {
    const connection = await connect(
      new TestServer({
        tools: [
          boardTool,
        ],
        resources: [
          boardResource,
          {
            uri: 'file:///notes',
            name: 'notes',
            read: () => ({}),
          },
        ],
      }),
      UI,
    );
    expect([
      ...connection.uiResources.keys(),
    ]).toEqual([
      BOARD,
    ]);
    const ui = connection.uiResources.get(BOARD)?._meta?.ui;
    expect(ui?.csp?.connectDomains).toEqual([
      'https://api.example.com',
    ]);
    expect(ui?.csp?.frameDomains).toBeUndefined();
    expect(ui?.prefersBorder).toBe(true);
    // A key this package does not know is kept for the host.
    expect(ui?.theme).toBe('dark');
    expect(ui?.domain).toBeUndefined();
    expect(connection.manifest.resources).toEqual({});
  });

  it("keeps a declaring server's UI resources out of its reads", async () => {
    const connection = await connect(
      new TestServer({
        declaration: DECLARATION,
        events: [
          {
            name: 'identity.changed',
          },
        ],
        tools: [
          boardTool,
        ],
        resources: [
          IDENTITY,
          boardResource,
          {
            uri: 'acme://notes',
            name: 'acme.notes',
            read: () => ({}),
          },
        ],
      }),
    );
    expect(Object.keys(connection.manifest.resources)).toEqual([
      'acme.notes',
    ]);
    expect([
      ...connection.uiResources.keys(),
    ]).toEqual([
      BOARD,
    ]);
  });

  it('leaves a ui:// resource that is no app page among the reads, and one a profile declares', async () => {
    const acme = defineProfile({
      name: 'acme',
      version: '1.0.0',
      operations: {},
      reads: {
        'acme.page': {
          description: 'A page the profile reads.',
          schema: z.unknown(),
          sense: 'state',
        },
      },
    });
    const connection = await connect(
      new TestServer({
        declaration: DECLARATION,
        events: [
          {
            name: 'identity.changed',
          },
        ],
        resources: [
          IDENTITY,
          boardResource,
          {
            ...boardResource,
            uri: 'ui://acme/page',
            name: 'acme.page',
          },
          {
            uri: 'ui://acme/state',
            name: 'acme.state',
            read: () => ({}),
          },
        ],
      }),
      {
        profiles: [
          acme,
        ],
      },
    );
    expect(Object.keys(connection.manifest.resources).sort()).toEqual([
      'acme.page',
      'acme.state',
    ]);
  });

  it('keeps the newest manifest when an older re-list finishes last', async () => {
    const fixture = new TestServer({
      tools: [
        boardTool,
      ],
      resources: [
        boardResource,
      ],
    });
    const connection = await connect(fixture, UI);
    const changes = {
      count: 0,
    };
    connection.onChange(() => {
      changes.count += 1;
    });
    const slow = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    fixture.beforeResourceList = () => {
      started.resolve();
      return slow.promise;
    };
    await fixture.notifyAll('notifications/tools/list_changed');
    await started.promise;
    fixture.beforeResourceList = undefined;
    fixture.tools = [
      boardTool,
      {
        ...boardTool,
        name: 'add_card',
      },
    ];
    await fixture.notifyAll('notifications/tools/list_changed');
    await waitFor(() => changes.count === 1);
    slow.resolve();
    await Bun.sleep(20);
    expect(changes.count).toBe(1);
    expect(Object.keys(connection.manifest.operations)).toEqual([
      'show_board',
      'add_card',
    ]);
  });

  it('lists resources only for a server with a UI, and never fails the connection for them', async () => {
    const plain = new TestServer({
      tools: [
        {
          ...boardTool,
          meta: undefined,
        },
      ],
      resources: [
        boardResource,
      ],
    });
    await connect(plain, UI);
    expect(plain.resourceLists).toBe(0);

    const failing = new TestServer({
      tools: [
        boardTool,
      ],
      resources: [
        boardResource,
      ],
    });
    failing.beforeResourceList = async () => {
      throw new Error('no list');
    };
    const survivor = await connect(failing, UI);
    expect(failing.resourceLists).toBe(1);
    expect(survivor.uiResources.size).toBe(0);
    expect(survivor.manifest.operations.show_board?.ui?.resourceUri).toBe(BOARD);

    const hanging = new TestServer(failing.options);
    hanging.beforeResourceList = () => new Promise(() => {});
    const patient = await connect(hanging, {
      ...UI,
      timeoutMs: 200,
    });
    expect(Object.keys(patient.manifest.operations)).toEqual([
      'show_board',
    ]);

    const endless = new TestServer(failing.options);
    endless.endlessResources = true;
    const bounded = await connect(endless, UI);
    expect(endless.resourceLists).toBe(5);
    expect(bounded.uiResources.size).toBe(1);
  });

  it('returns the raw result beside the output when asked, for a call and for a task', async () => {
    const raw = {
      content: [
        {
          type: 'text',
          text: 'one card',
        },
      ],
      structuredContent: {
        cards: 1,
      },
      _meta: {
        cursor: 'c1',
      },
    };
    const fixture = new TestServer({
      tasks: true,
      tools: [
        boardTool,
      ],
    });
    const connection = await connect(fixture);
    expect(await connection.call('show_board', {}, callOpts)).toEqual({
      status: 'ok',
      output: {
        cards: 1,
      },
    });
    expect(
      await connection.call(
        'show_board',
        {},
        {
          ...callOpts,
          includeRaw: true,
        },
      ),
    ).toEqual({
      status: 'ok',
      output: {
        cards: 1,
      },
      raw,
    });

    fixture.tasks.set('t1', {
      status: 'completed',
      result: raw,
      responses: [],
    });
    const signal = callOpts.signal;
    expect(
      await connection.tasks.result('t1', {
        signal,
      }),
    ).toEqual({
      status: 'ok',
      output: {
        cards: 1,
      },
    });
    expect(
      await connection.tasks.result('t1', {
        signal,
        includeRaw: true,
      }),
    ).toEqual({
      status: 'ok',
      output: {
        cards: 1,
      },
      raw,
    });
  });
});
