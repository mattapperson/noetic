/**
 * Change notifications from a 2026-07-28 server. It sends none on its own: the
 * client names what it wants in `subscriptions/listen`, which stays open. This
 * keeps one such stream open for a session, opens it again when it drops, and
 * says everything may have changed after a time with no stream.
 *
 * An older server sends its list changes unasked, and resource updates after
 * `resources/subscribe`.
 */

import type { McpSubscription, SubscriptionFilter } from '@modelcontextprotocol/client';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client';
import { isMethodNotFound } from './errors';
import { EventsNotification } from './events-wire';
import { pause, Waker } from './timing';
import { McpNotification } from './wire';

//#region Types

/** A listen filter with the Events extension's own field. */
export interface ChangeFilter extends SubscriptionFilter {
  eventsListChanged?: boolean;
  /** The Tasks extension's: the tasks to hear of. */
  taskIds?: string[];
}

/** What the listener needs from its session. */
export interface ChangeSource {
  listen(filter: ChangeFilter, signal: AbortSignal): Promise<McpSubscription>;
  /** Hands on a notification as if the server had sent it. */
  notify(method: string, params: Readonly<Record<string, unknown>>): void;
}

//#endregion

//#region Constants

const RETRY_MIN_MS = 1e3;
const RETRY_MAX_MS = 60e3;
/** A server that ended the stream on purpose is asked again no sooner than this. */
const GRACEFUL_RETRY_MS = 30e3;
/** A stream that stayed open this long was no failure, however it ended. */
const STEADY_MS = 10e3;

const LIST_CHANGES: ReadonlyArray<
  readonly [
    keyof ChangeFilter,
    string,
  ]
> = [
  [
    'toolsListChanged',
    McpNotification.ToolsListChanged,
  ],
  [
    'resourcesListChanged',
    McpNotification.ResourcesListChanged,
  ],
  [
    'promptsListChanged',
    McpNotification.PromptsListChanged,
  ],
  [
    'eventsListChanged',
    EventsNotification.ListChanged,
  ],
];

//#endregion

//#region Helpers

function notTaken(uri: string): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.MethodNotFound,
    `The server does not say when '${uri}' changes.`,
  );
}

async function closeQuietly(stream: McpSubscription | undefined): Promise<void> {
  await stream?.close().catch(() => {});
}

//#endregion

//#region Public API

/** Keeps one `subscriptions/listen` stream open for what a session wants to hear. */
export class ChangeListener {
  private readonly uris = new Set<string>();
  /** Who waits for the server to confirm each resource. */
  private readonly unconfirmed = new Map<string, PromiseWithResolvers<void>>();
  private readonly changed = new Waker();
  private readonly first = Promise.withResolvers<void>();
  private revision = 0;
  /** Changes may have gone unheard since the lists were last read. */
  private missed = false;
  private running = false;
  /** The server does not know `subscriptions/listen`. */
  private refused = false;
  /** Streams in a row that failed to open, or dropped soon after. */
  private failures = 0;

  constructor(
    private readonly source: ChangeSource,
    private readonly lists: Pick<
      ChangeFilter,
      'toolsListChanged' | 'resourcesListChanged' | 'promptsListChanged' | 'eventsListChanged'
    >,
    private readonly signal: AbortSignal,
  ) {}

  /** Starts listening, and waits up to `ms` for the server to confirm it. */
  async start(ms: number): Promise<void> {
    this.ensureRunning();
    if (!this.running) {
      return;
    }
    const waited = Symbol('waited');
    const outcome = await Promise.race([
      this.first.promise,
      pause(ms, this.signal).then(
        () => waited,
        () => waited,
      ),
    ]);
    if (outcome === waited) {
      this.missed = true;
    }
  }

  /**
   * Hears updates of a resource. Resolves once the server confirms it.
   *
   * @throws ProtocolError when the server does not take the subscription, or
   *   what kept the stream from opening.
   */
  async add(uri: string): Promise<void> {
    if (this.refused) {
      throw notTaken(uri);
    }
    this.signal.throwIfAborted();
    const confirmed = this.unconfirmed.get(uri) ?? Promise.withResolvers<void>();
    this.unconfirmed.set(uri, confirmed);
    this.uris.add(uri);
    this.refilter();
    await confirmed.promise;
  }

  remove(uri: string): void {
    this.uris.delete(uri);
    this.refilter();
  }

  private refilter(): void {
    this.revision += 1;
    this.changed.fire();
    this.ensureRunning();
  }

  private get filter(): ChangeFilter {
    return {
      ...this.lists,
      ...(this.uris.size === 0
        ? {}
        : {
            resourceSubscriptions: [
              ...this.uris,
            ],
          }),
    };
  }

