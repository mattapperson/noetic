/**
 * The ACP relay inside an agent's keeper: it sits between the agent's stdio
 * and whichever host is attached, so the agent can outlive a host and a later
 * host can take it over.
 *
 * Pure: it consumes JSON-RPC lines from each side and emits lines through the
 * two senders it is given. The keeper process (`main.ts`) owns the I/O.
 *
 * What it does:
 * - Rewrites every host request id to its own, so a response is routed to the
 *   host attachment that asked; a later host's ids never collide with
 *   requests an earlier host left in flight.
 * - Answers `initialize` from its cache after the first, so a reattaching host
 *   negotiates without re-initializing the agent.
 * - Keeps, per session, the modes and config options the agent advertised,
 *   the updates of the turn in flight, updates sent while no host held the
 *   session, the agent's unanswered requests, and a turn result no host was
 *   attached to receive.
 * - Serves two keeper requests a reattaching host makes:
 *   `_noetic/keeper/session` (what it knows of a session) and
 *   `_noetic/keeper/turn` (hand the session to this host: send the turn's
 *   updates and the agent's waiting requests again, then the turn's result
 *   once there is one).
 * - Cancels a turn a steer (`_session/steering`) started for a host that went
 *   away, and tells a later host of it: `_noetic/keeper/steers` answers once
 *   the agent has answered every steer an earlier host left, with what became
 *   of each sent with an id.
 * - Follows the agent's subagents: a child session announced on a session it
 *   knows (`subagent_update`, or codex-acp's draft `subagent_spawned`) belongs
 *   to that session's root, so the child's updates and requests — and a
 *   grandchild's — are delivered, held, journaled and asked again exactly as
 *   the root's own, each line unchanged.
 */

//#region Types

/** A JSON-RPC id. */
type Id = string | number;

type Json = Record<string, unknown>;

export const KEEPER_PROMPT_ID = 'noetic/prompt-id';

export const KEEPER_STEER_ID = 'noetic/steer-id';

/** Where a host request's response goes. */
interface Asked {
  /** The attachment that asked; a response for an earlier one has no host. */
  readonly epoch: number;
  readonly hostId: Id;
  readonly method: string;
  readonly params: Json;
}

/** The outcome of a `session/prompt`, as the agent answered it. */
type Answer =
  | {
      result: unknown;
    }
  | {
      error: unknown;
    };

/** One of the agent's requests still waiting on an answer. */
interface Pending {
  readonly line: string;
  /** The session it names: the root's own, or one of its descendants'. */
  readonly sessionId?: string;
  /** The attachment it was last sent to. */
  askedEpoch?: number;
}

interface SessionState {
  modes?: unknown;
  configOptions?: unknown;
  /** The attachment that holds the session; others get nothing live. */
  claimedBy: number;
  /** The keeper id of the `session/prompt` in flight. */
  turn?: number;
  promptId?: string;
  prompts?: Set<string>;
  /** Every update since the turn in flight (or the last unclaimed one) began. */
  journal: string[];
  /** Updates sent while no attachment held the session and no turn ran. */
  backlog: string[];
  /** The last turn's answer, kept even after delivery. */
  finished?: Answer;
  /** The attachment that collected the answer, if it did not send the prompt. */
  collectedBy?: number;
  /** A reattached host waiting for the turn in flight. */
  waiter?: {
    epoch: number;
    hostId: Id;
  };
  /** The holder took the session without the last turn's updates, which it may still ask for. */
  owesTurn?: boolean;
  /** The last update that said whether the agent is working (codex-acp's thread status). */
  statusLine?: string;
  /** A steer started a turn no prompt collects, and no prompt was sent since. */
  strayed?: boolean;
  /** What the agent answered each steer sent with an id, by that id. */
  steers?: Map<string, string>;
  /** A reattached host waiting for the steers an earlier one left. */
  steersWaiter?: {
    epoch: number;
    hostId: Id;
  };
  /**
   * The agent's requests still waiting on an answer, by the agent's id: the
   * session's own and its descendants'.
   */
  pending: Map<Id, Pending>;
}

/** What {@link AcpRelay} sends. */
export interface RelaySenders {
  toHost(line: string): void;
  toAgent(line: string): void;
}

