import type {
  AcpAgent,
  AcpAgentConnection,
  AcpClientCapabilityConfig,
  AcpClientHost,
  AcpConnectOptions,
  AcpKeepAlive,
  AcpNewSessionOptions,
  AcpReattachHandle,
  AcpSession,
  AcpSessionPolicy,
  AcpWhenHostExits,
  Context,
  ContextData,
  StepAcpAgent,
} from '@noetic-tools/types';
import {
  AcpConnectError,
  frameworkCast,
  isAcpConnectError,
  isNoeticError,
  letsGoOfAgent,
  NoeticConfigError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { stepPathOf } from '../connections/durability';
import { runtimeOf } from '../connections/model-tools';
import type {
  AcpAdapterNames,
  AcpLiveSession,
  AcpSessionOpening,
  AcpSessionStore,
} from '../runtime/acp-session-store';
import { acpSessionsOf } from '../runtime/acp-session-store';
import { ContextImpl } from '../runtime/context-impl';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import type { FollowingSignal } from '../util/abort-signals';
import { ABORT_ANSWER_MS, answeredBeforeAbort, followAbort } from '../util/abort-signals';
import { isHarnessClosing } from '../util/harness-internals';
import type { SessionSettings } from './acp-request';
import { wasCut } from './acp-resume';
import type { AcpToolRunner } from './acp-tools';
import { resolveLazy } from './action-tools';
import { abortSignalOf } from './typeguards';

//#region Session settings

/**
 * The cross-step session store, hung off the concrete `AgentHarness` and
 * reached via `frameworkCast`, mirroring how the interpreter reaches
 * `layerStateStore`.
 */
function sessionStore(ctx: Context<ContextData>): AcpSessionStore {
  return acpSessionsOf(ctx.harness);
}

/**
 * The root of the context chain. Run-scoped sessions are filed under it so
 * concurrent runs on one harness cannot see or tear down each other's agents.
 */
function rootContextId(ctx: Context<ContextData>): string {
  let current: Context<ContextData> = ctx;
  while (current.parent) {
    current = frameworkCast<Context<ContextData>>(current.parent);
  }
  return current.id;
}

/**
 * The capability set as the wire sees it, so two spellings of the same policy
 * compare equal. Matches the defaults `clientCapabilitiesFor` applies in the
 * protocol client — an omitted field and an explicitly-`true` one are the same
 * request, and field order is not a difference at all.
 */
function normalizedCapabilities(config: AcpClientCapabilityConfig | undefined): string {
  return JSON.stringify({
    readTextFile: config?.readTextFile !== false,
    writeTextFile: config?.writeTextFile !== false,
    terminal: config?.terminal !== false,
    allowAnyPath: config?.allowAnyPath === true,
    additionalDirectories: [
      ...(config?.additionalDirectories ?? []),
    ].sort(),
    elicitation: config?.elicitation !== false,
  });
}

/**
 * `cwd` and the served tools are fixed when the session is created, so a step
 * joining an existing one cannot change them either. Connection-scoped
 * settings all fail the same way: a mismatch throws rather than being dropped.
 */
function assertSessionScopedSettingsMatch<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  live: AcpLiveSession,
  cwd: string,
  tools: AcpToolRunner | undefined,
  settings: SessionSettings,
): void {
  const conflict = (setting: string, hint: string): NoeticConfigError =>
    new NoeticConfigError({
      code: 'ACP_SESSION_SETTING_CONFLICT',
      message: `step.acpAgent(${JSON.stringify(step.id)}) reuses session '${step.session?.reuse}' but requests a different ${setting} than the session was created with.`,
      hint,
    });

  if (cwd !== live.cwd) {
    throw conflict(
      'cwd',
      'A session is created in one working directory. Give every step sharing a `session.reuse` key the same `cwd`, or use a separate session.',
    );
  }
  // Instructions, the adapter's `_meta`, cwd and capabilities as the connection
  // would send them, against what it sent when the session opened.
  const opened = live.fingerprint;
  if (
    opened !== undefined &&
    opened !== live.connection.fingerprintFor(sessionRequest(cwd, settings))
  ) {
    throw conflict(
      'instructions or agent settings',
      'A session takes its instructions and its agent settings when it is created. Give every step sharing a `session.reuse` key the same `instructions` and agent, or use a separate session.',
    );
  }
  // The agent reads its tool list once, so a step may serve any part of it —
  // a call to a tool outside its part answers as unknown, as on `callModel` —
  // but nothing the list lacks.
  const listed = new Map(
    (live.tools ?? []).map((tool) => [
      tool.name,
      JSON.stringify(tool),
    ]),
  );
  const unlisted = (tools?.tools ?? [])
    .filter((tool) => listed.get(tool.name) !== JSON.stringify(tool))
    .map((tool) => tool.name);
  if (unlisted.length > 0) {
    throw conflict(
      `set of tools (${unlisted.join(', ')} ${unlisted.length === 1 ? 'is' : 'are'} not in the session's tool list, or differ)`,
      'The agent reads its tool list once, when the session is created. Give the step that opens a `session.reuse` session every tool a later step will serve, or use a separate session.',
    );
  }
}

