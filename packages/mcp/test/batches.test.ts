/** Batches from a 2025-03-26 server, over each transport and cut anywhere. */

import { afterEach, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { BatchReadBuffer, withoutBatches } from '../src/batches';
import type { McpServerTarget } from '../src/config';
import { McpNotification } from '../src/wire';
import { said } from './_helpers';
import { cleanup, connectTo, onCleanup } from './_real';
import { serveBatches } from './fixtures/batching-server';

afterEach(cleanup);

const note = (n: number) => ({
  jsonrpc: '2.0' as const,
  method: `note-${n}`,
});

function target(transport: 'stdio' | 'http'): McpServerTarget {
  if (transport === 'stdio') {
    return {
      command: process.execPath,
      args: [
        join(import.meta.dir, 'fixtures/batching-server.ts'),
      ],
    };
  }
  const http = serveBatches();
  onCleanup(() => http.stop(true));
  return {
    type: 'http',
    url: `http://127.0.0.1:${http.port}/mcp`,
  };
}

describe('a server that answers in batches', () => {
  it.each([
    'stdio',
    'http',
  ] as const)('is understood over %s', async (transport) => {
    const connection = await connectTo(target(transport));
    expect(connection.server.protocolVersion).toBe('2025-03-26');
    const lines: unknown[] = [];
    connection.onNotification(McpNotification.Message, ({ data }) => lines.push(data));
    expect(
      await connection.call(
        'echo',
        {},
        {
          signal: new AbortController().signal,
          idempotencyKey: 'k',
        },
      ),
    ).toMatchObject(said('a [batched]\n\nanswer: ü'));
    expect(lines).toEqual([
      'tools/call',
    ]);
  });
});

describe('withoutBatches', () => {
  /** The text a stream comes out as when it arrives in pieces of `size` bytes. */
  async function through(text: string, size: number): Promise<string> {
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) {
          controller.enqueue(bytes.slice(at, at + size));
        }
        controller.close();
      },
    });
    return withoutBatches(
      new Response(body, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
        },
      }),
    ).text();
  }

  const single = `: a comment\n\nid: 1\ndata: ${JSON.stringify(note(1))}\n\n`;
  const batch = `event: message\r\nid: 2\r\ndata: [${JSON.stringify(note(2))},\r\ndata: ${JSON.stringify(note(3))}]\r\n\r\n`;

  it.each([
    1,
    2,
    7,
    1e4,
  ])('takes an event apart and leaves the rest, in pieces of %d', async (size) => {
    expect(await through(`${single}${batch}data: unfinished`, size)).toBe(
      `${single}event: message\ndata: ${JSON.stringify(note(2))}\n\nevent: message\nid: 2\ndata: ${JSON.stringify(note(3))}\n\ndata: unfinished`,
    );
  });

  it.each([
    '\n\n',
    '\r\n\r\n',
    '\r\r',
    '\n\r\n',
    '\r\n\n',
    '\n\r',
  ])('gives back an event that ends in %j before the next one comes', async (end) => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(`data: 1${end}`)),
    });
    const reader = withoutBatches(
      new Response(body, {
        headers: {
          'content-type': 'text/event-stream',
        },
      }),
    ).body?.getReader();
    const { value } = (await reader?.read()) ?? {};
    expect(new TextDecoder().decode(value)).toBe(`data: 1${end}`);
    await reader?.cancel();
  });

  it('leaves what is no batch as it is', async () => {
    for (const text of [
      'data: [not json\n\n',
      'data: []\n\n',
      'data: 1\r\n\r\ndata: 2\n\r\n',
    ]) {
      expect(await through(text, 1e4)).toBe(text);
      expect(await through(text, 1)).toBe(text);
    }
    const json = Response.json([]);
    expect(withoutBatches(json)).toBe(json);
  });
});

describe('BatchReadBuffer', () => {
  const text = `${JSON.stringify(note(1))}\n[${JSON.stringify(note(2))},${JSON.stringify(note(3))}]\r\n${JSON.stringify(note(4))}\n`;

  it.each([
    1,
    5,
    1e4,
  ])('gives one message at a time, in pieces of %d', (size) => {
    const buffer = new BatchReadBuffer();
    const bytes = Buffer.from(text);
    const seen: unknown[] = [];
    for (let at = 0; at < bytes.length; at += size) {
      buffer.append(bytes.subarray(at, at + size));
      for (let next = buffer.readMessage(); next !== null; next = buffer.readMessage()) {
        seen.push(next);
      }
    }
    expect(seen).toEqual(
      [
        1,
        2,
        3,
        4,
      ].map(note),
    );
  });

  it('refuses a message with no end', () => {
    const buffer = new BatchReadBuffer();
    const chunk = Buffer.alloc(6e6, 'x');
    buffer.append(chunk);
    expect(() => buffer.append(chunk)).toThrow('longer than');
  });
});