  private ensureRunning(): void {
    if (
      this.running ||
      this.refused ||
      this.signal.aborted ||
      Object.keys(this.filter).length === 0
    ) {
      return;
    }
    this.running = true;
    void this.run()
      .catch(() => {})
      .finally(() => {
        this.running = false;
        this.first.resolve();
        if (this.signal.aborted) {
          this.refuse(this.unconfirmed.keys(), () => this.signal.reason);
        }
        // Something may have been added while the last stream closed.
        this.ensureRunning();
      });
  }

  private async run(): Promise<void> {
    let current: McpSubscription | undefined;
    while (!this.signal.aborted) {
      const { filter, revision } = this;
      if (Object.keys(filter).length === 0) {
        await closeQuietly(current);
        return;
      }
      const next = await this.open(filter);
      if (this.refused) {
        await closeQuietly(current);
        return;
      }
      if (next === undefined) {
        await this.rest(this.backoff(), revision);
        continue;
      }
      // The old stream closes after the new one opens, so nothing falls between them.
      await closeQuietly(current);
      current = next;
      this.first.resolve();
      this.confirm(filter, next);
      if (this.missed) {
        this.missed = false;
        this.announce(filter);
      }
      const openedAt = Date.now();
      const ended = await this.untilChanged(next, revision);
      if (ended === undefined) {
        continue;
      }
      current = undefined;
      this.missed = true;
      if (Date.now() - openedAt >= STEADY_MS) {
        this.failures = 0;
      }
      const wait = this.backoff();
      await this.rest(ended === 'graceful' ? Math.max(GRACEFUL_RETRY_MS, wait) : wait, revision);
    }
  }

  /** Opens a stream, or tells whoever waits for one why there is none. */
  private async open(filter: ChangeFilter): Promise<McpSubscription | undefined> {
    try {
      return await this.source.listen(filter, this.signal);
    } catch (error) {
      if (this.signal.aborted) {
        throw error;
      }
      this.missed = true;
      this.first.resolve();
      if (isMethodNotFound(error)) {
        this.refused = true;
        this.refuse(this.unconfirmed.keys(), notTaken);
        return undefined;
      }
      this.refuse(filter.resourceSubscriptions ?? [], () => error);
      return undefined;
    }
  }

  /** Settles the wait for each resource a stream was opened with. */
  private confirm(filter: ChangeFilter, { honoredFilter }: McpSubscription): void {
    const honored = new Set(honoredFilter.resourceSubscriptions);
    const asked = filter.resourceSubscriptions ?? [];
    for (const uri of asked.filter((one) => honored.has(one))) {
      this.unconfirmed.get(uri)?.resolve();
      this.unconfirmed.delete(uri);
    }
    this.refuse(
      asked.filter((one) => !honored.has(one)),
      notTaken,
    );
  }

  /** Gives up the resources among `uris` that somebody still waits for. */
  private refuse(uris: Iterable<string>, reason: (uri: string) => unknown): void {
    for (const uri of [
      ...uris,
    ]) {
      const waiting = this.unconfirmed.get(uri);
      if (waiting === undefined) {
        continue;
      }
      this.unconfirmed.delete(uri);
      this.uris.delete(uri);
      waiting.reject(reason(uri));
    }
  }

  /** How long to wait before the next stream: twice as long after each failure. */
  private backoff(): number {
    const ms = Math.min(RETRY_MIN_MS * 2 ** this.failures, RETRY_MAX_MS);
    this.failures += 1;
    return ms;
  }

  /** Waits, or goes on at once when there is another filter to open a stream for. */
  private async rest(ms: number, revision: number): Promise<void> {
    const { next } = this.changed;
    if (this.revision === revision) {
      await pause(ms, this.signal, next);
    }
  }

  /** Waits for the stream to end, or for the filter to be another one (`undefined`). */
  private async untilChanged(
    stream: McpSubscription,
    revision: number,
  ): Promise<'local' | 'graceful' | 'remote' | undefined> {
    const { next } = this.changed;
    if (this.revision !== revision) {
      return undefined;
    }
    return Promise.race([
      stream.closed,
      next.then(() => undefined),
    ]);
  }

  /** Says everything listened for may have changed. */
  private announce(filter: ChangeFilter): void {
    for (const [key, method] of LIST_CHANGES) {
      if (filter[key] === true) {
        this.source.notify(method, {});
      }
    }
    for (const uri of filter.resourceSubscriptions ?? []) {
      this.source.notify(McpNotification.ResourceUpdated, {
        uri,
      });
    }
  }
}

//#endregion
