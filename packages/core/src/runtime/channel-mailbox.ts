import type { Channel, Item } from '@noetic-tools/types';
import { Result } from 'better-result';
import { jsonDigest } from '../util/json-digest';
import type {
  ChannelError,
  ChannelReceipt,
  ChannelReply,
  ChannelRoute,
  ChannelSend,
  DurableChannelOptions,
} from './channel-contract';
import { channelIO, channelRefused, jsonPayload } from './channel-contract';

export interface Entry<R> {
  receipt: ChannelReceipt;
  route: ChannelRoute;
  issuedAt: number;
  items?: readonly Item[];
  digest: string;
  fence: number;
  until?: number;
  attempts: number;
  request?: Request<R>;
}

interface Mailbox<R> {
  entries: Entry<R>[];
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
    const allowed = await channelIO(() => this.host.allowed(route, 'publish'));
    if (allowed.isErr()) {
      return Result.err(allowed.error);
    }
    if (!allowed.value) {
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

  admit(input: ChannelSend, request?: Request<R>): Promise<Result<ChannelReceipt, ChannelError>> {
    return Result.gen(async function* () {
      if (!this.ready) {
        return channelRefused('unsupported');
      }
      const parsed = await this.queue.schema.safeParseAsync(input.payload);
      if (!parsed.success) {
        return channelRefused('payload');
      }
      const payload = yield* jsonPayload(parsed.data, this.host.maxPayloadBytes);
      const digest = await jsonDigest(payload);
      const { route, issuedAt } = input;
      const id = JSON.stringify([
        this.key,
        input.executionId,
        input.callId,
      ]);
      const replay =
        request && (yield* Result.await(this.read())).entries.some((row) => row.receipt.id === id);
      if (!replay) {
        if (!(yield* Result.await(channelIO(() => this.host.allowed(route, 'send'))))) {
          return channelRefused('denied');
        }
        if (
          request &&
          !(yield* Result.await(
            channelIO(async () => this.host.requests?.independent(route, request.caller.threadId)),
          ))
        ) {
          return channelRefused('unsupported');
        }
      }
      if (!(yield* Result.await(channelIO(() => this.host.ensureWake())))) {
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
        if (replay) {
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
          payload,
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
    }, this);
  }

  /** Disable future intake and settle any outstanding requests under the route fence. */
  revoke(route: ChannelRoute): Promise<Result<Entry<R>[], ChannelError>> {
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
  async destinations(): Promise<Result<string[], ChannelError>> {
    return (await this.read()).map(({ entries }) => [
      ...new Set(entries.filter(awaitingIntake).map((row) => row.route.to)),
    ]);
  }

  async claim(to: string): Promise<Result<Entry<R> | undefined, ChannelError>> {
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
      const next: Entry<R> =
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
              fence: head.fence + 1,
              until: now + this.host.leaseMs,
            };
      return stored(replace(box, head, next), next);
    });
  }

  /** Record that intake may have reached the receiver before crossing that boundary. */
  start(claim: Entry<R>): Promise<Result<Entry<R>, ChannelError>> {
    return this.edit((box) => {
      const current = this.claimHeld(box, claim);
      if (!current) {
        return channelRefused('stale');
      }
      const next = {
        ...current,
        attempts: current.attempts + 1,
      };
      return stored(replace(box, current, next), next);
    });
  }

  async canAccept(claim: Entry<R>): Promise<Result<boolean, ChannelError>> {
    return (await this.read()).map((box) => this.claimHeld(box, claim) !== undefined);
  }

  private claimHeld(box: Mailbox<R>, claim: Entry<R>): Entry<R> | undefined {
    const current = box.entries.find((row) => row.receipt.id === claim.receipt.id);
    const now = this.now();
    if (
      current &&
      current.fence === claim.fence &&
      (current.until ?? 0) > now &&
      !current.request?.terminal &&
      (!current.request || current.request.deadline > now) &&
      box.routes.some((row) => sameRoute(row, claim.route))
    ) {
      return current;
    }
    return undefined;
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

  fence(id: string): Promise<Result<Entry<R>, ChannelError>> {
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

  ack(claim: Entry<R>, receipt: ChannelReceipt): Promise<Result<ChannelReceipt, ChannelError>> {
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
          items: undefined,
          receipt,
          until: undefined,
        }),
        receipt,
      );
    });
  }

  async enabled(route: ChannelRoute): Promise<Result<boolean, ChannelError>> {
    return (await this.read()).map(({ routes }) => routes.some((row) => sameRoute(row, route)));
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
        ...(this.host.requests
          ? [
              this.host.requests.maxOutstanding,
            ]
          : []),
      ].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    );
  }

  async read(): Promise<Result<Mailbox<R>, ChannelError>> {
    return (await this.raw()).map((box) => box ?? empty());
  }

  private raw() {
    return channelIO(() => this.host.storage.get<Mailbox<R>>(this.key));
  }

  async edit<V>(
    change: (box: Mailbox<R>) => Result<
      {
        box: Mailbox<R>;
        value: V;
      },
      ChannelError
    >,
  ): Promise<Result<V, ChannelError>> {
    const { storage } = this.host;
    const swap = storage.swap?.bind(storage);
    if (!this.ready || !swap) {
      return channelRefused('unsupported');
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const read = await this.raw();
      if (read.isErr()) {
        return Result.err(read.error);
      }
      const raw = read.value;
      const box = raw ?? empty<R>();
      const result = change(box);
      if (result.isErr()) {
        return Result.err(result.error);
      }
      const next = result.value;
      const saved = await channelIO(() =>
        box === next.box ? Promise.resolve(true) : swap(this.key, raw, next.box),
      );
      if (saved.isErr()) {
        return Result.err(saved.error);
      }
      if (saved.value) {
        return Result.ok(next.value);
      }
    }
    return channelRefused('busy');
  }
}

function empty<R>(): Mailbox<R> {
  return {
    entries: [],
    routes: [],
    retired: [],
    cutoff: 0,
  };
}

export function stored<R, V>(
  box: Mailbox<R>,
  value: V,
): Result<
  {
    box: Mailbox<R>;
    value: V;
  },
  ChannelError
> {
  return Result.ok({
    box,
    value,
  });
}

export function replace<R>(box: Mailbox<R>, prior: Entry<R>, next: Entry<R>): Mailbox<R> {
  return {
    ...box,
    entries: box.entries.map((entry) => (entry === prior ? next : entry)),
  };
}

export function awaitingIntake<R>(entry: Entry<R>): boolean {
  return entry.receipt.status === 'pending' || entry.receipt.status === 'blocked';
}

function live<R>(entry: Entry<R>): boolean {
  return awaitingIntake(entry) || Boolean(entry.request && !entry.request.terminal);
}

function withTerminal<R>(row: Entry<R>, result: ChannelReply<R>, now: number): Entry<R> {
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
