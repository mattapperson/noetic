/**
 * File-backed StorageAdapter: round-trip through the filesystem, key
 * encoding survives colon/slash-laden keys (the Checkpoint namespace
 * uses them heavily), and tmp+rename write semantics.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentHarness, callModel } from '@noetic-tools/core';
import { createFileStorage } from '../src/file-storage';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'noetic-file-storage-'));
});

afterEach(() => {
  if (existsSync(root)) {
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

describe('createFileStorage', () => {
  it('round-trips a value through set/get with a colon-laden key', async () => {
    const storage = createFileStorage({
      root,
    });
    await storage.set('execution:abc:frontier', {
      hello: 'world',
      n: 42,
    });
    const loaded = await storage.get<{
      hello: string;
      n: number;
    }>('execution:abc:frontier');
    expect(loaded).toEqual({
      hello: 'world',
      n: 42,
    });
  });

  it('get returns null for missing keys', async () => {
    const storage = createFileStorage({
      root,
    });
    expect(await storage.get<string>('does-not-exist')).toBeNull();
  });

  it('delete removes a key without erroring on a second delete', async () => {
    const storage = createFileStorage({
      root,
    });
    await storage.set('x', 1);
    await storage.delete('x');
    await storage.delete('x');
    expect(await storage.get<number>('x')).toBeNull();
  });

  it('list(prefix) filters to keys with the prefix', async () => {
    const storage = createFileStorage({
      root,
    });
    await storage.set('execution:1:snapshot', {
      a: 1,
    });
    await storage.set('execution:2:snapshot', {
      a: 2,
    });
    await storage.set('other:thing', {
      a: 3,
    });
    const keys = await storage.list('execution:');
    expect(keys.sort()).toEqual([
      'execution:1:snapshot',
      'execution:2:snapshot',
    ]);
  });

  it('creates the root directory on demand', async () => {
    const nested = path.join(root, 'deep', 'nest');
    const storage = createFileStorage({
      root: nested,
    });
    await storage.set('k', 'v');
    expect(existsSync(nested)).toBe(true);
    expect(await storage.get<string>('k')).toBe('v');
  });

  it('pretty: true writes indented JSON and swap matches across multiple updates', async () => {
    const storage = createFileStorage({
      root,
      pretty: true,
    });
    const first = {
      schemaVersion: 1,
      turnKeys: [
        'turn:0',
      ],
    };
    const second = {
      schemaVersion: 1,
      turnKeys: [
        'turn:0',
        'turn:1',
      ],
    };
    expect(await storage.swap?.('cassette:t1:meta', null, first)).toBe(true);
    const files = readdirSync(root).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    const raw = readFileSync(path.join(root, files[0]!), 'utf8');
    expect(raw).toBe(`${JSON.stringify(first, null, 2)}\n`);

    expect(await storage.swap?.('cassette:t1:meta', first, second)).toBe(true);
    expect(await storage.swap?.('cassette:t1:meta', first, second)).toBe(false);
    expect(await storage.get<typeof second>('cassette:t1:meta')).toEqual(second);
  });

  it('swap compares parsed JSON values across pretty/compact/CRLF formatting and file-backed cassette re-records', async () => {
    const prettyStore = createFileStorage({
      root,
      pretty: true,
    });
    const compactStore = createFileStorage({
      root,
      pretty: false,
    });
    const v1 = {
      schemaVersion: 1,
      turnKeys: [
        'turn:0',
      ],
    };
    const v2 = {
      schemaVersion: 1,
      turnKeys: [
        'turn:0',
        'turn:1',
      ],
    };
    expect(await prettyStore.swap?.('cassette:fmt:meta', null, v1)).toBe(true);
    // Compact adapter swaps against pretty-formatted file on disk
    expect(await compactStore.swap?.('cassette:fmt:meta', v1, v2)).toBe(true);
    // Reformat the file with CRLF + 4-space indent + reversed key order
    const metaFile = readdirSync(root).find((f) => f.includes('meta') && f.endsWith('.json'))!;
    writeFileSync(
      path.join(root, metaFile),
      '{\r\n    "turnKeys": ["turn:0", "turn:1"],\r\n    "schemaVersion": 1\r\n}\r\n',
    );
    expect(await prettyStore.swap?.('cassette:fmt:meta', v2, v1)).toBe(true);
    expect(await prettyStore.get<typeof v1>('cassette:fmt:meta')).toEqual(v1);

    // End-to-end cassette: record turn 0 with pretty: true, then re-record turn 0 and append turn 1 with pretty: false
    const cassetteRoot = path.join(root, 'cassette-e2e');
    const reply = (text: string) => ({
      items: [
        {
          id: `msg-${crypto.randomUUID()}`,
          type: 'message' as const,
          role: 'assistant' as const,
          status: 'completed' as const,
          content: [
            {
              type: 'output_text' as const,
              text,
            },
          ],
        },
      ],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
      cost: 0.001,
    });
    const h1 = new AgentHarness({
      name: 'file-cassette',
      params: {},
      agentGraph: callModel({
        id: 'm',
        model: 'mock/model',
      }),
      environment: {
        storage: {
          adapter: createFileStorage({
            root: cassetteRoot,
            pretty: true,
          }),
        },
      },
      cassette: true,
      _testCallModel: async () => reply('turn-0'),
    });
    await h1.execute('hi', {
      threadId: 'ft',
    });
    expect(
      (
        await h1.getAgentResponse({
          threadId: 'ft',
        })
      ).text,
    ).toBe('turn-0');
    await h1.close();

    const h2 = new AgentHarness({
      name: 'file-cassette',
      params: {},
      agentGraph: callModel({
        id: 'm',
        model: 'mock/model',
      }),
      environment: {
        storage: {
          adapter: createFileStorage({
            root: cassetteRoot,
            pretty: false,
          }),
        },
      },
      cassette: true,
      _testCallModel: async (req) => reply(`live-${req.items.length}`),
    });
    // Diverge turn 0 (re-record same turnKey) and append turn 1 (new turnKey)
    await h2.execute('different-prompt', {
      threadId: 'ft',
    });
    expect(
      (
        await h2.getAgentResponse({
          threadId: 'ft',
        })
      ).text,
    ).toContain('live-');
    await h2.execute('second-turn', {
      threadId: 'ft',
    });
    expect(
      (
        await h2.getAgentResponse({
          threadId: 'ft',
        })
      ).text,
    ).toContain('live-');
    await h2.close();
  });
});
