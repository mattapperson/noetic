import type { Channel, Item } from '@noetic-tools/types';
import { Result } from 'better-result';
import { jsonDigest } from '../util/json-digest';
import type {
  ChannelEnvelope,
  ChannelError,
  ChannelReceipt,
  ChannelReply,
  ChannelRoute,
  ChannelSend,
  DurableChannelOptions,
} from './channel-contract';
import { channelRefused, jsonPayload } from './channel-contract';

export interface Entry<T, R> {
  receipt: ChannelReceipt;
  route: ChannelRoute;
  issuedAt: number;
  envelope?: ChannelEnvelope<T>;
  items?: readonly Item[];
  digest: string;
  fence: number;
  until?: number;
  attempts: number;
  request?: Request<R>;
}

interface Mailbox<T, R> {
  entries: Entry<T, R>[];
  routes: ChannelRoute[];
  retired: Array<
    readonly [
      string,
      string,
    ]
  >;
  cutoff: number;
}

export interface Request<R> {
  caller: {
    threadId: string;
    executionId: string;
  };
  deadline: number;
  ready: boolean;
  terminal?: ChannelReply<R>;
  delivered?: true;
}

export class ChannelMailbox<T, R> {
  private readonly key: string;
  private readonly now: () => number;

  constructor(
    private readonly queue: Channel<T>,
    private readonly host: DurableChannelOptions<T, R>,
  ) {
    this.key =
      'channel:' +
      JSON.stringify([
        host.owner,
        queue.name,
      ]);
    this.now = host.now ?? Date.now;
  }

  /** Register a host-authorized route. A version may never change its meaning. */
  async publish(route: ChannelRoute): Promise<Result<ChannelRoute, ChannelError>> {
    if (!(await this.host.allowed(route, 'publish'))) {
      return channelRefused('denied');
    }
    return this.edit((box) => {
      const current = box.routes.find((row) => row.id === route.id);
      if (current) {
        return sameRoute(current, route) ? stored(box, current) : channelRefused('denied');
      }
      if (box.retired.some(([id, version]) => id === route.id && version === route.version)) {
        return channelRefused('stale');
      }
      return stored(
        {
          ...box,
          routes: [
            ...box.routes,
            route,
          ],
        },
        route,
      );
    });
  }

  async admit(
    input: ChannelSend,
    request?: Request<R>,
  ): Promise<Result<ChannelReceipt, ChannelError>> {
    if (!this.ready) {
      return channelRefused('unsupported');
    }
    const parsed = await this.queue.schema.safeParseAsync(input.payload);
    if (!parsed.success) {
      return channelRefused('payload');
    }
    const payload = jsonPayload(parsed.data, this.host.maxPayloadBytes);
    if (payload.isErr()) {
      return Result.err(payload.error);
    }
    const digest = await jsonDigest(payload.value);
    const { route, issuedAt } = input;
    const id = JSON.stringify([
      this.key,
      input.executionId,
      input.callId,
    ]);
    const known = request && (await this.read()).entries.some((row) => row.receipt.id === id);
    if (!known) {
      if (!(await this.host.allowed(route, 'send'))) {
        return channelRefused('denied');
      }
      if (request && !(await this.host.requests?.independent(route, request.caller.threadId))) {
        return channelRefused('unsupported');
      }
    }
    if (!(await this.host.ensureWake())) {
      return channelRefused('wake');
    }
    return this.edit((box) => {
      const prior = box.entries.find((row) => row.receipt.id === id);
      if (prior) {
        if (
          !sameRoute(prior.route, route) ||
          prior.issuedAt !== issuedAt ||
          prior.request?.deadline !== request?.deadline ||
          prior.digest !== digest
        ) {
          return channelRefused('denied');
        }
        return stored(box, prior.receipt);
      }
      if (known) {
        return channelRefused('stale');
      }
      if (!Number.isSafeInteger(issuedAt) || issuedAt < box.cutoff || issuedAt > this.now()) {
        return channelRefused('stale');
      }
      if (!box.routes.some((row) => sameRoute(row, route))) {
        return channelRefused('denied');
      }
      if (
        box.entries.length >= this.host.maxReceipts ||
        box.entries.filter(live).length >= (this.queue.capacity ?? 1000)
      ) {
        return channelRefused('full');
      }
      if (request) {
        if (!Number.isSafeInteger(request.deadline) || request.deadline <= this.now()) {
          return channelRefused('stale');
        }
        const edges = box.entries.flatMap((row) =>
          row.request && !row.request.terminal
            ? [
                [
                  row.request.caller.threadId,
                  row.route.to,
                ] as const,
              ]
            : [],
        );
        if (edges.length >= (this.host.requests?.maxOutstanding ?? 0)) {
          return channelRefused('full');
        }
        if (closesCycle(edges, request.caller.threadId, route.to)) {
          return channelRefused('cycle');
        }
      }
      const receipt: ChannelReceipt = {
        id,
        status: 'pending',
      };
      const envelope = {
        id,
        route,
        origin: route.from,
        payload: payload.value,
      };
      return stored(
        {
          ...box,
          entries: [
            ...box.entries,
            {
              receipt,
              route,
              issuedAt,
              envelope,
              items: this.host.items(envelope),
              digest,
              fence: 0,
              attempts: 0,
              request,
            },
          ],
        },
        receipt,
      );
    });
  }