/** The answer to `_noetic/keeper/session`. */
export interface KeeperSessionInfo {
  known: boolean;
  modes?: unknown;
  configOptions?: unknown;
  turn: 'running' | 'finished' | 'idle';
  /** An earlier host left a steer unanswered, or a turn one started: see `_noetic/keeper/steers`. */
  steersLeft?: true;
  /** What became of each answered steer sent with an id. */
  steers?: Record<string, string>;
}

//#endregion

//#region Constants

/** @public The keeper's own requests, which never reach the agent. */
export const KEEPER_METHODS = {
  session: '_noetic/keeper/session',
  turn: '_noetic/keeper/turn',
  steers: '_noetic/keeper/steers',
} as const;

/** The extension request that puts a message into a running turn. */
export const STEERING_METHOD = '_session/steering';

/** The requests that take a session for the host that sends them: it follows what they start. */
const CLAIMING_METHODS: ReadonlySet<string> = new Set([
  'session/prompt',
  'session/load',
  STEERING_METHOD,
]);

/** The updates that are a turn's output, rather than the session's state. */
const TURN_OUTPUT: ReadonlySet<unknown> = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
]);

/** Updates kept per session while no host holds it, beyond which the oldest go. */
const MAX_BACKLOG = 1e4;

/** Descendant sessions remembered, beyond which the oldest with nothing pending go. */
const MAX_DESCENDANTS = 1e3;

/** Sessions with updates held before the relay can place them. */
const MAX_PROVISIONAL_SESSIONS = 64;

/** Updates held per session the relay cannot place yet, beyond which the oldest go. */
const MAX_PROVISIONAL_UPDATES = 256;

/** Where each announcement names the child session it announces. */
const CHILD_SESSION_KEYS: Readonly<Record<string, string>> = {
  subagent_update: 'sessionId',
  subagent_spawned: 'subagentSessionId',
};

//#endregion

//#region Helpers

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is Id {
  return typeof value === 'string' || typeof value === 'number';
}

function parse(line: string): Json | undefined {
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sessionIdOf(params: unknown): string | undefined {
  return isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : undefined;
}

function updateOf(params: unknown): Json | undefined {
  return isRecord(params) && isRecord(params.update) ? params.update : undefined;
}

/** The child session a `session/update` announces, if it announces one. */
function announcedChild(params: unknown): string | undefined {
  const update = updateOf(params);
  const kind = update?.sessionUpdate;
  const key = typeof kind === 'string' ? CHILD_SESSION_KEYS[kind] : undefined;
  const child = update && key ? update[key] : undefined;
  return typeof child === 'string' ? child : undefined;
}

/** Whether an update of this kind is a turn's output. */
export function isTurnOutput(kind: unknown): boolean {
  return TURN_OUTPUT.has(kind);
}

function reportsStatus(update: Json): boolean {
  const codex = isRecord(update._meta) ? update._meta.codex : undefined;
  return isRecord(codex) && codex.threadStatus !== undefined;
}

/** What the agent says became of a steer; `failed`, codex-acp's word, for an error. */
function steerOutcome(answer: Answer): string {
  const outcome = 'result' in answer && isRecord(answer.result) ? answer.result.outcome : undefined;
  return typeof outcome === 'string' ? outcome : 'failed';
}

/** The id a request's `_meta` carries under `key`. */
function metaId(params: Json, key: string): string | undefined {
  const id = isRecord(params._meta) ? params._meta[key] : undefined;
  return typeof id === 'string' ? id : undefined;
}

function steersOf(session: SessionState): Pick<KeeperSessionInfo, 'steers'> {
  return session.steers?.size
    ? {
        steers: Object.fromEntries(session.steers),
      }
    : {};
}

function line(message: Json): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    ...message,
  });
}

//#endregion

//#region Relay

