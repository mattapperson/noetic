/**
 * What an ACP step keeps so a resumed run can go on with the agent's own session
 * instead of starting it over (spec 27 § Resuming a step).
 *
 * Two records, both beneath the step's place in the run:
 *
 * - The agent's session id, written when the step opens a session. A resumed step
 *   reloads that session (`session/load`) when the agent can.
 * - Each tool call the agent made through the bridge, written as it finishes. A
 *   resumed agent that makes the same call again gets the recorded result.
 */

import type {
  AcpContentBlock,
  Context,
  ContextData,
  SteeringDecision,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';

import { stepPathOf } from '../connections/durability';
import { ContextImpl } from '../runtime/context-impl';
import type { Action } from '../runtime/durable/left-actions';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import { StepIntent } from '../runtime/durable/step-intent';
import type { StepLedger, StepLedgerEntry } from '../runtime/durable/step-ledger';
import { hashStepInput } from '../runtime/durable/step-ledger';
import type { NumberCall } from '../runtime/tool-call';
import type { ToolCallResult } from '../runtime/tool-call-result';
import { keepPosition, pendingEntryKey, positionOfKeyed, runRootOf } from './connection-steps';

//#region Types

/** What a step stores of the agent session it opened. */
export const AcpSessionRecordSchema = z.object({
  sessionId: z.string(),
  agentId: z.string(),
  contextNamespace: z.string().optional(),
  namespaceOwner: z.string().optional(),
  /** Written before the first prompt. Older records precede this guarantee. */
  sent: z.literal(true).optional(),
  promptId: z.string().optional(),
  guidance: z.string().optional(),
  bridgePath: z.string().optional(),
  /** Guidance prompts written before this flag shared the step's call records. */
  scopedCalls: z.literal(true).optional(),
  stableCalls: z.literal(true).optional(),
  steering: z.number().int().nonnegative().optional(),
  promptHash: z.string().optional(),
  transcriptBinding: z.string().optional(),
  /** How to reach the agent if it outlived the host that opened the session. */
  reattach: z.record(z.string(), z.unknown()).optional(),
  /**
   * What the session was opened with (`AcpSession.fingerprint`). Absent on a
   * record written before fingerprints were kept: such a session is accepted.
   */
  fingerprint: z.string().optional(),
  /**
   * The harness subprocess adapter the agent was started through, by name: a
   * reattach handle means something to that adapter only. Absent on a record
   * written before names were kept: such a handle is tried as it is.
   */
  subprocess: z.string().optional(),
});

/** The agent session a step opened, as stored. */
export type AcpSessionRecord = z.infer<typeof AcpSessionRecordSchema>;

/** The stored session of one step. */
export interface AcpSessionRecords {
  load(): Promise<AcpSessionRecord | undefined>;
  write(record: AcpSessionRecord): Promise<void>;
  clear(): Promise<void>;
  /** Note that the agent answered the prompt, and that the step failed on the answer. */
  fail(): Promise<void>;
  decide(
    promptId: string,
    run: () => Promise<SteeringDecision | undefined>,
  ): Promise<SteeringDecision | undefined>;
}

const SteeringRecord = z.object({
  decided: z.literal(true),
  decision: z
    .object({
      action: z.enum([
        'allow',
        'deny',
        'guide',
        'hold',
      ]),
      guidance: z.string().optional(),
      dueAt: z.number().optional(),
      onDue: z
        .enum([
          'deny',
          'keep',
        ])
        .optional(),
    })
    .optional(),
});

const ActionSchema = z.object({
  place: z.string(),
  call: z.string(),
  nth: z.number().int().nonnegative(),
});

const BridgedOutputSchema = z.object({
  agentCallId: z.string().optional(),
  prompt: z.number().int().nonnegative().optional(),
  output: z.string(),
  result: z.unknown().optional(),
  error: z.boolean().optional(),
  /** Of a `durable` tool: which action it was, and which of the equal ones. */
  action: ActionSchema.optional(),
});

/** One bridged call's place in the step's records. */
export interface BridgedCallRecord {
  /**
   * The call's id for anything that must survive a resume: its held record, a
   * durable tool's intent, its idempotency key. The agent's own id for the call
   * changes when the agent makes it again.
   */
  readonly id: string;
  readonly blocked?: true;
  /** The result an earlier attempt of the step recorded for this call. */
  take(): ToolCallResult | undefined;
  /** Record what the call produced. Resolves whether the record was stored. */
  store(result: ToolCallResult): Promise<boolean>;
  /** Record whether the tool's body is running, so a host this call is handed to knows. */
  running?(running: boolean): Promise<void>;
  /** Numbers it among the equal calls that the agent makes in the step. */
  readonly numbered?: NumberCall;
  /** An earlier host was given the call, and no record rules out that the tool ran there. */
  readonly mayHaveRun?: boolean;
}

/** The record a call leaves before it runs: what it is, and how far it got. */
interface CallIdentity {
  /** Rewrite the record with whether the tool's body is running. */
  running(running: boolean): Promise<void>;
  /** What the record an earlier host left says. */
  readonly wasRunning: boolean;
}

/** A bridged call as the agent made it, to place in the step's records. */
interface BridgedCallRequest {
  ctx: Context<ContextData>;
  stepId: string;
  tool: Tool | undefined;
  wireName: string;
  agentCallId?: string;
  args: unknown;
  attributed?: boolean;
  /** The keeper took the call back from an earlier host and gave it to this one. */
  redelivered?: boolean;
}

export type BridgeMode = 'fresh' | 'resume' | 'legacy' | 'collect' | 'attach';

/** The kind of a bridged call's ledger entry. */
const BRIDGED_KIND = 'acp-tool';

/**
 * @public
 * What a resumed ACP step tells the agent before its prompt, when it reloaded the
 * agent's session.
 */
export const ACP_RESUME_NOTICE =
  'Your previous turn on this task was cut off before it finished. Continue the task below from where you stopped. Do not redo work that is already done.';

//#endregion

//#region Helpers

interface HarnessWithStorage {
  config?: {
    storage?: StorageAdapter;
  };
}

function storageOf(ctx: Context<ContextData>): StorageAdapter | undefined {
  const storage = frameworkCast<HarnessWithStorage>(ctx.harness).config?.storage;
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  return storage && (ledger?.over(storage) ?? storage);
}

//#endregion

//#region Public API

/** Check the previously dispatched prompt before opening or attaching to a session. */
export async function acpRecovery({
  ctx,
  stepId,
  agentId,
  ledgerKey,
  subprocess,
  transcriptBinding,
  prompt,
}: {
  ctx: Context<ContextData>;
  stepId: string;
  agentId: string;
  ledgerKey: string | undefined;
  subprocess: string | undefined;
  transcriptBinding?: string;
  prompt: {
    text: string;
    blocks: ReadonlyArray<AcpContentBlock> | undefined;
  };
}) {
  const sessions = acpSessionRecords(ctx, stepId, ledgerKey);
  const recorded = await sessions?.load();
  const impl = ctx instanceof ContextImpl ? ctx : undefined;
  const position = impl?.currentPath();
  const promptHash = hashStepInput(prompt);
  if (
    recorded &&
    (recorded.agentId !== agentId ||
      recorded.transcriptBinding !== transcriptBinding ||
      (recorded.promptHash !== undefined && recorded.promptHash !== promptHash))
  ) {
    throw new NoeticErrorImpl({
      kind: 'acp_outcome_unknown',
      stepId,
      sessionId: recorded.sessionId,
    });
  }
  if (
    recorded?.reattach &&
    recorded.subprocess !== undefined &&
    recorded.subprocess !== subprocess
  ) {
    throw movedAgent(
      stepId,
      recorded.subprocess,
      subprocess ?? ctx.adapters.subprocess.defaultName,
    );
  }
  const bridgePath =
    recorded?.bridgePath ??
    (!recorded && ledgerKey !== undefined && ledgerKey !== position
      ? 'acp-tools:' + hashStepInput(ledgerKey)
      : position);
  return {
    sessions,
    recorded,
    ledger: impl?.ledger,
    position,
    bridgePath,
    promptHash,
  };
}

export function wasCut(ctx: Context<ContextData>): boolean {
  return ctx.abortReason === TURN_CUT_ABORT;
}

/**
 * The session record of the ACP step running on `ctx`, or undefined when the run
 * is not durable: no ledger, no storage, or no place in the run.
 */
export function acpSessionRecords(
  ctx: Context<ContextData>,
  stepId: string,
  path: string | undefined,
): AcpSessionRecords | undefined {
  const storage = storageOf(ctx);
  const impl = ctx instanceof ContextImpl ? ctx : undefined;
  const ledger = impl?.ledger;
  if (!storage || !ledger || path === undefined) {
    return undefined;
  }
  // With the run's pending entries, so clearing the run clears it.
  const executionId = runRootOf(ctx).id;
  const positional = stepPathOf(ctx);
  const namespaceOwner = ctx.contextNamespace === undefined ? undefined : impl?.namespacePath();
  const guard = impl?.namedWriterGuard();
  const intent = new StepIntent(
    storage,
    pendingEntryKey(executionId, `${path}/acp-session`),
    ledger,
    guard,
  );
  let latest: AcpSessionRecord | undefined;
  const write = async (
    record: AcpSessionRecord & {
      failed?: true;
    },
  ): Promise<void> => {
    latest = record;
    await intent.write({
      ...record,
      contextNamespace: ctx.contextNamespace,
      namespaceOwner,
      stepId,
      position: positionOfKeyed(ctx, path),
    });
  };
  return {
    async load() {
      const prior = await intent.read();
      await keepPosition(intent, prior, positionOfKeyed(ctx, path));
      if (prior === null && positional !== undefined && positional !== path) {
        const local = new StepIntent(
          storage,
          pendingEntryKey(executionId, `${positional}/acp-session`),
        );
        if (
          (await local.read()) !== null ||
          (ledger.mayHavePending && (await hasOtherSession(storage, executionId, stepId)))
        ) {
          throw new NoeticErrorImpl({
            kind: 'acp_outcome_unknown',
            stepId,
          });
        }
      }
      const parsed = AcpSessionRecordSchema.safeParse(prior);
      if (
        prior !== null &&
        (!parsed.success ||
          parsed.data.contextNamespace !== ctx.contextNamespace ||
          parsed.data.namespaceOwner !== namespaceOwner)
      ) {
        throw new NoeticErrorImpl({
          kind: 'acp_outcome_unknown',
          stepId,
        });
      }
      latest = parsed.success ? parsed.data : undefined;
      return latest;
    },
    decide: (promptId, run) =>
      decideOnce({
        intent: new StepIntent(
          storage,
          pendingEntryKey(executionId, `${path}/steering:${promptId}`),
          ledger,
          guard,
        ),
        stepId,
        run,
      }),
    async clear() {
      await intent.clear().catch(() => undefined);
    },
    write,
    async fail() {
      if (latest) {
        // Unwritten, the outcome only counts as unknown.
        await write({
          ...latest,
          failed: true,
        }).catch(() => undefined);
      }
    },
  };
}

/** Run a prompt's steering decision once: a resumed step gets the one already made. */
async function decideOnce({
  intent,
  stepId,
  run,
}: {
  intent: StepIntent;
  stepId: string;
  run: () => Promise<SteeringDecision | undefined>;
}): Promise<SteeringDecision | undefined> {
  const stored = await intent.read();
  if (stored !== null) {
    const parsed = SteeringRecord.safeParse(stored);
    if (!parsed.success) {
      throw new NoeticErrorImpl({
        kind: 'acp_outcome_unknown',
        stepId,
      });
    }
    return parsed.data.decision;
  }
  await intent.write({
    deciding: true,
  });
  const result = await run();
  await intent.write({
    decided: true,
    decision: result,
  });
  return result;
}

/** Match a redelivered bridge request to the original call when the keeper reconnects. */
export class BridgedCallRecords {
  private readonly seen = new Map<string, number>();
  private mode: BridgeMode = 'fresh';
  private path?: string;
  private prompt?: number;
  /** The agent goes on with a session of an earlier host: it has the results that are on record. */
  private goesOn = false;
  /** Whether those results are known to be its own. */
  private isSettled = false;
  /** How many calls the agent made in this run of the step, by what tells equal ones. */
  private readonly made = new Map<string, number>();
  /** The calls that have their number, by path. */
  private readonly actions = new Map<string, Required<Action>>();

  bind(path: string | undefined, mode: BridgeMode, prompt?: number): void {
    this.mode = mode;
    this.path = path;
    this.prompt = prompt;
    this.goesOn ||= mode !== 'fresh';
    this.isSettled = false;
    this.seen.clear();
  }

  /**
   * Which one the call at `path` is of the equal calls of its step. An agent that is asked again makes
   * them anew, so they are told apart by their order. One that goes on makes the ones after those that
   * it has the results of.
   */
  private numberCall(
    {
      ledger,
      step,
      path,
    }: {
      ledger: StepLedger;
      step: string;
      path: string;
    },
    own: Pick<Required<Action>, 'place' | 'call'>,
    known: number | undefined,
  ): Required<Action> {
    const before = this.actions.get(path);
    if (before?.call === own.call) {
      return before;
    }
    const next = this.made.get(own.call) ?? this.countAnswered(ledger, step, own.call);
    const action = {
      ...own,
      nth: known ?? next,
    };
    this.made.set(own.call, Math.max(next, action.nth + 1));
    this.actions.set(path, action);
    return action;
  }

  /** The records of the calls that the agent has the results of, if it goes on. */
  private answered(ledger: StepLedger, step: string): Iterable<StepLedgerEntry> {
    const prefixes = this.prefixes(step, `${step}/prompt:${this.prompt}/bridged:`, true);
    return callsWithin(ledger.savedEntries(), prefixes);
  }

  /** Before the agent makes its first call here: what it was told as done is not found for that. */
  private settleAnswered(ledger: StepLedger | undefined, step: string): void {
    if (ledger && this.goesOn && !this.isSettled) {
      this.isSettled = true;
      ledger.settleBridged(step, this.answered(ledger, step));
    }
  }

  /** How many equal calls the agent has the results of. No later one is taken for one of them. */
  private countAnswered(ledger: StepLedger, step: string, call: string): number {
    if (!this.goesOn) {
      return 0;
    }
    let count = 0;
    for (const { output } of this.answered(ledger, step)) {
      const action = BridgedOutputSchema.safeParse(output).data?.action;
      if (action?.call === call) {
        ledger.actions.stand(action);
        count = Math.max(count, action.nth + 1);
      }
    }
    return count;
  }

  async recordFor(opts: BridgedCallRequest): Promise<BridgedCallRecord> {
    const { ctx, stepId, tool, wireName, agentCallId } = opts;
    const inputHash = hashStepInput({
      name: wireName,
      arguments: opts.args,
    });
    if (this.mode === 'collect' && inputHash === undefined && tool?.durable !== false) {
      throw new NoeticErrorImpl({
        kind: 'acp_outcome_unknown',
        stepId,
      });
    }
    const { step, path, anonymous, prior, stable, otherPrompts } = this.placeCall({
      ...opts,
      inputHash,
    });
    if (this.mode === 'attach' && prior === undefined) {
      return {
        ...unrecordedCall(path),
        blocked: true,
      };
    }
    const impl = ctx instanceof ContextImpl ? ctx : undefined;
    const ledger = impl?.ledger;
    this.settleAnswered(ledger, step);
    // `durable: false` records nothing, and may run again.
    if (tool?.durable === false) {
      return unrecordedCall(path);
    }
    // Unhashable arguments cannot be matched to a record.
    if (!ledger || inputHash === undefined) {
      return {
        ...unrecordedCall(path),
        mayHaveRun: opts.redelivered,
      };
    }
    const prompt = this.prompt;
    const identity = prior
      ? undefined
      : await this.bindInput({
          ctx,
          ledger,
          step,
          path,
          anonymous,
          stable,
          inputHash,
          stepId,
          otherPrompts,
        });
    const hasEffect = tool?.durable === true;
    return {
      ...recordedCall({
        ctx: impl,
        ledger,
        path,
        stepId,
        inputHash,
        prompt,
        agentCallId,
        hasEffect,
        actionAt: () => this.actions.get(path),
      }),
      numbered: (own, known) =>
        this.numberCall(
          {
            ledger,
            step,
            path,
          },
          own,
          known,
        ),
      // A `durable: true` tool's intent record says whether it was running.
      ...(hasEffect
        ? {}
        : {
            running: identity?.running,
            mayHaveRun: opts.redelivered && identity?.wasRunning !== false,
          }),
    };
  }

  /** The call's path in the step's records: an earlier attempt's when it is the same call. */
  private placeCall({
    ctx,
    stepId,
    tool,
    wireName,
    agentCallId,
    attributed,
    inputHash,
  }: BridgedCallRequest & {
    inputHash: string | undefined;
  }): {
    step: string;
    path: string;
    /** Where the call goes when the agent gives it no id. */
    anonymous: string;
    prior: string | undefined;
    /** Whether the agent's own id for the call names its path. */
    stable: boolean;
    otherPrompts: boolean;
  } {
    const step = this.path ?? stepPathOf(ctx) ?? stepId;
    const prompt = this.prompt;
    const otherPrompts = this.mode === 'collect' && !attributed;
    const scope = prompt === undefined ? step : `${step}/prompt:${prompt}`;
    const call = `${wireName}:${inputHash ?? 'unhashed'}`;
    const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
    const saved = this.mode !== 'fresh' && tool?.durable !== false ? ledger : undefined;
    const pathAt = (n: number): string => `${scope}/bridged:${call}#${n}`;
    let order = this.seen.get(call) ?? 0;
    const prior = saved
      ? this.savedPath({
          ledger: saved,
          step,
          scope,
          stepId,
          agentCallId,
          inputHash,
          otherPrompts,
        })
      : undefined;
    while (prior === undefined && saved?.has(pathAt(order))) {
      order += 1;
    }
    // Keep stable IDs at the step path so a reused ID cannot execute twice.
    const stable =
      agentCallId === undefined ? undefined : `${step}/bridged:id:${hashStepInput(agentCallId)}`;
    if (prior === undefined && stable === undefined) {
      this.seen.set(call, order + 1);
    }
    const anonymous = pathAt(order);
    return {
      step,
      path: prior ?? stable ?? anonymous,
      anonymous,
      prior,
      stable: stable !== undefined,
      otherPrompts,
    };
  }

  private async bindInput({
    ctx,
    ledger,
    step,
    path,
    anonymous,
    stable,
    inputHash,
    stepId,
    otherPrompts,
  }: {
    ctx: Context<ContextData>;
    ledger: StepLedger;
    step: string;
    path: string;
    anonymous: string;
    stable: boolean;
    inputHash: string;
    stepId: string;
    otherPrompts: boolean;
  }): Promise<CallIdentity | undefined> {
    const storage = storageOf(ctx);
    if (!storage) {
      return undefined;
    }
    const guard = ctx instanceof ContextImpl ? ctx.namedWriterGuard() : undefined;
    const intent = (path: string) =>
      new StepIntent(storage, pendingEntryKey(runRootOf(ctx).id, `${path}/tool`), ledger, guard);
    const identity = intent(path);
    const saved = await identity.read();
    const prompt = this.prompt;
    const running = (running: boolean): Promise<void> =>
      identity.write({
        inputHash,
        running,
        ...(prompt === undefined
          ? {}
          : {
              prompt,
            }),
      });
    if (otherPrompts && saved === null) {
      await this.checkEarlierIntent(storage, runRootOf(ctx).id, step, inputHash, stepId, stable);
    }
    if (!stable && this.mode !== 'fresh') {
      await this.checkIdentifiedIntent(storage, runRootOf(ctx).id, step, inputHash, stepId);
    }
    if (
      saved === null &&
      (this.mode === 'fresh' || !stable || (await intent(anonymous).read()) === null)
    ) {
      await running(false);
      return {
        running,
        wasRunning: false,
      };
    }
    if (stable && this.isSameCall(saved, inputHash)) {
      return {
        running,
        // A record from before this was kept cannot rule it out.
        wasRunning: Reflect.get(Object(saved), 'running') !== false,
      };
    }
    throw new NoeticErrorImpl({
      kind: 'acp_outcome_unknown',
      stepId,
    });
  }

  /** A call without an id could be one the agent already made under an id. */
  private async checkIdentifiedIntent(
    storage: StorageAdapter,
    executionId: string,
    step: string,
    inputHash: string,
    stepId: string,
  ): Promise<void> {
    const prefix = pendingEntryKey(executionId, `${step}/bridged:id:`);
    for (const key of await storage.list(prefix)) {
      if (!key.endsWith('/tool')) {
        continue;
      }
      const other = await new StepIntent(storage, key).read();
      if (this.isSameCall(other, inputHash)) {
        throw new NoeticErrorImpl({
          kind: 'acp_outcome_unknown',
          stepId,
        });
      }
    }
  }

  /** Whether a stored intent is of this prompt's call with the same input. */
  private isSameCall(intent: unknown, inputHash: string): boolean {
    return (
      typeof intent === 'object' &&
      intent !== null &&
      Reflect.get(intent, 'prompt') === this.prompt &&
      Reflect.get(intent, 'inputHash') === inputHash
    );
  }

  /** Before collection proves where the call belongs, earlier intents can still be redelivered. */
  private async checkEarlierIntent(
    storage: StorageAdapter,
    executionId: string,
    step: string,
    inputHash: string,
    stepId: string,
    stable: boolean,
  ): Promise<void> {
    const prefix = pendingEntryKey(executionId, `${step}/`);
    for (const key of await storage.list(prefix)) {
      const call = key.slice(prefix.length).replace(/^prompt:\d+\//, '');
      if (!call.startsWith('bridged:') || !call.endsWith('/tool')) {
        continue;
      }
      const other = await new StepIntent(storage, key).read();
      if (
        other &&
        typeof other === 'object' &&
        Reflect.get(other, 'inputHash') === inputHash &&
        (!stable || !call.startsWith('bridged:id:'))
      ) {
        throw new NoeticErrorImpl({
          kind: 'acp_outcome_unknown',
          stepId,
        });
      }
    }
  }

  private savedPath({
    ledger,
    step,
    scope,
    stepId,
    agentCallId,
    inputHash,
    otherPrompts,
  }: {
    ledger: StepLedger;
    step: string;
    scope: string;
    stepId: string;
    agentCallId?: string;
    inputHash?: string;
    otherPrompts: boolean;
  }): string | undefined {
    if (this.mode === 'attach') {
      return this.attachPath(ledger, step, agentCallId, inputHash);
    }
    const active = `${scope}/bridged:`;
    const prefixes = this.prefixes(step, active, otherPrompts);
    let unmatched = false;
    for (const entry of callsWithin(ledger.savedEntries(), prefixes)) {
      const saved = BridgedOutputSchema.safeParse(entry.output);
      const id = saved.success ? saved.data.agentCallId : undefined;
      const samePrompt = saved.success
        ? saved.data.prompt === this.prompt
        : entry.path.startsWith(active);
      if (agentCallId !== undefined && id === agentCallId) {
        if (!samePrompt || entry.inputHash !== inputHash) {
          throw new NoeticErrorImpl({
            kind: 'acp_outcome_unknown',
            stepId,
          });
        }
        return entry.path;
      }
      unmatched ||=
        (samePrompt || otherPrompts) &&
        entry.inputHash === inputHash &&
        (agentCallId === undefined || id === undefined);
    }
    if (unmatched || this.mode === 'legacy') {
      throw new NoeticErrorImpl({
        kind: 'acp_outcome_unknown',
        stepId,
      });
    }
    return undefined;
  }

  private attachPath(
    ledger: StepLedger,
    step: string,
    id?: string,
    inputHash?: string,
  ): string | undefined {
    if (id === undefined || inputHash === undefined) {
      return undefined;
    }
    const path = `${step}/bridged:id:${hashStepInput(id)}`;
    for (const entry of ledger.savedEntries()) {
      if (entry.path !== path || entry.kind !== BRIDGED_KIND || entry.inputHash !== inputHash) {
        continue;
      }
      const result = BridgedOutputSchema.safeParse(entry.output);
      if (result.success && result.data.agentCallId === id && result.data.prompt === this.prompt) {
        return path;
      }
    }
    return undefined;
  }

  private prefixes(step: string, active: string, otherPrompts: boolean): string[] {
    const prefixes = [
      `${step}/bridged:`,
      active,
    ];
    if (otherPrompts) {
      for (let i = 1; i < (this.prompt ?? 0); i += 1) {
        prefixes.push(`${step}/prompt:${i}/bridged:`);
      }
    }
    return prefixes;
  }
}

function unrecordedCall(path: string): BridgedCallRecord {
  return {
    id: `acp:${path}`,
    take: () => undefined,
    store: async () => false,
  };
}

function recordedCall({
  ctx,
  ledger,
  path,
  stepId,
  inputHash,
  prompt,
  agentCallId,
  hasEffect,
  actionAt,
}: {
  ctx: ContextImpl;
  ledger: StepLedger;
  path: string;
  stepId: string;
  inputHash: string;
  prompt: number | undefined;
  agentCallId: string | undefined;
  hasEffect: boolean;
  actionAt: () => Required<Action> | undefined;
}): BridgedCallRecord {
  return {
    id: `acp:${path}`,
    take: () => {
      const entry = ledger.take(path, {
        id: stepId,
        kind: BRIDGED_KIND,
        inputHash,
        contextNamespace: ctx.contextNamespace,
        namespaceOwner: ctx.namespacePath(),
      });
      const parsed = entry ? BridgedOutputSchema.safeParse(entry.output) : undefined;
      return parsed?.success ? parsed.data : undefined;
    },
    store: async (result) => {
      if (result.held !== undefined) {
        return false;
      }
      if (hasEffect) {
        ledger.noteEffect(path);
      }
      return ledger.record(
        {
          path,
          stepId,
          kind: BRIDGED_KIND,
          inputHash,
          contextNamespace: ctx.contextNamespace,
          namespaceOwner: ctx.namespacePath(),
          output: {
            ...(prompt === undefined
              ? {}
              : {
                  prompt,
                }),
            ...(agentCallId === undefined
              ? {}
              : {
                  agentCallId,
                }),
            action: actionAt(),
            output: result.output,
            ...(result.result === undefined
              ? {}
              : {
                  result: result.result,
                }),
            ...(result.error === undefined
              ? {}
              : {
                  error: result.error,
                }),
          },
          completedAt: new Date().toISOString(),
        },
        undefined,
        ctx.namedWriterGuard(),
      );
    },
  };
}

function* callsWithin(
  entries: Iterable<StepLedgerEntry>,
  prefixes: string[],
): Generator<StepLedgerEntry> {
  for (const entry of entries) {
    const direct = prefixes.some(
      (prefix) => entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes('/'),
    );
    if (entry.kind === BRIDGED_KIND && direct) {
      yield entry;
    }
  }
}

function movedAgent(stepId: string, started: string, now: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'ACP_SESSION_ADAPTER_CONFLICT',
    message: `step.acpAgent(${JSON.stringify(stepId)}) resumes an agent started through the subprocess adapter '${started}', but now runs through '${now}'.`,
    hint: `Resume with the step, its agent and \`environment.subprocess\` resolving to '${started}', as in the run that started the agent.`,
  });
}

/** Older records do not say whose they are. */
const OfStepSchema = z.object({
  stepId: z.string(),
});

/** A keyed step cannot prove whether a positional intent from another lane is its own. */
async function hasOtherSession(
  storage: StorageAdapter,
  executionId: string,
  stepId: string,
): Promise<boolean> {
  const prefix = pendingEntryKey(executionId, '/');
  const suffix = '/acp-session';
  for (const key of await storage.list(prefix)) {
    if (!key.endsWith(suffix)) {
      continue;
    }
    const record = await new StepIntent(storage, key).read();
    const { data } = OfStepSchema.safeParse(record);
    const path = key.slice(0, -suffix.length);
    const id = data?.stepId ?? path.slice(path.lastIndexOf('/') + 1).replace(/#\d+$/, '');
    if (record !== null && id === stepId) {
      return true;
    }
  }
  return false;
}

//#endregion
