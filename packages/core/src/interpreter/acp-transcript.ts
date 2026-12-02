import type {
  AcpContentBlock,
  AcpSessionPolicy,
  AcpTurnResult,
  Context,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { isContextThread } from '../runtime/durable/invocations';
import type { SessionStore, Transcript } from '../runtime/durable/session-store';
import { createSessionStore } from '../runtime/durable/session-store';

import { jsonDigest } from '../util/json-digest';

import type { renderLayerContext } from './acp-layers';
import type { AcpSessionRecord, AcpSessionRecords } from './acp-resume';
import type { SessionResolution } from './acp-session';

type Policy = NonNullable<AcpSessionPolicy['transcript']>;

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

/** Plan the provider's prompt and cursor without changing the unscoped ACP path. */
export async function prepareTranscript(opts: {
  ctx: Context;
  session: AcpSessionPolicy | undefined;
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
  const { ctx, session, binding } = opts;
  const policy = session?.transcript;
  const projected = policy ? await policy.project(opts.history) : opts.history;
  const input = ctx.itemLog.items.slice(opts.history.length);
  const eligible =
    policy &&
    binding &&
    opts.sessions &&
    !opts.recorded &&
    !session.reuse &&
    !session.load &&
    (session.keepAlive ?? 'step') === 'step' &&
    !opts.blocks?.length &&
    !opts.servesTools;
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
          }
        : undefined,
    rendered,
    collectRequired: opts.recorded !== undefined && (policy !== undefined || !opts.recorded.sent),
    history(loaded?: boolean) {
      return loaded && warm ? projected.slice(warm.boundary) : projected;
    },
    async keep(resolution: SessionResolution, result: AcpTurnResult) {
      const { connection, session: live } = resolution.live;
      if (
        !transcript ||
        !connection.reattach ||
        !connection.detach ||
        !connection.loadCompletedSession ||
        input.length !== 1 ||
        !textHistory(input, opts.prompt) ||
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
        await transcript.keep(live.sessionId, known);
      }
    },
  };
}

/**
 * A transcript is consumed before load. Only a cursor from a finished
 * invocation is eligible, so a stopped prompt cannot lend its transcript to
 * another turn.
 */
async function takeTranscript(opts: {
  ctx: Context;
  policy: Policy;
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
    !storage?.swap ||
    !isContextThread(ctx.threadId)
  ) {
    return undefined;
  }
  const store = createSessionStore(storage);
  const history = opts.history;
  if (!textHistory(history)) {
    return undefined;
  }
  const prior = await edit(ctx, store, (saved, receipt) => ({
    rows: saved.filter((row) => row.provider !== provider),
    value: saved.find((row) => row.provider === provider && receipt(row.executionId)),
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
        binding,
        generation: policy.generation,
        executionId: ctx.id,
        sessionId,
        boundary: projected.length,
        digest: await jsonDigest(projected),
      };
      await edit(ctx, store, (saved) => ({
        rows: [
          ...saved.filter((row) => row.provider !== provider),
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
  change: (
    saved: Transcript[],
    completed: (executionId: string) => boolean,
  ) => {
    rows: Transcript[];
    value?: T;
  },
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const { raw, record } = await store.read(ctx.threadId);
    await ctx.ledger?.verifyHeld();
    if (
      !record?.turn?.invocationId ||
      record.turn.executionId !== ctx.id ||
      record.term !== ctx.ledger?.writerTerm ||
      record.retired
    ) {
      return undefined;
    }
    const next = change(
      record.transcripts ?? [],
      (id) =>
        record.invocations?.some((row) => row.executionId === id && row.status === 'completed') ===
        true,
    );
    if (
      await store.swap?.(ctx.threadId, raw, {
        ...record,
        transcripts: next.rows,
      })
    ) {
      await ctx.ledger?.verifyHeld();
      return next.value;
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