/**
 * `clientCapabilities` is negotiated once per connection, so a step joining an
 * existing session cannot change it. Silently ignoring the request would hand
 * back a session with different permissions than the step asked for, so this
 * is a configuration error instead.
 *
 * Compared field by field after normalisation: comparing raw JSON made
 * `{a,b}` conflict with `{b,a}`, and an omitted capability conflict with the
 * default it resolves to — telling an author to make two identical policies
 * identical.
 */
function assertCapabilitiesCompatible<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  live: AcpLiveSession,
): void {
  const requested = step.clientCapabilities;
  if (requested === undefined) {
    return;
  }
  if (normalizedCapabilities(requested) === normalizedCapabilities(live.host.capabilities)) {
    return;
  }
  throw new NoeticConfigError({
    code: 'ACP_SESSION_CAPABILITY_CONFLICT',
    message: `step.acpAgent(${JSON.stringify(step.id)}) reuses session '${step.session?.reuse}' but requests different clientCapabilities than the connection was opened with.`,
    hint: 'ACP negotiates client capabilities once per connection. Give every step sharing a `session.reuse` key the same `clientCapabilities`, or use a separate session.',
  });
}

/** The session request for `cwd` and `settings`, as `fingerprintFor` takes it. */
function sessionRequest(cwd: string, settings: SessionSettings): AcpNewSessionOptions {
  return {
    cwd,
    ...settings,
  };
}

/** Keeping a connection is always explicit; the default closes it with the step. */
function keepAliveOf(policy: AcpSessionPolicy | undefined): AcpKeepAlive {
  return policy?.keepAlive ?? 'step';
}

/**
 * Sharing a connection only means something if the connection outlives the
 * step. Rather than silently upgrading the scope, say so — the step is asking
 * for two different things and has only named one.
 */
export function assertReuseIsKeptAlive<TContext, I, O>(step: StepAcpAgent<TContext, I, O>): void {
  const policy = step.session;
  if (!policy?.reuse || keepAliveOf(policy) !== 'step') {
    return;
  }
  throw new NoeticConfigError({
    code: 'ACP_REUSE_WITHOUT_KEEPALIVE',
    message: `step.acpAgent(${JSON.stringify(step.id)}) sets session.reuse '${policy.reuse}' but leaves keepAlive at 'step', so the connection closes before any other step can share it.`,
    hint: "Use `keepAlive: 'run'` to share the connection within a run. Without adapter activity, `keepAlive: 'harness'` keeps it across runs until `harness.close()`. Activity-enabled adapters cap both at the run.",
  });
}

export interface SessionResolution {
  live: AcpLiveSession;
  /** Handle the session is filed under in the harness store. */
  key: string;
  keepAlive: AcpKeepAlive;
  /** True when this step opened the connection rather than reusing one. */
  fresh: boolean;
  /**
   * True when it reattached to that session, still live in an agent that
   * outlived the earlier host: the first turn collects the turn that host left
   * running instead of prompting.
   */
  reattached: boolean;
  loaded?: boolean;
  /** Give up the step's place on a shared session, once however often it is called. */
  leavePlace?: () => void;
}

