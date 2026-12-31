/**
 * The keeper's control lines. They share the host's socket with the agent's
 * ACP stream; a control line is a JSON object with a `keeper` key, which no
 * JSON-RPC message has.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

/** A receipt must match the saved secret without exposing it on disk. */
export function keeperReceipt(token: string): string {
  return createHash('sha256').update('keeper stopped\0').update(token).digest('hex');
}

/** Authenticates saved process identities without exposing the token on disk. */
export function keeperProcsTag(token: string): string {
  return createHash('sha256').update('keeper procs\0').update(token).digest('hex');
}

export const ProcessIdentitySchema = z.object({
  pid: z.number().int().positive(),
  started: z.string().min(1),
});

export const KeeperProcsSchema = z.object({
  version: z.literal(1),
  tag: z.string().length(64),
  platform: z.enum([
    'posix',
    'win32',
  ]),
  keeper: ProcessIdentitySchema,
  group: z.number().int().positive().nullable(),
  agentStarted: z.string().min(1).nullable(),
  processes: z.array(ProcessIdentitySchema),
});

export type ProcessIdentity = z.infer<typeof ProcessIdentitySchema>;
export type KeeperProcs = z.infer<typeof KeeperProcsSchema>;

//#region Schemas

/** @public Host → keeper. */
export const KeeperHostLineSchema = z.discriminatedUnion('keeper', [
  /** The first line on every connection. */
  z.object({
    keeper: z.literal('hello'),
    /** Stop without taking over the ACP stream. */
    stop: z.boolean().optional(),
    token: z.string(),
    whenHostExits: z.enum([
      'keep',
      'stop',
    ]),
  }),
  /**
   * Serve the bridge at `target` on a loopback port the keeper owns. The same
   * `path` again keeps the port and points it at the new target.
   */
  z.object({
    keeper: z.literal('reach'),
    id: z.string(),
    path: z.string().startsWith('/'),
    target: z.string().url(),
  }),
  /** Start the agent. */
  z.object({
    keeper: z.literal('launch'),
    id: z.string(),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    cwd: z.string().optional(),
  }),
  /** Stop the agent's process tree and exit. */
  z.object({
    keeper: z.literal('stop'),
  }),
  /**
   * This host lets go without adopting the agent: whatever exit policy its
   * hello set, the agent keeps running for a later host.
   */
  z.object({
    keeper: z.literal('release'),
  }),
]);

/** @public Keeper → host. */
export const KeeperLineSchema = z.discriminatedUnion('keeper', [
  z.object({
    keeper: z.literal('welcome'),
    agent: z.enum([
      'running',
      'none',
    ]),
  }),
  z.object({
    keeper: z.literal('reached'),
    id: z.string(),
    url: z.string().url(),
  }),
  z.object({
    keeper: z.literal('launched'),
    id: z.string(),
  }),
  z.object({
    keeper: z.literal('error'),
    id: z.string(),
    message: z.string(),
  }),
  /** The agent's stderr. */
  z.object({
    keeper: z.literal('stderr'),
    data: z.string(),
  }),
]);

/** @public What the keeper reads from its stdin when it starts. */
export const KeeperConfigSchema = z.object({
  /** Unix socket path or Windows named pipe the keeper listens on. */
  address: z.string(),
  token: z.string().min(16),
  /** Where the keeper logs, and the agent's stderr goes while no host is attached. */
  log: z.string(),
  recorded: z.boolean().optional(),
  logDetachedStderr: z.boolean().optional(),
  /**
   * How long the agent may run with no host attached; 0 = no limit. Left out, only an
   * agent nobody is likely to come back for is stopped: see `abandonedAfter`.
   */
  detachedTimeoutMs: z.number().int().min(0).optional(),
  /** When an agent with no host counts as abandoned, unless `detachedTimeoutMs` is given. */
  abandonedAfter: z.object({
    /** It was never prompted: its host died as it started it. */
    unpromptedMs: z.number().int().min(1),
    /** It was, and has sent nothing for this long. */
    silentMs: z.number().int().min(1),
  }),
});

/** @public */
export type KeeperHostLine = z.infer<typeof KeeperHostLineSchema>;
/** @public */
export type KeeperLine = z.infer<typeof KeeperLineSchema>;
/** @public */
export type KeeperConfig = z.infer<typeof KeeperConfigSchema>;

//#endregion

//#region Helpers

/** Whether a line is a keeper control line rather than a JSON-RPC message. */
export function isControlLine(line: string): boolean {
  return line.startsWith('{"keeper":');
}

/** Split a byte stream's text into lines, keeping the unterminated tail. */
export class LineSplitter {
  private carry = '';
  private readonly decoder = new TextDecoder();

  push(chunk: Uint8Array): string[] {
    this.carry += this.decoder.decode(chunk, {
      stream: true,
    });
    const lines = this.carry.split('\n');
    this.carry = lines.pop() ?? '';
    return lines.filter((line) => line.length > 0);
  }
}

//#endregion