/** @public See the module comment. */
export class AcpRelay {
  /** Bumped on every detach, so what an earlier attachment asked has no host. */
  private epoch = 0;
  private attached = false;
  private nextId = 1;
  private readonly asked = new Map<number, Asked>();
  private readonly sessions = new Map<string, SessionState>();
  /**
   * The agent's requests that name no session, or a session the relay cannot
   * place: every attachment is asked, so none waits on a host forever.
   */
  private readonly unscoped = new Map<Id, Pending>();
  /** Each descendant session, by id, to the root session it belongs to. */
  private readonly owners = new Map<string, string>();
  /**
   * The latest line that announced each descendant, kept in the order the
   * descendants were first announced (a parent before its children), to tell
   * a fresh host of them.
   */
  private readonly announcements = new Map<string, string>();
  /** Each descendant's immediate parent session. */
  private readonly parents = new Map<string, string>();
  /** Updates for sessions not placed yet, held until one is announced. */
  private readonly provisional = new Map<string, string[]>();
  private initialized?: unknown;
  private prompted = false;

  constructor(private readonly send: RelaySenders) {}

  /** A host attached. */
  attach(): void {
    this.attached = true;
    for (const pending of this.unscoped.values()) {
      this.ask(pending);
    }
  }

  /** The host went away; everything it held is kept for the next one. */
  detach(): void {
    this.attached = false;
    this.epoch += 1;
    for (const [sessionId, session] of this.sessions) {
      // The host may have gone before it cancelled the turn its steer started.
      if (session.strayed) {
        this.cancelTurn(sessionId);
      }
    }
  }

  /** Whether a host ever prompted the agent. */
  get wasPrompted(): boolean {
    return this.prompted;
  }

  get isAttached(): boolean {
    return this.attached;
  }

  //#region From the host

  fromHost(raw: string): void {
    const message = parse(raw);
    if (!message) {
      return;
    }
    const method = typeof message.method === 'string' ? message.method : undefined;
    const id = isId(message.id) ? message.id : undefined;
    if (method !== undefined && id !== undefined) {
      this.hostRequest(method, id, isRecord(message.params) ? message.params : {}, message);
      return;
    }
    if (method === undefined && id !== undefined) {
      // The host's answer to one of the agent's requests.
      this.forget(id);
      this.send.toAgent(raw);
      return;
    }
    this.send.toAgent(raw);
  }

  private hostRequest(method: string, hostId: Id, params: Json, message: Json): void {
    if (method === KEEPER_METHODS.session) {
      this.answerHost(hostId, {
        result: this.sessionInfo(sessionIdOf(params)),
      });
      return;
    }
    if (method === KEEPER_METHODS.turn) {
      this.resumeTurn(
        sessionIdOf(params),
        hostId,
        typeof params.promptId === 'string' ? params.promptId : undefined,
      );
      return;
    }
    if (method === KEEPER_METHODS.steers) {
      this.awaitSteers(sessionIdOf(params), hostId);
      return;
    }
    if (method === 'initialize' && this.initialized !== undefined) {
      this.answerHost(hostId, {
        result: this.initialized,
      });
      return;
    }
    const keeperId = this.nextId;
    this.nextId += 1;
    this.asked.set(keeperId, {
      epoch: this.epoch,
      hostId,
      method,
      params,
    });
    const sessionId = sessionIdOf(params);
    if (sessionId && CLAIMING_METHODS.has(method)) {
      const session = this.session(sessionId);
      this.claim(sessionId, session, false);
      if (method === STEERING_METHOD) {
        // Sent again: what the first sending came to no longer holds.
        session.steers?.delete(metaId(params, KEEPER_STEER_ID) ?? '');
      }
      if (method === 'session/prompt') {
        const id = metaId(params, KEEPER_PROMPT_ID);
        if (id !== undefined && session.prompts?.has(id)) {
          this.asked.delete(keeperId);
          this.answerHost(hostId, {
            error: {
              code: -32602,
              message: 'The keeper already accepted this prompt.',
            },
          });
          return;
        }
        this.prompted = true;
        session.turn = keeperId;
        session.promptId = id;
        if (session.promptId !== undefined) {
          session.prompts ??= new Set();
          session.prompts.add(session.promptId);
        }
        session.strayed = undefined;
        session.owesTurn = false;
        session.finished = undefined;
        session.collectedBy = undefined;
        session.waiter = undefined;
        session.journal = [];
      }
    }
    this.send.toAgent(
      JSON.stringify({
        ...message,
        id: keeperId,
      }),
    );
    if (sessionId) {
      this.adopt(sessionId);
    }
  }