//#endregion

//#region Session acquisition

/**
 * The signal a session is opened with: the turn's, until the connection stops following it.
 * An abort stops the agent, or only lets go of it (`letsGoOfAgent`), so another host can take it.
 */
export function openingSignal(ctx: Context<ContextData>): FollowingSignal {
  return followAbort(abortSignalOf(ctx));
}

export async function openSession<TContext, I, O>(opts: {
  step: StepAcpAgent<TContext, I, O>;
  agent: AcpAgent;
  baseCtx: Context<ContextData>;
  cwd: string;
  host: AcpClientHost;
  /**
   * Ends the connection with the turn that opens it. A session kept past the
   * run stops following that turn once it is open: from then on an abort
   * cancels a turn, and the connection is the harness's.
   */
  opening: FollowingSignal;
  tools?: AcpToolRunner;
  /** The session an earlier attempt of this step opened, to reload when the agent can. */
  resumeId?: string;
  /** How to reach the agent that earlier attempt left running, when it can outlive its host. */
  reattach?: AcpReattachHandle;
  /** The fingerprint that earlier attempt's session was opened with. */
  fingerprint?: string;
  completed?: {
    sessionId: string;
    binding: string;
    check(): Promise<void>;
  };
  settings: SessionSettings;
  /** The harness adapters the step uses. */
  adapters: AcpAdapterNames;
}): Promise<SessionResolution> {
  let reattached = false;
  let loaded = false;
  const store = sessionStore(opts.baseCtx);
  const boundary =
    opts.baseCtx.contextNamespace !== undefined && opts.baseCtx instanceof ContextImpl
      ? opts.baseCtx.namespaceBoundaryId
      : undefined;
  const requested = keepAliveOf(opts.step.session);
  const runOwned = boundary !== undefined || opts.host.subprocesses !== undefined;
  const keepAlive: AcpKeepAlive = runOwned && requested === 'harness' ? 'run' : requested;
  const reuseKey = opts.step.session?.reuse;
  const parts = {
    keepAlive,
    rootId: boundary ?? rootContextId(opts.baseCtx),
    reuseKey,
    ...(opts.baseCtx.contextNamespace === undefined
      ? {}
      : {
          namespace: [
            opts.baseCtx.threadId,
            opts.baseCtx.contextNamespace,
          ] as const,
        }),
    adapters: opts.adapters,
  };
  // Registered under a key even without `session.reuse`: anything kept past
  // its step has to be reachable, or nothing can ever close it.
  const key = store.keyFor(parts);

  const open = async (): Promise<AcpLiveSession> => {
    const connectOptions: AcpConnectOptions = {
      host: opts.host,
      signal: opts.opening.signal,
      whenHostExits: opts.host.subprocesses ? 'stop' : whenHostExitsOf(opts.baseCtx),
      subprocess: {
        adapters: opts.baseCtx.adapters.subprocess,
        name: opts.step.subprocess,
      },
    };
    const kept = await reattachTo(opts.agent, connectOptions, {
      reattach: opts.reattach,
      sessionId: opts.resumeId,
      fingerprint: opts.fingerprint,
      request: sessionRequest(opts.cwd, opts.settings),
      stepId: opts.step.id,
    });
    if (kept) {
      reattached = true;
      return {
        connection: holdingConnections(kept.connection, opts.baseCtx, keepAlive),
        session: kept.session,
        host: opts.host,
        agentId: opts.agent.agentId,
        keepAlive,
        cwd: opts.cwd,
        tools: opts.tools?.tools,
        // Checked equal to this step's when it reattached.
        fingerprint: opts.fingerprint,
        turns: new Set(),
      };
    }
    if (opts.resumeId !== undefined) {
      throw new NoeticErrorImpl({
        kind: 'acp_outcome_unknown',
        stepId: opts.step.id,
        sessionId: opts.resumeId,
      });
    }
    const completed = opts.completed;
    // The adapter may stage the transcript as it connects, so check first.
    await completed?.check();
    const connection = holdingConnections(
      await opts.agent.connect({
        ...connectOptions,
        ...(completed && {
          completedSessionId: completed.sessionId,
        }),
      }),
      opts.baseCtx,
      keepAlive,
    );

    // From here on the connection owns a live agent (usually a child process).
    // Anything that throws before the caller can take responsibility for it
    // must close it first — otherwise the agent outlives the step and, because
    // its stdio keeps the event loop alive, the host never exits.
    try {
      const settings = {
        cwd: opts.cwd,
        ...opts.settings,
      };
      const loadId = opts.step.session?.load;
      // Checked again: the policy may have changed while the agent started.
      await completed?.check();
      const warm =
        completed && connection.reattach && connection.detach
          ? await connection.loadCompletedSession?.({
              ...settings,
              sessionId: completed.sessionId,
              binding: completed.binding,
            })
          : undefined;
      loaded = warm !== undefined;
      const session =
        warm ??
        (loadId
          ? await connection.loadSession({
              sessionId: loadId,
              ...settings,
            })
          : await connection.newSession(settings));
      return {
        connection,
        session,
        host: opts.host,
        agentId: opts.agent.agentId,
        keepAlive,
        cwd: opts.cwd,
        tools: opts.tools?.tools,
        fingerprint: session.fingerprint,
        turns: new Set(),
      };
    } catch (e) {
      await connection.close().catch(() => undefined);
      throw e;
    }
  };
  const { live, fresh } = await store
    .acquire(key, parts, {
      signal: abortSignalOf(opts.baseCtx),
      open,
      ...closingEnd(opts),
    })
    .catch((error: unknown) => {
      throw unsentIfClosing(error, opts.baseCtx, opts.agent.agentId);
    });
  if (!fresh || keepAlive === 'harness') {
    opts.opening.release();
  }

  if (!fresh) {
    if (opts.resumeId !== undefined) {
      throw new NoeticErrorImpl({
        kind: 'acp_outcome_unknown',
        stepId: opts.step.id,
        sessionId: opts.resumeId,
      });
    }

    assertSessionScopedSettingsMatch(opts.step, live, opts.cwd, opts.tools, opts.settings);
    if (live.agentId !== opts.agent.agentId) {
      throw new NoeticConfigError({
        code: 'ACP_SESSION_AGENT_CONFLICT',
        message: `step.acpAgent(${JSON.stringify(opts.step.id)}) reuses session '${reuseKey}', which was opened by the '${live.agentId}' agent, with a '${opts.agent.agentId}' agent.`,
        hint: 'A reused session is one live connection to one agent. Give every step sharing a `session.reuse` key the same agent, or use separate keys.',
      });
    }
    assertCapabilitiesCompatible(opts.step, live);
  }

  const resolution: SessionResolution = {
    live,
    key,
    keepAlive,
    fresh,
    reattached,
    loaded,
  };
  live.turns.add(resolution);
  return resolution;
}