  /** Disable future intake and settle any outstanding requests under the route fence. */
  revoke(route: ChannelRoute): Promise<Result<Entry<T, R>[], ChannelError>> {
    return this.edit((box) => {
      const entries = box.entries.map((row) =>
        sameRoute(row.route, route)
          ? withTerminal(
              row,
              {
                status: 'revoked',
              },
              this.now(),
            )
          : row,
      );
      const routes = box.routes.filter((row) => !sameRoute(row, route));
      const retired = box.retired.some(
        ([id, version]) => id === route.id && version === route.version,
      )
        ? box.retired
        : [
            ...box.retired,
            [
              route.id,
              route.version,
            ] as const,
          ];
      return stored(
        {
          ...box,
          routes,
          retired,
          entries,
        },
        entries.filter((row) => awaitingIntake(row) && sameRoute(row.route, route)),
      );
    });
  }

  /** Prune receipts after the last authorized replay; earlier IDs can never enter again. */
  prune(before: number): Promise<Result<number, ChannelError>> {
    return this.edit((box) => {
      if (!Number.isSafeInteger(before) || before > this.now()) {
        return channelRefused('stale');
      }
      const cutoff = Math.max(box.cutoff, before);
      const entries = box.entries.filter(
        (entry) =>
          live(entry) || (entry.request && !entry.request.delivered) || entry.issuedAt >= cutoff,
      );
      return stored(
        {
          ...box,
          cutoff,
          entries,
        },
        box.entries.length - entries.length,
      );
    });
  }

  /** Destinations with outstanding work, in admission order. Reading never consumes a message. */
  async destinations(): Promise<string[]> {
    return [
      ...new Set((await this.read()).entries.filter(awaitingIntake).map((row) => row.route.to)),
    ];
  }

  async claim(to: string): Promise<Result<Entry<T, R> | undefined, ChannelError>> {
    return this.edit((box) => {
      const head = box.entries.find((row) => row.route.to === to && awaitingIntake(row));
      const now = this.now();
      if (
        !head ||
        (head.until ?? 0) > now ||
        (head.request && (!head.request.ready || head.request.terminal))
      ) {
        return stored(box, undefined);
      }
      if (head.receipt.status === 'blocked') {
        return stored(box, head);
      }
      const next: Entry<T, R> =
        head.attempts >= this.host.maxAttempts
          ? {
              ...head,
              receipt: {
                ...head.receipt,
                status: 'blocked',
              },
            }
          : {
              ...head,
              attempts: head.attempts + 1,
              fence: head.fence + 1,
              until: now + this.host.leaseMs,
            };
      return stored(
        replace(box, head, next),
        next.receipt.status === 'blocked'
          ? {
              ...next,
              envelope: undefined,
            }
          : next,
      );
    });
  }

  async canAccept(claim: Entry<T, R>): Promise<boolean> {
    const box = await this.read();
    const current = box.entries.find((row) => row.receipt.id === claim.receipt.id);
    return Boolean(
      current &&
        current.fence === claim.fence &&
        (current.until ?? 0) > this.now() &&
        !current.request?.terminal &&
        (!current.request || current.request.deadline > this.now()) &&
        box.routes.some((row) => sameRoute(row, claim.route)),
    );
  }

  markReady(id: string): Promise<Result<boolean, ChannelError>> {
    return this.edit((box) => {
      const row = box.entries.find((entry) => entry.receipt.id === id);
      if (!row?.request) {
        return channelRefused('stale');
      }
      if (row.request.ready) {
        return stored(box, true);
      }
      return stored(
        replace(box, row, {
          ...row,
          request: {
            ...row.request,
            ready: true,
          },
        }),
        true,
      );
    });
  }

  settle(
    id: string,
    terminal: ChannelReply<R>,
    route?: ChannelRoute,
  ): Promise<Result<ChannelReply<R>, ChannelError>> {
    return this.edit((box) => {
      const row = box.entries.find((entry) => entry.receipt.id === id);
      if (!row?.request) {
        return channelRefused('stale');
      }
      if (row.request.terminal) {
        // A caller replay reads through the normal, separately authorized path.
        if (terminal.status === 'reply') {
          return channelRefused('stale');
        }
        const { status } = row.request.terminal;
        return status === 'reply'
          ? channelRefused('stale')
          : stored(box, {
              status,
            });
      }
      if (route && !box.routes.some((current) => sameRoute(current, route))) {
        return channelRefused('denied');
      }
      const next = withTerminal(row, terminal, this.now());
      return stored(replace(box, row, next), next.request?.terminal ?? terminal);
    });
  }

