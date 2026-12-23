/**
 * Steering: putting a message into the turn an agent is running.
 *
 * `_session/steering` is an extension Claude Code's and Codex's bridges both
 * implement and advertise as `InitializeResponse._meta.steering.supported`.
 * The agent answers `injected` when the running turn took the message. When no
 * turn was running it answers `promptRequired` if asked to (Claude Code, and
 * codex-acp 2.16.1), or starts a turn for the message and answers
 * `startedNewTurn` (codex-acp 2.2.2, which ignores the option). No
 * `session/prompt` waits on that turn, so nothing would collect it or tell when
 * it ends: it is cancelled here, and
 * {@link SessionSteering.clear} holds the session's next turn until it stops.
 */

import type * as acp from '@agentclientprotocol/sdk';
import type {
  AcpContentBlock,
  AcpSessionNotification,
  AcpSteerOptions,
  AcpSteerResult,
} from '@noetic-tools/types';
import { AcpConnectError } from '@noetic-tools/types';
import { z } from 'zod';
import { KEEPER_METHODS, KEEPER_STEER_ID, STEERING_METHOD } from './keeper/relay';

//#region Types

type SessionUpdate = AcpSessionNotification['update'];

/** What steering needs of the session it belongs to. */
export interface SteeringLink {
  agentId: string;
  sessionId: string;
  /** Sends an extension request, its name as given. */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Sends `session/cancel` for the session. */
  cancel(): Promise<void>;
  /** Rejects if the agent dies, so a steer cannot outlive it. */
  death: Promise<never>;
  /** Ends the connection, for a steer left without its agent's answer. */
  giveUp(reason: string): void;
}

/** How a cancelled turn is judged to have stopped. */
export interface SteeringTimings {
  /** Silence after which a turn the agent does not report as running has stopped. */
  quietMs: number;
  /** How long to wait for that before giving up. */
  limitMs: number;
}

//#endregion

//#region Wire format

const InitializeSchema = z.object({
  _meta: z.object({
    steering: z.object({
      supported: z.literal(true),
    }),
  }),
});

const AnswerSchema = z.object({
  outcome: z.enum([
    'injected',
    'promptRequired',
    'startedNewTurn',
  ]),
});

/** How the keeper answers `_noetic/keeper/steers`. */
const SteersLeftSchema = z.object({
  strayed: z.boolean(),
  steers: z.record(z.string(), z.string()).optional(),
});

/**
 * Codex's bridge reports whether its thread is working on
 * `session_info_update`s: the only sign of when a turn without a prompt ends.
 */
const ThreadStatusSchema = z.object({
  _meta: z.object({
    codex: z.object({
      threadStatus: z.object({
        type: z.string(),
      }),
    }),
  }),
});

/** Whether the agent said, on `initialize`, that a running turn can be steered. */
export function advertisesSteering(initialized: Pick<acp.InitializeResponse, '_meta'>): boolean {
  return InitializeSchema.safeParse(initialized).success;
}

//#endregion

//#region Steering

/**
 * How long an agent may take, once a turn is aborted, to answer
 * `session/cancel` and the turn's steers before its connection is given up.
 */
export const ABORT_ANSWER_MS = 5e3;

const DEFAULT_TIMINGS: SteeringTimings = {
  quietMs: 5e2,
  limitMs: 3e4,
};

/** How often a turn still reported as running is looked at again. */
const POLL_MS = 25;