/** The harness's choice for agents its process leaves behind. */
function whenHostExitsOf(ctx: Context<ContextData>): AcpWhenHostExits {
  return ctx.harness.config.killAgentsOnExit === true ? 'stop' : 'keep';
}

interface ReattachOptions {
  reattach: AcpReattachHandle | undefined;
  sessionId: string | undefined;
  /** What the session was opened with, as stored; absent on an older record. */
  fingerprint: string | undefined;
  /** What this step would open it with. */
  request: AcpNewSessionOptions;
  stepId: string;
}

interface ReattachedSession {
  connection: AcpAgentConnection;
  session: AcpSession;
}

/**
 * The live session an earlier attempt of the step left in an agent that
 * outlived its host. If the agent is gone or has no such session, the caller
 * decides whether it is safe to open a new connection. A turn that ends
 * meanwhile does not wait for an agent that stays silent.
 */
async function reattachTo(
  agent: AcpAgent,
  connectOptions: AcpConnectOptions,
  opts: ReattachOptions,
): Promise<ReattachedSession | undefined> {
  if (!opts.reattach || opts.sessionId === undefined) {
    return undefined;
  }
  const { signal } = connectOptions;
  const reattaching = attachTo(agent, connectOptions, {
    ...opts,
    reattach: opts.reattach,
    sessionId: opts.sessionId,
  });
  const answered = await answeredBeforeAbort(reattaching, signal, ABORT_ANSWER_MS);
  if (answered && !signal?.aborted) {
    return answered.value;
  }
  const released = reattaching.then(
    (late) => late && releaseLate(late.connection, signal?.reason),
    () => undefined,
  );
  if (answered) {
    await released;
  }
  throw new AcpConnectError({
    agentId: agent.agentId,
    message: `The turn ended while step '${opts.stepId}' reattached to its agent.`,
  });
}

