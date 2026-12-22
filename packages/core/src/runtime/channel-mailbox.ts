import type { Channel, Item, StorageGuard } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { Result } from 'better-result';
import { jsonDigest } from '../util/json';
import type {
  ChannelError,
  ChannelReceipt,
  ChannelReply,
  ChannelRoute,
  ChannelSend,
  DurableChannelOptions,
} from './channel-contract';
import { channelIO, channelRefused, jsonPayload } from './channel-contract';
import { isContextThread } from './durable/invocations';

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
  /** The execution that sent a message with its context. A request has its `caller`. */
  sender?: Caller;
}

/** An execution that can replay what it sent. */
interface Caller {
  threadId: string;
  executionId: string;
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
  caller: Caller;
  deadline: number;
  ready: boolean;
  /** The caller polls for the outcome: it holds no call that a signal could wake. */
  poll?: true;
  terminal?: ChannelReply<R>;
  delivered?: true;
}

/** A checked send on its way into the mailbox. */
interface Admission<T, R> {
  id: string;
  route: ChannelRoute;
  issuedAt: number;
  payload: T;
  digest: string;
  request?: Request<R>;
  sender?: Caller;
  /** The mailbox held this request before the send was checked. */
  replay: boolean;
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
  async publish(input: ChannelRoute): Promise<Result<ChannelRoute, ChannelError>> {
    const route = {
      ...input,
    };
    if (!isContextThread(route.to)) {
      return channelRefused('unsupported');
    }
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

  admit(
    input: ChannelSend,
    request?: Request<R>,
    writer?: StorageGuard,
  ): Promise<Result<ChannelReceipt, ChannelError>> {
    const { issuedAt, executionId, callId } = input;
    const route = {
      ...input.route,
    };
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
      const id = JSON.stringify([
        this.key,
        executionId,
        callId,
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
      const admission = {
        id,
        route,
        issuedAt,
        payload,
        digest,
        request,
        ...(writer && !request
          ? {
              sender: {
                threadId: route.from,
                executionId,
              },
            }
          : {}),
        replay: replay === true,
      };
      return this.edit((box) => this.enter(box, admission, writer), writer);
    }, this);
  }

  /** Add a send to the mailbox as it was just read, or answer with the receipt it already has. */
  private enter(
    box: Mailbox<R>,
    admission: Admission<T, R>,
    writer?: StorageGuard,
  ): Edit<R, ChannelReceipt> {
    const { id, route, issuedAt, payload, digest, request, sender, replay } = admission;
    const terminal = request?.terminal;
    const prior = box.entries.find((row) => row.receipt.id === id);
    if (prior) {
      if (!sameSend(prior, admission)) {
        return channelRefused('denied');
      }
      if (!terminal || prior.request?.terminal) {
        return stored(box, prior.receipt);
      }
      return stored(replace(box, prior, withTerminal(prior, terminal, this.now())), prior.receipt);
    }
    if (replay || !this.admits(box, issuedAt)) {
      return channelRefused('stale');
    }
    if (!box.routes.some((row) => sameRoute(row, route))) {
      return channelRefused('denied');
    }
    // A request that is already over takes a receipt, but no place in the queue.
    const isFull = !terminal && box.entries.filter(live).length >= (this.queue.capacity ?? 1000);
    if (box.entries.length >= this.host.maxReceipts || isFull) {
      return channelRefused('full');
    }
    const refusal = request && this.requestRefusal(box, request, route);
    if (refusal) {
      return channelRefused(refusal);
    }
    const receipt: ChannelReceipt = {
      id,
      status: terminal ? 'withdrawn' : 'pending',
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
            items: terminal ? undefined : this.host.items(envelope),
            digest,
            fence: 0,
            attempts: 0,
            request,
            sender,
          },
        ],
      },
      receipt,
      request && this.before(request.deadline, writer),
    );
  }

  /** Whether a send issued at `issuedAt` is neither from the future nor from before the receipts kept. */
  private admits(box: Mailbox<R>, issuedAt: number): boolean {
    return Number.isSafeInteger(issuedAt) && issuedAt >= box.cutoff && issuedAt <= this.now();
  }

  /** Why the mailbox cannot take a new request on `route`, if it cannot. */
  private requestRefusal(
    box: Mailbox<R>,
    request: Request<R>,
    route: ChannelRoute,
  ): ChannelError['reason'] | undefined {
    if (!Number.isSafeInteger(request.deadline) || request.deadline <= this.now()) {
      return 'stale';
    }
    if (request.terminal) {
      return undefined;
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
      return 'full';
    }
    if (closesCycle(edges, request.caller.threadId, route.to)) {
      return 'cycle';
    }
    return undefined;
  }

  /** Disable future intake and settle any outstanding requests under the route fence. */
  revoke(route: ChannelRoute): Promise<Result<Entry<R>[], ChannelError>> {
    return this.edit((box) => {
      const now = this.now();
      let deadline = Number.POSITIVE_INFINITY;
      const entries = box.entries.map((row) => {
        if (!sameRoute(row.route, route) || !row.request || row.request.terminal) {
          return row;
        }
        if (row.request.deadline > now) {
          deadline = Math.min(deadline, row.request.deadline);
        }
        return withTerminal(
          row,
          {
            status: 'revoked',
          },
          now,
        );
      });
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
        Number.isFinite(deadline) ? this.before(deadline) : undefined,
      );
    });
  }

  /**
   * Prune receipts after the last authorized replay; earlier IDs can never enter again.
   * What an execution sent is kept until it closes, since until then it can replay the send.
   */
  prune(before: number): Promise<Result<number, ChannelError>> {
    return this.edit((box) =>
      Result.gen(async function* () {
        if (!Number.isSafeInteger(before) || before > this.now()) {
          return channelRefused('stale');
        }
        const cutoff = Math.max(box.cutoff, before);
        const entries: Entry<R>[] = [];
        for (const entry of box.entries) {
          if (
            live(entry) ||
            entry.issuedAt >= cutoff ||
            owesReply(entry) ||
            (yield* Result.await(this.canReplay(entry)))
          ) {
            entries.push(entry);
          }
        }
        return stored(
          {
            ...box,
            cutoff,
            entries,
          },
          box.entries.length - entries.length,
        );
      }, this),
    );
  }

  /** True while the execution that sent `entry` could send it again. */
  private canReplay({ request, sender }: Entry<R>): Promise<Result<boolean, ChannelError>> {
    const caller = request?.caller ?? sender;
    const requests = this.host.requests;
    if (!caller || !requests) {
      return Promise.resolve(Result.ok(request !== undefined));
    }
    return channelIO(
      async () => !(await requests.callerClosed(caller.threadId, caller.executionId)),
    );
  }

  /** True while a sweep still has a message to hand over or a reply to deliver. */
  async hasWork(): Promise<Result<boolean, ChannelError>> {
    return (await this.read()).map(({ entries }) =>
      entries.some((row) => awaitingIntake(row) || owesReply(row)),
    );
  }

  async find(id: string): Promise<Result<Entry<R> | undefined, ChannelError>> {
    return (await this.read()).map(({ entries }) => entries.find((row) => row.receipt.id === id));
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

  /** The recipient checks dispatch authority in the same write as its acceptance. */
  intakeGuard(claim: Entry<R>): StorageGuard {
    return {
      key: this.key,
      check: (value) =>
        value !== null && this.claimHeld(frameworkCast<Mailbox<R>>(value), claim) !== undefined,
    };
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

  markReady(id: string, writer?: StorageGuard): Promise<Result<boolean, ChannelError>> {
    return this.edit((box) => {
      const row = box.entries.find((entry) => entry.receipt.id === id);
      if (!row?.request) {
        return channelRefused('stale');
      }
      if (row.request.ready) {
        return stored(box, true);
      }
      if (row.request.terminal || row.request.deadline <= this.now()) {
        return stored(box, false);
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
        this.before(row.request.deadline, writer),
      );
    }, writer);
  }

  settle(
    id: string,
    terminal: ChannelReply<R>,
    receiver?: {
      route: ChannelRoute;
      writer: StorageGuard;
    },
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
      if (receiver && !box.routes.some((route) => sameRoute(route, receiver.route))) {
        return channelRefused('denied');
      }
      const next = withTerminal(row, terminal, this.now());
      const outcome = next.request?.terminal ?? terminal;
      const guard =
        outcome.status === 'expired'
          ? undefined
          : this.before(row.request.deadline, receiver?.writer);
      return stored(replace(box, row, next), outcome, guard);
    });
  }

  private before(deadline: number, writer?: StorageGuard): StorageGuard {
    return {
      key: writer?.key ?? this.key,
      check: (value) => this.now() < deadline && (writer?.check(value) ?? true),
    };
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
      this.host.storage.swapGuarded !== undefined &&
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
    return channelIO(async () =>
      structuredClone(await this.host.storage.get<Mailbox<R>>(this.key)),
    );
  }

  async edit<V>(
    change: (box: Mailbox<R>) => Edit<R, V> | Promise<Edit<R, V>>,
    writer?: StorageGuard,
  ): Promise<Result<V, ChannelError>> {
    const { storage } = this.host;
    const swap = storage.swap?.bind(storage);
    const swapGuarded = storage.swapGuarded?.bind(storage);
    if (!this.ready || !swap || !swapGuarded) {
      return channelRefused('unsupported');
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const read = await this.raw();
      if (read.isErr()) {
        return Result.err(read.error);
      }
      const raw = read.value;
      const box = raw ?? empty<R>();
      const result = await change(box);
      if (result.isErr()) {
        return Result.err(result.error);
      }
      const next = result.value;
      if (box === next.box) {
        return Result.ok(next.value);
      }
      const guard = next.guard ?? writer;
      const saved = await channelIO(() => {
        const snapshot = structuredClone(next.box);
        return guard
          ? swapGuarded({
              key: this.key,
              prev: raw,
              next: snapshot,
              guard,
            })
          : swap(this.key, raw, snapshot);
      });
      if (saved.isErr()) {
        return Result.err(saved.error);
      }
      if (saved.value) {
        return Result.ok(next.value);
      }
      if (writer) {
        const owner = await channelIO(() => storage.get(writer.key));
        if (owner.isErr()) {
          return Result.err(owner.error);
        }
        if (!writer.check(owner.value)) {
          return channelRefused('stale');
        }
      }
    }
    return channelRefused('busy');
  }
}

type Edit<R, V> = Result<
  {
    box: Mailbox<R>;
    value: V;
    guard?: StorageGuard;
  },
  ChannelError
>;

function empty<R>(): Mailbox<R> {
  return {
    entries: [],
    routes: [],
    retired: [],
    cutoff: 0,
  };
}

export function stored<R, V>(box: Mailbox<R>, value: V, guard?: StorageGuard): Edit<R, V> {
  return Result.ok({
    box,
    value,
    guard,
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

/** True for a request whose caller has not been given its outcome. */
function owesReply<R>(entry: Entry<R>): boolean {
  return entry.request !== undefined && !entry.request.delivered;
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

/** True when `prior` was admitted from this same send. */
function sameSend<T, R>(
  prior: Entry<R>,
  { route, issuedAt, digest, request }: Admission<T, R>,
): boolean {
  return (
    sameRoute(prior.route, route) &&
    prior.issuedAt === issuedAt &&
    prior.request?.deadline === request?.deadline &&
    prior.request?.poll === request?.poll &&
    prior.digest === digest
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
