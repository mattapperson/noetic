import type {
  AcpContentBlock,
  AcpSessionPolicy,
  AcpTurnResult,
  Context,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import { ContextImpl, rootIdOf } from '../runtime/context-impl';
import type { SessionStore, Transcript } from '../runtime/durable/session-store';
import { createSessionStore } from '../runtime/durable/session-store';

import { jsonDigest } from '../util/json';

import type { renderLayerContext } from './acp-layers';
import type { AcpSessionRecord, AcpSessionRecords } from './acp-resume';
import type { SessionResolution } from './acp-session';

type Policy = NonNullable<AcpSessionPolicy['transcript']>;
type Selected = Policy & {
  current(): boolean;
};

export function selectTranscript(policy: Policy | undefined): Selected | undefined {
  if (!policy) {
    return undefined;
  }
  const { binding, generation, project } = policy;
  return {
    binding,
    generation,
    project,
    current() {
      const live = policy;
      return (
        live?.binding === binding && live.generation === generation && live.project === project
      );
    },
  };
}

export function checkTranscript(policy: Selected | undefined): void {
  if (policy && !policy.current()) {
    throw new NoeticConfigError({
      code: 'CONTEXT_ENTRY_UNAVAILABLE',
      message: 'The named context transcript policy changed before dispatch.',
      hint: 'Start a turn with the current context bindings.',
    });
  }
}

export async function bindTranscript(policy: Policy | undefined, settings: object) {
  return (
    policy &&
    jsonDigest([
      policy.binding,
      policy.generation,
      settings,
    ])
  );
}

/**
 * Whether the step can go on from a kept transcript: a first attempt, on a connection
 * of its own, that sends text alone and serves no tools.
 */
function mayTakeTranscript({
  session,
  sessions,
  recorded,
  blocks,
  servesTools,
}: {
  session: AcpSessionPolicy | undefined;
  sessions: AcpSessionRecords | undefined;
  recorded: AcpSessionRecord | undefined;
  blocks: readonly AcpContentBlock[] | undefined;
  servesTools: boolean;
}): boolean {
  return (
    sessions !== undefined &&
    !recorded &&
    !session?.reuse &&
    !session?.load &&
    (session?.keepAlive ?? 'step') === 'step' &&
    !blocks?.length &&
    !servesTools
  );
}

/** Plan the provider's prompt and cursor without changing the unscoped ACP path. */
export async function prepareTranscript(opts: {
  ctx: Context;
  session: AcpSessionPolicy | undefined;
  policy: Selected | undefined;
  binding: string | undefined;
  provider: string;
  history: Item[];
  prompt: string;
  blocks: readonly AcpContentBlock[] | undefined;
  sessions: AcpSessionRecords | undefined;
  recorded: AcpSessionRecord | undefined;
  servesTools: boolean;
  render(): ReturnType<typeof renderLayerContext>;
}) {
  const { ctx, policy, binding } = opts;
  const projected = policy ? await policy.project(opts.history) : opts.history;
  const input = ctx.itemLog.items.slice(opts.history.length);
  const eligible = policy && binding && mayTakeTranscript(opts);
  const rendered = eligible ? await opts.render() : undefined;
  const transcript =
    eligible && rendered?.text === ''
      ? await takeTranscript({
          ctx,
          policy,
          provider: opts.provider,
          binding,
          history: projected,
        })
      : undefined;
  const warm = transcript?.warm;
  return {
    completed:
      warm && policy
        ? {
            sessionId: warm.sessionId,
            binding: policy.binding,
            check: async () => {
              if (ctx instanceof ContextImpl) {
                await ctx.ledger?.verifyHeld();
              }
              checkTranscript(policy);
            },
          }
        : undefined,
    rendered,
    collectRequired: opts.recorded !== undefined && (policy !== undefined || !opts.recorded.sent),
    history(loaded?: boolean) {
      return loaded && warm ? projected.slice(warm.boundary) : projected;
    },
    keep: (resolution: SessionResolution, result: AcpTurnResult) =>
      keepTurn({
        transcript,
        input,
        prompt: opts.prompt,
        resolution,
        result,
      }),
  };
}

/** Store the finished turn's cursor, when its session can be loaded again and is all plain text. */
async function keepTurn({
  transcript,
  input,
  prompt,
  resolution,
  result,
}: {
  transcript: Awaited<ReturnType<typeof takeTranscript>>;
  input: readonly Item[];
  prompt: string;
  resolution: SessionResolution;
  result: AcpTurnResult;
}): Promise<void> {
  const { connection, session } = resolution.live;
  if (
    !transcript ||
    !connection.reattach ||
    !connection.detach ||
    !connection.loadCompletedSession ||
    input.length !== 1 ||
    !textHistory(input, prompt) ||
    result.items.length === 0
  ) {
    return;
  }
  const known = [
    ...transcript.history,
    ...input,
    ...result.items,
  ];
  if (textHistory(known)) {
    await transcript.keep(session.sessionId, known);
  }
}

/**
 * A transcript is consumed before load. Only a cursor from a finished
 * invocation is eligible, so a stopped prompt cannot lend its transcript to
 * another turn.
 */
async function takeTranscript(opts: {
  ctx: Context;
  policy: Selected;
  provider: string;
  binding: string;
  history: readonly Item[];
}) {
  const { ctx, policy, provider, binding } = opts;
  const storage = frameworkCast<{
    storage?: StorageAdapter;
  }>(ctx.harness.config).storage;
  if (
    !(ctx instanceof ContextImpl) ||
    !ctx.ledger ||
    !storage?.swapGuarded ||
    ctx.namespaceBoundaryId !== undefined ||
    (ctx.invocationId === undefined && ctx.contextNamespace === undefined)
  ) {
    return undefined;
  }
  const store = createSessionStore(storage);
  const history = opts.history;
  if (!textHistory(history)) {
    return undefined;
  }
  const matches = (row: Transcript) =>
    row.provider === provider && row.namespace === ctx.contextNamespace;
  const prior = await edit(ctx, store, policy, (saved, receipt) => ({
    rows: saved.filter((row) => !matches(row)),
    value: saved.find((row) => matches(row) && receipt(row.executionId)),
  }));
  const warm =
    prior &&
    prior.binding === binding &&
    prior.generation === policy.generation &&
    prior.boundary <= history.length &&
    (await jsonDigest(history.slice(0, prior.boundary))) === prior.digest
      ? prior
      : undefined;
  return {
    history,
    warm,
    async keep(sessionId: string, known: readonly Item[]) {
      const projected = await policy.project(known);
      if ((await jsonDigest(projected)) !== (await jsonDigest(known))) {
        return;
      }
      const cursor: Transcript = {
        provider,
        namespace: ctx.contextNamespace,
        binding,
        generation: policy.generation,
        executionId: rootIdOf(ctx),
        sessionId,
        boundary: projected.length,
        digest: await jsonDigest(projected),
      };
      await edit(ctx, store, policy, (saved) => ({
        rows: [
          ...saved.filter((row) => !matches(row)),
          cursor,
        ],
      }));
    },
  };
}

/** A transcript cursor shares the session's writer fence and retirement boundary. */
async function edit<T>(
  ctx: ContextImpl,
  store: SessionStore,
  policy: Selected,
  change: (
    saved: Transcript[],
    completed: (executionId: string) => boolean,
  ) => {
    rows: Transcript[];
    value?: T;
  },
): Promise<T | undefined> {
  const writer = ctx.writerGuard();
  const guard = {
    key: writer.key,
    check: (value: unknown) => policy.current() && writer.check(value),
  };
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const { raw, record } = await store.read(ctx.threadId);
    await ctx.ledger?.verifyHeld();
    if (
      record?.turn?.executionId !== rootIdOf(ctx) ||
      record.term !== ctx.ledger?.writerTerm ||
      record.retired
    ) {
      return undefined;
    }
    const next = change(
      record.transcripts ?? [],
      (id) =>
        record.done?.some((row) => row.executionId === id) === true ||
        record.invocations?.some((row) => row.executionId === id && row.status === 'completed') ===
          true,
    );
    if (
      await store.swapGuarded?.({
        key: ctx.threadId,
        prev: raw,
        next: {
          ...record,
          transcripts: next.rows,
        },
        guard,
      })
    ) {
      await ctx.ledger?.verifyHeld();
      return next.value;
    }
    if (!(await store.allows(guard))) {
      await ctx.ledger?.verifyHeld();
      return undefined;
    }
  }
  throw new NoeticErrorImpl({
    kind: 'ledger_write_failed',
    executionId: ctx.id,
    path: 'acp-transcript',
    cause: new Error('The transcript cursor kept changing.'),
  });
}

/** Transcript reuse starts with plain text, without implicit media or tool history. */
function textHistory(items: readonly Item[], exact?: string): boolean {
  return items.every(
    (item) =>
      item.type === 'message' &&
      (item.role === 'user' || item.role === 'assistant') &&
      item.content.every((part) => 'text' in part && typeof part.text === 'string') &&
      (exact === undefined ||
        (item.role === 'user' &&
          item.content.map((part) => ('text' in part ? part.text : '')).join('') === exact)),
  );
}