/** Release a connection that came up after its turn ended for `reason`. */
async function releaseLate(connection: AcpAgentConnection, reason: unknown): Promise<void> {
  if (letsGoOfAgent(reason)) {
    await letGo(connection);
    return;
  }
  await connection.close().catch(() => undefined);
}

async function attachTo(
  agent: AcpAgent,
  connectOptions: AcpConnectOptions,
  {
    reattach,
    sessionId,
    ...opened
  }: ReattachOptions & {
    reattach: AcpReattachHandle;
    sessionId: string;
  },
): Promise<ReattachedSession | undefined> {
  // Only "the agent is gone" starts the step over; any other failure fails it.
  const connection = await agent
    .connect({
      ...connectOptions,
      reattach,
    })
    .catch(goneOrThrow);
  if (!connection) {
    return undefined;
  }
  try {
    const session = await connection.attachSession?.(sessionId).catch(goneOrThrow);
    if (!session?.resumeTurn) {
      await letGo(connection);
      return undefined;
    }
    assertSameSettings(opened, connection);
    return {
      connection,
      session,
    };
  } catch (error) {
    // The old turn may still be working: let go of it, never stop it, so a
    // host that resumes with the settings it started with can still take it.
    await letGo(connection);
    throw error;
  }
}

/**
 * What a closing harness does to a session that still opens. The agent an earlier host left
 * running is only let go of.
 */
function closingEnd({
  opening,
  reattach,
}: {
  opening: FollowingSignal;
  reattach?: AcpReattachHandle;
}): Pick<AcpSessionOpening, 'stop' | 'discard'> {
  if (reattach) {
    return {
      stop: () => opening.stop(TURN_CUT_ABORT),
      discard: ({ connection }) => letGo(connection),
    };
  }
  return {
    stop: () => opening.stop(),
    discard: ({ connection }) => connection.close(),
  };
}

/** Release this host's side of a reattached connection, leaving the agent running. */
async function letGo(connection: AcpAgentConnection): Promise<void> {
  const release = connection.detach ?? connection.close;
  await release.call(connection).catch(() => undefined);
}

/**
 * Undefined when the agent or its session is confirmed gone, the error itself
 * otherwise: a connect failure that says nothing about the agent must not
 * start its work over.
 */
function goneOrThrow(error: unknown): undefined {
  if (isAcpConnectError(error) && error.gone) {
    return undefined;
  }
  throw error;
}

/**
 * A reattached session runs with what it was opened with. A step that would
 * open it differently must not adopt it: the old turn may already have acted on
 * the old instructions.
 */
function assertSameSettings(
  opts: {
    fingerprint: string | undefined;
    request: AcpNewSessionOptions;
    stepId: string;
  },
  connection: AcpAgentConnection,
): void {
  if (
    opts.fingerprint === undefined ||
    opts.fingerprint === connection.fingerprintFor(opts.request)
  ) {
    return;
  }
  throw new NoeticConfigError({
    code: 'ACP_SESSION_SETTING_CONFLICT',
    message: `step.acpAgent(${JSON.stringify(opts.stepId)}) resumes a session that was opened with different instructions or agent settings than the step now gives.`,
    hint: 'A resumed step must resolve the same instructions, cwd and agent settings as the run that started it.',
  });
}