/** One session's steers, one on the wire at a time. */
export class SessionSteering {
  /** Settles, never rejects, with the last steer or stop queued. */
  private tail?: Promise<void>;
  /** A turn the agent started for a steer may still be running. */
  private hasStray = false;
  /** An earlier host left a steer behind, whose outcome only the keeper has. */
  private hasSteersLeft = false;
  /** What the agent answered the steers of earlier hosts, by the id each was sent with. */
  private readonly answered = new Map<string, string>();
  /** The agent's last word on whether it is working; undefined if it gives none. */
  private isBusy?: boolean;
  private lastUpdateAt = 0;
  /** A request about a steer is on the wire, unanswered. */
  private isAsking = false;
  /** Set once an abort limits how long that request may go unanswered. */
  private overdue?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly link: SteeringLink,
    private readonly timings: SteeringTimings = DEFAULT_TIMINGS,
  ) {}

  /** No steer is unanswered and no turn it started is running. */
  get isClear(): boolean {
    return this.tail === undefined && this.isSettled;
  }

  private get isSettled(): boolean {
    return !this.hasStray && !this.hasSteersLeft;
  }

  /**
   * What the keeper says of earlier hosts' steers: whether one is unanswered or
   * started a turn, and what the agent answered those sent with an id.
   */
  takeOver(left: { steersLeft?: boolean; steers?: Record<string, string> }): void {
    this.hasSteersLeft = left.steersLeft === true;
    this.keepAnswers(left.steers);
  }

  /** Whether an earlier host may have sent the steer `steerId`. */
  mayHaveSent(steerId: string | undefined): boolean {
    return steerId !== undefined && (this.hasSteersLeft || this.answered.has(steerId));
  }

  get isStoppingStray(): boolean {
    return this.hasStray;
  }

  /** Every update of the session comes by here. */
  observe(update: SessionUpdate): void {
    this.lastUpdateAt = Date.now();
    const status = ThreadStatusSchema.safeParse(update);
    if (status.success) {
      this.isBusy = status.data._meta.codex.threadStatus.type === 'active';
    }
  }

  /**
   * Send `content` to the running turn. Steers go one at a time: one sent
   * behind another that started a turn would be `injected` into that turn, not
   * the caller's. `isRunning` is asked right before it is sent. One an earlier
   * host sent under the same id is answered as that was, unless the agent is
   * known not to have taken it.
   */
  async steer(
    { content, steerId }: AcpSteerOptions,
    isRunning: () => boolean,
  ): Promise<AcpSteerResult> {
    return await this.enqueue(async () => {
      if (!this.isSettled && !this.isKnownTaken(steerId)) {
        await this.settle();
      }
      return {
        taken: this.wasTaken(steerId) || (isRunning() && (await this.send(content, steerId))),
      };
    });
  }

  /**
   * The turn a steer was sent into, or one that waits for it, was aborted: the
   * connection is given up unless the steer is answered in time. A turn it
   * started has its own limit to stop in ({@link SteeringTimings.limitMs}).
   */
  limitAnswer(): void {
    if (!this.isAsking) {
      return;
    }
    this.overdue ??= setTimeout(
      () => this.link.giveUp('did not answer a steering request'),
      ABORT_ANSWER_MS,
    );
  }

  /** Has an abort of `signal`, whose turn is over, still limit the steers it left unanswered. */
  limitOnAbort(signal: AbortSignal | undefined): void {
    if (this.tail) {
      void this.orAborted(this.tail, signal);
    }
  }

  /**
   * Resolves once no steer is unanswered and no turn it started is running, or
   * `signal` aborts, which limits the steer ({@link limitAnswer}). Rejects when
   * such a turn does not stop: a turn started then would collect its output.
   */
  async clear(signal?: AbortSignal): Promise<void> {
    await this.orAborted(
      this.enqueue(() => this.settle()),
      signal,
    );
  }

  /**
   * {@link clear} for what is already known and asked, without asking what
   * became of an earlier host's steers: they may wait for the turn the caller
   * is about to collect.
   */
  async quiesce(signal?: AbortSignal): Promise<void> {
    if (this.tail === undefined && !this.hasStray) {
      return;
    }
    await this.orAborted(
      this.enqueue(async () => {
        if (this.hasStray) {
          await this.stopStray();
        }
      }),
      signal,
    );
  }

  //#region internals

  /** Send a request about a steer; its answer, or the agent's death, ends any limit on it. */
  private async ask(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.isAsking = true;
    try {
      return await Promise.race([
        this.link.request(method, params),
        this.link.death,
      ]);
    } finally {
      this.isAsking = false;
      clearTimeout(this.overdue);
      this.overdue = undefined;
    }
  }

  /** Waits for `work`, or until `signal` aborts; the work itself goes on. */
  private async orAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
    const aborted = Promise.withResolvers<void>();
    const onAbort = () => {
      this.limitAnswer();
      aborted.resolve();
    };
    signal?.addEventListener('abort', onAbort, {
      once: true,
    });
    if (signal?.aborted) {
      onAbort();
    }
    try {
      await Promise.race([
        work,
        aborted.promise,
      ]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Run `work` after everything queued before it; at once when there is nothing. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const ours = this.tail ? this.tail.then(work) : work();
    const settled = ours.then(
      () => undefined,
      () => undefined,
    );
    const tail = settled.then(() => {
      if (this.tail === tail) {
        this.tail = undefined;
      }
    });
    this.tail = tail;
    return ours;
  }

  private keepAnswers(steers: Record<string, string> = {}): void {
    for (const [steerId, outcome] of Object.entries(steers)) {
      this.answered.set(steerId, outcome);
    }
  }

  private isKnownTaken(steerId: string | undefined): boolean {
    return steerId !== undefined && this.answered.get(steerId) === 'injected';
  }

  /** Whether a turn took the steer an earlier host sent under `steerId`; throws if the agent cannot say. */
  private wasTaken(steerId: string | undefined): boolean {
    const outcome = steerId === undefined ? undefined : this.answered.get(steerId);
    if (steerId === undefined || outcome === undefined) {
      return false;
    }
    if (outcome !== 'injected') {
      // Told once: steering with it again sends it.
      this.answered.delete(steerId);
    }
    return (
      this.outcomeOf({
        outcome,
      }) === 'injected'
    );
  }

  /** Learn what became of an earlier host's steers, and stop a turn left running. */
  private async settle(): Promise<void> {
    if (this.hasSteersLeft) {
      const answer = await this.ask(KEEPER_METHODS.steers, {
        sessionId: this.link.sessionId,
      });
      const { strayed, steers } = SteersLeftSchema.parse(answer);
      this.hasStray = strayed;
      this.keepAnswers(steers);
      this.hasSteersLeft = false;
    }
    if (this.hasStray) {
      await this.stopStray();
    }
  }

  private async send(
    content: ReadonlyArray<AcpContentBlock>,
    steerId: string | undefined,
  ): Promise<boolean> {
    const raw = await this.ask(STEERING_METHOD, {
      sessionId: this.link.sessionId,
      prompt: [
        ...content,
      ],
      _meta: {
        steering: {
          idleBehavior: 'promptRequired',
        },
        ...(steerId === undefined
          ? {}
          : {
              [KEEPER_STEER_ID]: steerId,
            }),
      },
    });
    const outcome = this.outcomeOf(raw);
    if (outcome === 'startedNewTurn') {
      await this.stopStray();
    }
    return outcome === 'injected';
  }

  private outcomeOf(raw: unknown): z.infer<typeof AnswerSchema>['outcome'] {
    const answer = AnswerSchema.safeParse(raw);
    if (!answer.success) {
      // Codex's bridge answers `failed` for an error inside it.
      throw this.error(
        `answered a steering request with ${JSON.stringify(raw)}, which does not say whether the turn took the message.`,
      );
    }
    return answer.data.outcome;
  }

  /** Cancel a turn no prompt asked for, and wait until it has stopped. */
  private async stopStray(): Promise<void> {
    this.hasStray = true;
    this.lastUpdateAt = Date.now();
    await Promise.race([
      this.link.cancel(),
      this.link.death,
    ]);
    await this.untilStopped(Date.now() + this.timings.limitMs);
    this.hasStray = false;
  }

  private async untilStopped(deadline: number): Promise<void> {
    for (;;) {
      const now = Date.now();
      const quietIn = this.lastUpdateAt + this.timings.quietMs - now;
      if (quietIn <= 0 && this.isBusy !== true) {
        return;
      }
      if (now >= deadline) {
        throw this.error(
          'started a turn for a steering message and did not stop it when cancelled.',
        );
      }
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, Math.max(quietIn, POLL_MS))),
        this.link.death,
      ]);
    }
  }

  private error(what: string): AcpConnectError {
    return new AcpConnectError({
      agentId: this.link.agentId,
      message: `ACP agent '${this.link.agentId}' ${what}`,
    });
  }

  //#endregion
}

//#endregion