  private sessionInfo(sessionId: string | undefined): KeeperSessionInfo {
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      return {
        known: false,
        turn: 'idle',
      };
    }
    return {
      known: true,
      modes: session.modes,
      configOptions: session.configOptions,
      turn: session.turn !== undefined ? 'running' : session.finished ? 'finished' : 'idle',
      ...(session.strayed || this.hasSteerLeft(sessionId)
        ? {
            steersLeft: true,
          }
        : {}),
      ...steersOf(session),
    };
  }

  /** Whether the agent still owes an answer to a steer of an earlier host. */
  private hasSteerLeft(sessionId: string | undefined): boolean {
    for (const asked of this.asked.values()) {
      if (
        asked.method === STEERING_METHOD &&
        asked.epoch !== this.epoch &&
        sessionIdOf(asked.params) === sessionId
      ) {
        return true;
      }
    }
    return false;
  }

  /** Answer this host once the agent has answered every steer an earlier one left. */
  private awaitSteers(sessionId: string | undefined, hostId: Id): void {
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      this.answerHost(hostId, {
        result: {
          strayed: false,
        },
      });
      return;
    }
    if (session.turn !== undefined && session.claimedBy !== this.epoch) {
      // The steer may wait for that turn, and the turn for an answer only a
      // host that takes it is asked for: waiting here could last forever.
      this.answerHost(hostId, {
        error: {
          code: -32602,
          message: `Session ${sessionId} is still running a turn an earlier host started: collect it with resumeTurn() first.`,
        },
      });
      return;
    }
    session.steersWaiter = {
      epoch: this.epoch,
      hostId,
    };
    this.answerSteers(sessionId, session);
  }

  private answerSteers(sessionId: string | undefined, session: SessionState): void {
    const waiter = session.steersWaiter;
    if (!waiter || !this.isLive(waiter.epoch) || this.hasSteerLeft(sessionId)) {
      return;
    }
    session.steersWaiter = undefined;
    if (session.strayed) {
      // This host waits for the turn to stop, so it follows the session now, and
      // is told whether the agent is at work. What the turn said while no host
      // held the session is nobody's.
      session.backlog = session.backlog.filter(
        (raw) => !isTurnOutput(updateOf(parse(raw)?.params)?.sessionUpdate),
      );
      this.claim(sessionId, session, false);
      if (session.statusLine !== undefined) {
        this.send.toHost(session.statusLine);
      }
    }
    this.answerHost(waiter.hostId, {
      result: {
        strayed: session.strayed === true,
        ...steersOf(session),
      },
    });
  }

  /**
   * Hand a session to this host: its turn's updates and the agent's waiting
   * requests again, then the turn's result — now, or when the agent answers.
   */
  private resumeTurn(sessionId: string | undefined, hostId: Id, promptId?: string): void {
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      this.answerHost(hostId, {
        error: {
          code: -32602,
          message: `The keeper has no session ${String(sessionId)}.`,
        },
      });
      return;
    }
    if (promptId !== undefined && promptId !== session.promptId) {
      this.answerHost(hostId, {
        result: {
          state: 'idle',
          unseen:
            session.turn === undefined && !session.prompts?.has(promptId) ? promptId : undefined,
        },
      });
      return;
    }
    this.claim(sessionId, session, true);
    if (session.finished && session.collectedBy !== this.epoch) {
      session.collectedBy = this.epoch;
      this.answerHost(hostId, turnAnswer(session.finished, session.promptId));
      return;
    }
    if (session.turn === undefined) {
      this.answerHost(hostId, {
        result: {
          state: 'idle',
          neverPrompted: session.finished === undefined,
        },
      });
      return;
    }
    session.waiter = {
      epoch: this.epoch,
      hostId,
    };
  }

  /**
   * The current attachment takes the session: what it missed (the whole turn
   * when resuming one, else the backlog) and the agent's waiting requests.
   */
  private claim(sessionId: string | undefined, session: SessionState, replayTurn: boolean): void {
    if (session.claimedBy === this.epoch) {
      if (replayTurn && session.owesTurn) {
        session.owesTurn = false;
        for (const update of session.journal) {
          this.send.toHost(update);
        }
      }
      return;
    }
    session.claimedBy = this.epoch;
    session.owesTurn = !replayTurn;
    const missed = replayTurn ? session.journal : session.backlog;
    // A host that never saw the root's children announced — they were started
    // by an earlier turn — is told of them first, so it can place their
    // traffic. Parents come before the children they announced.
    // Every one, even if the journal repeats it: a journal entry may come
    // after a grandchild's, and a parent must be placed first.
    for (const announcement of this.ancestryOf(sessionId)) {
      this.send.toHost(announcement);
    }
    for (const update of missed) {
      this.send.toHost(update);
    }
    session.backlog = [];
    for (const pending of session.pending.values()) {
      if (pending.askedEpoch !== this.epoch) {
        this.ask(pending);
      }
    }
  }

  /** Send one of the agent's requests to the attached host. */
  private ask(pending: Pending): void {
    pending.askedEpoch = this.epoch;
    this.send.toHost(pending.line);
  }

  private forget(agentId: Id): void {
    if (this.unscoped.delete(agentId)) {
      return;
    }
    for (const session of this.sessions.values()) {
      if (session.pending.delete(agentId)) {
        // A child kept past the cap only while waited on can go now.
        this.trimOwners();
        return;
      }
    }
  }

  private answerHost(hostId: Id, answer: Answer): void {
    this.send.toHost(
      line({
        id: hostId,
        ...answer,
      }),
    );
  }

  //#endregion

  //#region From the agent

  fromAgent(raw: string): void {
    const message = parse(raw);
    if (!message) {
      return;
    }
    const method = typeof message.method === 'string' ? message.method : undefined;
    const id = isId(message.id) ? message.id : undefined;
    if (method === undefined && typeof id === 'number') {
      this.agentResponse(id, message);
      return;
    }
    if (method !== undefined && id !== undefined) {
      this.agentRequest(id, message.params, raw);
      return;
    }
    if (method !== undefined) {
      this.agentNotification(method, message.params, raw);
    }
  }

  private agentResponse(keeperId: number, message: Json): void {
    const asked = this.asked.get(keeperId);
    if (!asked) {
      return;
    }
    this.asked.delete(keeperId);
    const answer: Answer =
      'error' in message
        ? {
            error: message.error,
          }
        : {
            result: message.result,
          };
    const sessionId = this.remember(asked, answer);
    this.answered(asked, answer);
    if (sessionId) {
      // A session it now knows: what the agent sent for it before is placed.
      this.adopt(sessionId);
    }
  }

  private answered(asked: Asked, answer: Answer): void {
    if (asked.method === 'session/prompt') {
      this.turnEnded(asked, answer);
      return;
    }
    if (this.isLive(asked.epoch)) {
      this.answerHost(asked.hostId, answer);
    }
    if (asked.method === STEERING_METHOD) {
      this.steerAnswered(asked, answer);
    }
  }

  /**
   * A steer may have started a turn of its own. No prompt waits on it, so
   * nothing ends it but a cancel: its host's, or the keeper's when that is gone.
   */
  private steerAnswered(asked: Asked, answer: Answer): void {
    const sessionId = sessionIdOf(asked.params);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) {
      return;
    }
    const outcome = steerOutcome(answer);
    const steerId = metaId(asked.params, KEEPER_STEER_ID);
    if (steerId !== undefined) {
      session.steers ??= new Map();
      session.steers.set(steerId, outcome);
    }
    if (outcome === 'startedNewTurn') {
      session.strayed = true;
      if (!this.isLive(asked.epoch)) {
        this.cancelTurn(sessionId);
      }
    }
    this.answerSteers(sessionId, session);
  }

  private cancelTurn(sessionId: string): void {
    this.send.toAgent(
      line({
        method: 'session/cancel',
        params: {
          sessionId,
        },
      }),
    );
  }

  /** Keep what an answer says about the agent and its sessions; the session it names. */
  private remember(asked: Asked, answer: Answer): string | undefined {
    if (!('result' in answer) || !isRecord(answer.result)) {
      return undefined;
    }
    const result = answer.result;
    if (asked.method === 'initialize') {
      this.initialized = result;
      return undefined;
    }
    const sessionId =
      asked.method === 'session/new' ? sessionIdOf(result) : sessionIdOf(asked.params);
    if (!sessionId) {
      return undefined;
    }
    const session = this.session(sessionId);
    if (asked.method === 'session/new') {
      session.claimedBy = asked.epoch;
    }
    if ('modes' in result && result.modes !== null) {
      session.modes = result.modes;
    }
    if ('configOptions' in result && result.configOptions !== null) {
      session.configOptions = result.configOptions;
    }
    if (asked.method === 'session/set_mode' && isRecord(session.modes)) {
      session.modes = {
        ...session.modes,
        currentModeId: asked.params.modeId,
      };
    }
    return sessionId;
  }

  private turnEnded(asked: Asked, answer: Answer): void {
    const sessionId = sessionIdOf(asked.params);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (session) {
      session.turn = undefined;
      // Delivery to a host does not mean it committed the step. Keep the
      // answer for later attachments until the session starts another prompt.
      session.finished = answer;
    }
    if (this.isLive(asked.epoch)) {
      this.answerHost(asked.hostId, answer);
      return;
    }
    const waiter = session?.waiter;
    if (session && waiter && this.isLive(waiter.epoch)) {
      session.waiter = undefined;
      session.collectedBy = waiter.epoch;
      this.answerHost(waiter.hostId, turnAnswer(answer, session.promptId));
      return;
    }
  }

  private agentRequest(agentId: Id, params: unknown, raw: string): void {
    const sessionId = sessionIdOf(params);
    const rootId = sessionId ? this.rootOf(sessionId) : undefined;
    if (rootId === undefined) {
      // No session, or one not placed yet: ask whoever is attached.
      const pending: Pending = {
        line: raw,
        sessionId,
      };
      this.unscoped.set(agentId, pending);
      if (this.attached) {
        this.ask(pending);
      }
      return;
    }
    const session = this.session(rootId);
    const pending: Pending = {
      line: raw,
      sessionId,
    };
    session.pending.set(agentId, pending);
    if (this.holds(session)) {
      this.ask(pending);
    }
  }

  private agentNotification(method: string, params: unknown, raw: string): void {
    const sessionId = sessionIdOf(params);
    if (method !== 'session/update' || !sessionId) {
      if (this.attached) {
        this.send.toHost(raw);
      }
      return;
    }
    const rootId = this.rootOf(sessionId);
    if (rootId === undefined) {
      this.hold(sessionId, raw);
      return;
    }
    const session = this.session(rootId);
    if (rootId === sessionId) {
      this.track(session, params, raw);
    }
    this.deliver(session, raw);
    const child = announcedChild(params);
    if (child) {
      this.adoptChild(child, sessionId, rootId, raw);
    }
  }

  /** An update for a session's root: live to its holder, else kept. */
  private deliver(session: SessionState, raw: string): void {
    if (session.turn !== undefined) {
      session.journal.push(raw);
    }
    if (this.holds(session)) {
      this.send.toHost(raw);
      return;
    }
    if (session.turn === undefined) {
      session.backlog.push(raw);
      if (session.backlog.length > MAX_BACKLOG) {
        session.backlog.shift();
      }
    }
  }

  /** Follow the mode, config option and status updates a session reports. */
  private track(session: SessionState, params: unknown, raw: string): void {
    const update = updateOf(params);
    if (!update) {
      return;
    }
    if (reportsStatus(update)) {
      session.statusLine = raw;
    }
    if (update.sessionUpdate === 'current_mode_update' && isRecord(session.modes)) {
      session.modes = {
        ...session.modes,
        currentModeId: update.currentModeId,
      };
    }
    if (update.sessionUpdate === 'config_option_update') {
      session.configOptions = update.configOptions;
    }
  }

  //#endregion

  //#region Subagents

  /** A child session, announced under `rootId`'s tree, now belongs to that root. */
  private adoptChild(child: string, parent: string, rootId: string, announcement: string): void {
    if (child === rootId || this.sessions.has(child)) {
      return;
    }
    // Re-set so a re-announced child counts as the newest.
    this.owners.delete(child);
    this.owners.set(child, rootId);
    this.parents.set(child, parent);
    // `set` on a known key keeps its place: first-announced order, latest line.
    this.announcements.set(child, announcement);
    // Its waiting requests become its root's before anything is trimmed, so
    // a child with a request pending is never the one forgotten.
    this.adoptRequests(child, this.session(rootId));
    this.trimOwners();
    this.adopt(child);
  }

  /**
   * The announcements of `rootId`'s descendants, each the first that named it,
   * in the order they were first announced: a parent before its children.
   */
  private ancestryOf(rootId: string | undefined): string[] {
    if (rootId === undefined) {
      return [];
    }
    const lines: string[] = [];
    for (const [child, announcement] of this.announcements) {
      if (this.owners.get(child) === rootId) {
        lines.push(announcement);
      }
    }
    return lines;
  }

  /**
   * Forget the descendants heard from least recently past the cap, never one
   * with a request pending.
   */
  private trimOwners(): void {
    for (const [child, rootId] of this.owners) {
      if (this.owners.size <= MAX_DESCENDANTS) {
        return;
      }
      if (!this.isWaitedOn(child, rootId) && !this.isParentOfKept(child)) {
        this.owners.delete(child);
        this.announcements.delete(child);
        this.parents.delete(child);
      }
    }
  }

  /** Whether a descendant still kept was announced under `child`: its chain must stay. */
  private isParentOfKept(child: string): boolean {
    for (const [kept, parent] of this.parents) {
      if (parent === child && this.owners.has(kept)) {
        return true;
      }
    }
    return false;
  }

  private isWaitedOn(child: string, rootId: string): boolean {
    const session = this.sessions.get(rootId);
    if (!session) {
      return false;
    }
    for (const pending of session.pending.values()) {
      if (pending.sessionId === child) {
        return true;
      }
    }
    return false;
  }

  /**
   * A session the relay can now place: its requests asked so far of every
   * attachment become its root's, and the updates held for it are taken as
   * if they arrived now (an announcement among them places a grandchild).
   */
  private adopt(sessionId: string): void {
    const rootId = this.rootOf(sessionId);
    if (rootId === undefined) {
      return;
    }
    this.adoptRequests(sessionId, this.session(rootId));
    const held = this.provisional.get(sessionId);
    if (!held) {
      return;
    }
    this.provisional.delete(sessionId);
    for (const raw of held) {
      this.fromAgent(raw);
    }
  }

  private adoptRequests(sessionId: string, root: SessionState): void {
    for (const [agentId, pending] of this.unscoped) {
      if (pending.sessionId !== sessionId) {
        continue;
      }
      this.unscoped.delete(agentId);
      root.pending.set(agentId, pending);
    }
  }

  /** Hold an update for a session the relay cannot place yet. */
  private hold(sessionId: string, raw: string): void {
    let held = this.provisional.get(sessionId);
    if (!held) {
      held = [];
      this.provisional.set(sessionId, held);
      this.trimProvisional();
    }
    held.push(raw);
    if (held.length > MAX_PROVISIONAL_UPDATES) {
      held.shift();
    }
  }

  private trimProvisional(): void {
    for (const sessionId of this.provisional.keys()) {
      if (this.provisional.size <= MAX_PROVISIONAL_SESSIONS) {
        return;
      }
      this.provisional.delete(sessionId);
    }
  }

  //#endregion

  //#region State

  /** The root session a session belongs to: its owner, itself, or none known. */
  private rootOf(sessionId: string): string | undefined {
    const owner = this.owners.get(sessionId);
    if (owner !== undefined) {
      // A child still heard from is never the oldest to forget — the same
      // order a host's connection keeps, so both forget the same children.
      this.owners.delete(sessionId);
      this.owners.set(sessionId, owner);
      return owner;
    }
    return this.sessions.has(sessionId) ? sessionId : undefined;
  }

  private session(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        claimedBy: -1,
        journal: [],
        backlog: [],
        pending: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  /** Whether the attached host holds the session, so it gets it live. */
  private holds(session: SessionState): boolean {
    return this.attached && session.claimedBy === this.epoch;
  }

  private isLive(epoch: number): boolean {
    return this.attached && epoch === this.epoch;
  }

  //#endregion
}

/** A finished turn, as `_noetic/keeper/turn` answers it. */
function turnAnswer(answer: Answer, promptId: string | undefined): Answer {
  if ('error' in answer) {
    return answer;
  }
  return {
    result: {
      state: 'finished',
      promptId,
      response: answer.result,
    },
  };
}

//#endregion