/**
 * A connection kept past its step holds the turn's connections until it
 * closes: its agent may still call tools of entries the turn attached, which
 * would otherwise be released when the turn ends.
 */
function holdingConnections(
  connection: AcpAgentConnection,
  ctx: Context<ContextData>,
  keepAlive: AcpKeepAlive,
): AcpAgentConnection {
  const registry = runtimeOf(ctx.harness);
  if (keepAlive === 'step' || !registry) {
    return connection;
  }
  const release = registry.hold(rootContextId(ctx));
  const close = connection.close.bind(connection);
  const detach = connection.detach?.bind(connection);
  return Object.assign(connection, {
    ...(detach
      ? {
          async detach(): Promise<void> {
            try {
              await detach();
            } finally {
              release();
            }
          },
        }
      : {}),
    async close(): Promise<void> {
      try {
        await close();
      } finally {
        release();
      }
    },
  });
}

//#endregion

//#region Session cleanup and selection

/**
 * Tear the connection down per policy. Nothing is kept unless the step asked
 * for it: only `keepAlive: 'run' | 'harness'` survives the step, and the run
 * scope is collected by the harness when the root run finishes. A connection
 * nothing can be asked on any more is closed whatever its scope.
 */
export async function finalizeSession(
  resolution: SessionResolution,
  baseCtx: Context<ContextData>,
): Promise<void> {
  const { connection } = resolution.live;
  if (resolution.keepAlive !== 'step' && !connection.closed) {
    return;
  }
  // Teardown must not fail a turn whose work already landed in the item log —
  // the stdio transport throws from `close()` if the child ever errored.
  await connection.close().catch(() => undefined);
  sessionStore(baseCtx).forget(resolution.key, resolution.live);
}

/** Release the attachment and leave the keeper available for recovery. */
export async function detachSession(
  resolution: SessionResolution,
  ctx: Context<ContextData>,
): Promise<void> {
  await letGo(resolution.live.connection);
  sessionStore(ctx).forget(resolution.key, resolution.live);
}

/**
 * Take the step's turn off the session, once however often it is called.
 * Returns whether no other turn is on it, so of several turns leaving, the
 * last one is told.
 */
export function leaveSession(resolution: SessionResolution): boolean {
  const { turns } = resolution.live;
  resolution.leavePlace?.();
  turns.delete(resolution);
  return turns.size === 0;
}

/** Whether `ctx` runs a step that the step of `holder` started, as one of its tools can. */
function isWithin(ctx: Context<ContextData>, holder: Context<ContextData>): boolean {
  const path = stepPathOf(holder);
  return (
    path !== undefined &&
    rootContextId(ctx) === rootContextId(holder) &&
    stepPathOf(ctx)?.startsWith(`${path}/`) === true
  );
}

/**
 * Wait for the step's place on a shared session, which has one turn at a time: what the
 * agent asks or says is for the turn whose place it is. The step has it until it leaves
 * the session.
 */
export async function takePlace(
  step: {
    id: string;
  },
  resolution: SessionResolution,
  ctx: Context<ContextData>,
): Promise<void> {
  const { live } = resolution;
  if (live.holder && isWithin(ctx, live.holder)) {
    leaveSession(resolution);
    throw new NoeticConfigError({
      code: 'ACP_REUSE_NESTED',
      message: `step.acpAgent(${JSON.stringify(step.id)}) runs inside a step that has the same shared session, and each would wait for the other.`,
      hint: 'Give the inner step its own session, or another `session.reuse` key.',
    });
  }
  const place = Promise.withResolvers<void>();
  const before = live.lastPlace ?? Promise.resolve();
  live.lastPlace = before.then(() => place.promise);
  resolution.leavePlace = () => {
    if (live.holder === ctx) {
      live.holder = undefined;
    }
    place.resolve();
  };
  if (await answeredBeforeAbort(before, abortSignalOf(ctx), 0)) {
    live.holder = ctx;
    return;
  }
  await discardIfFresh(resolution, ctx);
  throw new Error('The step was aborted while another turn had the shared session.');
}