  fence(id: string): Promise<Result<Entry<T, R>, ChannelError>> {
    return this.edit((box) => {
      const current = box.entries.find((row) => row.receipt.id === id);
      if (!current) {
        return channelRefused('stale');
      }
      if (!awaitingIntake(current)) {
        return stored(box, current);
      }
      const next = {
        ...current,
        fence: current.fence + 1,
      };
      return stored(replace(box, current, next), next);
    });
  }

  ack(claim: Entry<T, R>, receipt: ChannelReceipt): Promise<Result<ChannelReceipt, ChannelError>> {
    return this.edit((box) => {
      const current = box.entries.find((row) => row.receipt.id === receipt.id);
      if (!current || current.fence !== claim.fence) {
        return channelRefused('stale');
      }
      if (!awaitingIntake(current)) {
        return stored(box, current.receipt);
      }
      return stored(
        replace(box, current, {
          ...current,
          envelope: undefined,
          items: undefined,
          receipt,
          until: undefined,
        }),
        receipt,
      );
    });
  }

  async enabled(route: ChannelRoute): Promise<boolean> {
    return (await this.read()).routes.some((row) => sameRoute(row, route));
  }

  private get ready(): boolean {
    const { leaseMs, maxAttempts, maxPayloadBytes, maxReceipts } = this.host;
    return (
      this.queue.mode === 'queue' &&
      this.host.storage.swap !== undefined &&
      [
        leaseMs,
        maxAttempts,
        maxPayloadBytes,
        maxReceipts,
        this.queue.capacity ?? 1000,
      ].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    );
  }

  async read(): Promise<Mailbox<T, R>> {
    return (await this.host.storage.get<Mailbox<T, R>>(this.key)) ?? empty();
  }

  async edit<V>(
    change: (box: Mailbox<T, R>) => Result<
      {
        box: Mailbox<T, R>;
        value: V;
      },
      ChannelError
    >,
  ): Promise<Result<V, ChannelError>> {
    const { storage } = this.host;
    if (!this.ready || !storage.swap) {
      return channelRefused('unsupported');
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const raw = await storage.get<Mailbox<T, R>>(this.key);
      const box = raw ?? empty<T, R>();
      const result = change(box);
      if (result.isErr()) {
        return Result.err(result.error);
      }
      const next = result.value;
      if (box === next.box || (await storage.swap(this.key, raw, next.box))) {
        return Result.ok(next.value);
      }
    }
    return channelRefused('busy');
  }
}

function empty<T, R>(): Mailbox<T, R> {
  return {
    entries: [],
    routes: [],
    retired: [],
    cutoff: 0,
  };
}

export function stored<T, R, V>(
  box: Mailbox<T, R>,
  value: V,
): Result<
  {
    box: Mailbox<T, R>;
    value: V;
  },
  ChannelError
> {
  return Result.ok({
    box,
    value,
  });
}

export function replace<T, R>(
  box: Mailbox<T, R>,
  prior: Entry<T, R>,
  next: Entry<T, R>,
): Mailbox<T, R> {
  return {
    ...box,
    entries: box.entries.map((entry) => (entry === prior ? next : entry)),
  };
}

export function awaitingIntake<T, R>(entry: Entry<T, R>): boolean {
  return entry.receipt.status === 'pending' || entry.receipt.status === 'blocked';
}

function live<T, R>(entry: Entry<T, R>): boolean {
  return awaitingIntake(entry) || Boolean(entry.request && !entry.request.terminal);
}

function withTerminal<T, R>(row: Entry<T, R>, result: ChannelReply<R>, now: number): Entry<T, R> {
  const request = row.request;
  if (!request || request.terminal) {
    return row;
  }
  return {
    ...row,
    request: {
      ...request,
      terminal:
        request.deadline <= now
          ? {
              status: 'expired',
            }
          : result,
    },
  };
}

function sameRoute(left: ChannelRoute, right: ChannelRoute): boolean {
  return (
    left.id === right.id &&
    left.version === right.version &&
    left.from === right.from &&
    left.to === right.to &&
    left.entry === right.entry &&
    left.revision === right.revision
  );
}

/** Detect a new edge closing any path back to its caller. */
export function closesCycle(
  edges: ReadonlyArray<
    readonly [
      string,
      string,
    ]
  >,
  from: string,
  to: string,
): boolean {
  const seen = new Set<string>();
  const pending = [
    to,
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === from) {
      return true;
    }
    if (seen.has(next)) {
      continue;
    }
    seen.add(next);
    for (const [caller, receiver] of edges) {
      if (caller === next) {
        pending.push(receiver);
      }
    }
  }
  return false;
}