/** Close what this step opened after setup failed. Leave shared connections intact. */
export async function discardIfFresh(
  resolution: SessionResolution,
  baseCtx: Context<ContextData>,
): Promise<void> {
  if (!leaveSession(resolution) || !resolution.fresh) {
    return;
  }
  await resolution.live.connection.close().catch(() => undefined);
  sessionStore(baseCtx).forget(resolution.key, resolution.live);
}

/**
 * Wait for the agent to take a setting. One that still has not answered some
 * time after the turn was aborted has its connection closed, whoever opened
 * it: a turn that waits for its place would only wait on it too, and gets a new
 * agent instead.
 */
async function selectOrGiveUp(
  resolution: SessionResolution,
  baseCtx: Context<ContextData>,
  selection: Promise<void>,
): Promise<void> {
  const answered = await answeredBeforeAbort(selection, abortSignalOf(baseCtx), ABORT_ANSWER_MS);
  if (answered) {
    return;
  }
  // Closed before the place is given up, so the next turn finds it closed.
  sessionStore(baseCtx).forget(resolution.key, resolution.live);
  await resolution.live.connection.close().catch(() => undefined);
  leaveSession(resolution);
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason: baseCtx.abortReason ?? 'context aborted',
  });
}

/**
 * Apply the step's mode and model before its turn. Part of setting the turn up,
 * so a failure tears down exactly like a failed turn rather than leaving a
 * fresh connection holding a live agent.
 */
export async function applySessionSelection<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<TContext>,
  resolution: SessionResolution,
  baseCtx: Context<ContextData>,
  selected?: {
    mode: string | undefined;
    model: string | undefined;
  },
): Promise<string | undefined> {
  try {
    const mode = selected ? selected.mode : await resolveLazy(step.mode, ctx);
    if (mode) {
      await selectOrGiveUp(resolution, baseCtx, resolution.live.session.setMode(mode));
    }
    const model = selected ? selected.model : await resolveLazy(step.model, ctx);
    if (model) {
      await selectOrGiveUp(resolution, baseCtx, resolution.live.session.setModel(model));
    }
    return model || undefined;
  } catch (e) {
    const failure = unsentIfEnded(e, resolution.live);
    await discardIfFresh(resolution, baseCtx);
    throw failure;
  }
}

/** A connection that ended before the turn's prompt leaves the turn free to take another session. */
function unsentIfEnded(error: unknown, live: AcpLiveSession): unknown {
  return live.connection.closed && isAcpConnectError(error) ? unsent(error, live.agentId) : error;
}

/**
 * No prompt goes to an agent this harness started once it is closing: `close()` stops the
 * agent, and what it did with the prompt would be unknown. The agent is stopped here, for a
 * step that fails with a record would leave it to the next host.
 */
export async function assertMayPrompt(
  { live, reattached }: SessionResolution,
  ctx: Context<ContextData>,
  stepId: string,
): Promise<void> {
  const isCancelled = ctx.aborted && !wasCut(ctx);
  if (reattached || isCancelled || !isHarnessClosing(ctx.harness)) {
    return;
  }
  await live.connection.close().catch(() => undefined);
  // A Noetic error, so a path that a sibling cut fails with this and not as cancelled.
  throw new NoeticErrorImpl({
    kind: 'step_failed',
    stepId,
    cause: unsent(new Error('The harness closed before the prompt was sent.'), live.agentId),
    retriesExhausted: false,
  });
}

/** Closing the harness took the session away before it had a prompt. */
function unsentIfClosing(error: unknown, ctx: Context<ContextData>, agentId: string): unknown {
  return isHarnessClosing(ctx.harness) && !isNoeticError(error) ? unsent(error, agentId) : error;
}

function unsent(error: unknown, agentId: string): AcpConnectError {
  return new AcpConnectError({
    agentId,
    message: error instanceof Error ? error.message : String(error),
    cause: error,
    unsent: true,
  });
}

//#endregion
