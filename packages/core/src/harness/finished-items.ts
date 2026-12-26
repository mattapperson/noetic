/**
 * What an execution that was cut off had added to its conversation, read from its step ledger
 * (spec 08 § Delivery Modes): the items a resumed run would put back before it goes on.
 */

import { neededInGroups, withoutLoneReasoning } from '@noetic-tools/context';
import type {
  AgentHarnessContract,
  Context,
  FunctionCallItem,
  FunctionCallOutputItem,
  Item,
} from '@noetic-tools/types';
import { isFunctionCall } from '../interpreter/typeguards';
import { ContextImpl, MODEL_CALL_STEP } from '../runtime/context-impl';
import type { CarriedCalls } from '../runtime/durable/carried-calls';
import {
  CALL_KIND,
  CALL_SEGMENT,
  callsOfEntry,
  finishedCalls,
  isInOwnConversation,
  isOfUse,
  itemsOfStep,
  ROUND_KIND,
  resultItem,
  roundPath,
} from '../runtime/durable/carried-calls';
import type { StepLedgerEntry, StepLedgerWindow } from '../runtime/durable/step-ledger';
import type { HeldCalls, HeldRecord } from '../runtime/held-calls';
import { heldArgsHash, heldCallsOf, heldScopeOf, holdIdAt } from '../runtime/held-calls';
import { INTERRUPT_REASON } from '../runtime/message-queue';
import { unansweredCalls, withEveryCallAnswered } from '../util/answered-calls';
import { notRunResult } from '../util/not-run';
import { sanitizeToolNameForWire } from '../util/tool-name';
import type { CallLedger } from './model-rounds';
import { CallOutputSchema, hasMoreToDo, RoundOutputSchema } from './model-rounds';
import { inOrder } from './recorded-tool-calls';

//#region Types

/** What it takes to read a ledger's items. */
interface Reading extends Holding, Partial<FinishedOptions> {
  parse(raw: unknown[]): Item[];
}

/** Where to read what is held of an execution's calls. */
interface Holding extends Pick<Partial<FinishedOptions>, 'notRun'> {
  executionId: string;
  holds: Pick<HeldCalls, 'prior' | 'closed' | 'hasBegun'>;
}

/** The same, for the calls of the model step at `step`. */
interface HeldBy extends Holding {
  step: string;
}

/** What a run that was cut off had finished. */
export interface FinishedWork {
  readonly items: Item[];
  /** The steers that this work had taken, by message id. */
  readonly steers: string[];
}

/** `FinishedWork`, and what `items` has nothing of. */
export interface AllFinishedWork extends FinishedWork {
  /** The finished calls of model steps in spawned children and parallel paths. */
  readonly carriedCalls: CarriedCalls[];
}

/** What a run that was cut off or parked was to go on from itself, of steps apart. */
export interface FinishedOptions {
  readonly carriedCalls: ReadonlyArray<CarriedCalls>;
  /** The calls that the run, which ended here, did not start (`StepLedger.notRun`). */
  readonly notRun?: ReadonlySet<string>;
}

//#endregion

//#region Helpers

/** Whether a step or round is a spawned child's, a parallel path's, a named context's, or of a model call that code made itself. */
function isApart(entry: StepLedgerEntry): boolean {
  return (
    isInOwnConversation(entry) ||
    entry.contextNamespace !== undefined ||
    entry.path.includes(`/${MODEL_CALL_STEP}:`)
  );
}

/** The path of the unfinished model step whose first round `entry` is. */
function unfinishedStepOf(
  { path, kind }: StepLedgerEntry,
  { entries }: StepLedgerWindow,
): string | undefined {
  const first = roundPath('', 0);
  if (kind !== ROUND_KIND || !path.endsWith(first)) {
    return undefined;
  }
  // A host can die once its step is on record, and before the step's rounds leave it.
  const step = path.slice(0, -first.length);
  return entries.has(step) ? undefined : step;
}

/** The result on record of each call in `items`, those the round at `path` was cut off with. */
function resultsOf(
  { entries }: StepLedgerWindow,
  path: string,
  items: ReadonlyArray<Item>,
): FunctionCallOutputItem[] {
  return items.filter(isFunctionCall).flatMap(({ callId }) => {
    const entry = entries.get(`${path}${CALL_SEGMENT}${callId}`);
    const call = entry?.kind === CALL_KIND && CallOutputSchema.safeParse(entry.output).data;
    return call ? resultItem(callId, call) : [];
  });
}

/** Whether `held` is the record of `call` as the model made it, and not of another with its id. */
export function isCallOf({ name, rawHash }: HeldRecord, call: FunctionCallItem): boolean {
  if (call.name !== name && call.name !== sanitizeToolNameForWire(name)) {
    return false;
  }
  try {
    return rawHash === heldArgsHash(name, JSON.parse(call.arguments));
  } catch {
    return false;
  }
}

/**
 * Whether the tool of a call without a result may have begun. The run itself can say that it did
 * not, or else only a record of the call: it was held for approval, and nothing notes a start since.
 * That is so for one that a steer skipped too.
 */
async function mayHaveBegun(
  { executionId, holds, step, notRun }: HeldBy,
  call: FunctionCallItem,
): Promise<boolean> {
  if (notRun?.has(`${step}${CALL_SEGMENT}${call.callId}`)) {
    return false;
  }
  for (const holdId of [
    holdIdAt(step, call.callId),
    call.callId,
  ]) {
    const { record, denied } = await holds.prior(executionId, holdId, () => false);
    const held = record ?? denied ?? (await holds.closed(executionId, holdId));
    if (held && (held.place ?? step) === step && isCallOf(held, call)) {
      return holds.hasBegun(executionId, held);
    }
  }
  return true;
}

/**
 * The items of a round that was cut off, `all` that is known of it. A call without a result that is
 * known not to have started is left out, for the model to ask for it again. When something else that
 * the same reasoning led to stays, it stays too, and the model is told that it was not run: what a
 * provider does with a part of such a group is undocumented. Any other call is answered.
 */
async function itemsOfCutRound(holding: HeldBy, all: ReadonlyArray<Item>): Promise<Item[]> {
  const notBegun = new Set<Item>();
  for (const call of unansweredCalls(all)) {
    if (!(await mayHaveBegun(holding, call))) {
      notBegun.add(call);
    }
  }
  const needed = new Set(
    [
      ...neededInGroups(all, (item) => notBegun.has(item)).values(),
    ].flat(),
  );
  const left = withoutLoneReasoning(all, (item) => notBegun.has(item) && !needed.has(item));
  const notRun = unansweredCalls(left).filter((call) => needed.has(call));
  return withEveryCallAnswered(
    [
      ...left,
      ...notRun.map(notRunResult),
    ],
    async () => true,
  );
}

/** The rounds of the unfinished model step at `path`, up to the first that a resume would ask for again. */
async function workOfRounds(
  window: StepLedgerWindow,
  path: string,
  reading: Reading,
): Promise<FinishedWork> {
  const { parse } = reading;
  const holding: HeldBy = {
    ...reading,
    step: path,
  };
  const items: Item[] = [];
  const steers: string[] = [];
  for (let round = 0; ; round += 1) {
    const at = roundPath(path, round);
    const entry = window.entries.get(at);
    const saved = entry && RoundOutputSchema.safeParse(entry.output).data;
    if (!saved) {
      return {
        items,
        steers,
      };
    }
    const added = parse(saved.items);
    if (saved.cut && !hasMoreToDo(added)) {
      return {
        items,
        steers,
      };
    }
    steers.push(...(saved.steers ?? []));
    items.push(...parse(entry.items ?? []));
    if (saved.cut) {
      const all = [
        ...added,
        ...resultsOf(window, at, added),
      ];
      items.push(...(await itemsOfCutRound(holding, all)));
      return {
        items,
        steers,
      };
    }
    items.push(...withoutLoneReasoning(added));
  }
}

//#endregion

//#region Public API

/** What a call adds to the conversation. A round that was cut off or steered can end in reasoning that led to nothing. */
export function itemsToKeep(items: ReadonlyArray<Item>): Item[] {
  return withoutLoneReasoning(items);
}

/**
 * The `items` of a round that an earlier run had begun, once the run that resumed it is cut off in it
 * too. A call that this one did not get back to has the result that is on record. Without one it is
 * left out or said not to have run when it is known not to have started, and answered otherwise.
 */
export async function itemsOfResumedRound(
  items: ReadonlyArray<Item>,
  {
    ctx,
    harness,
    calls,
  }: {
    ctx: Context | undefined;
    harness: AgentHarnessContract;
    calls: Pick<CallLedger, 'take'> | undefined;
  },
): Promise<ReadonlyArray<Item>> {
  // Nothing else keeps what a run that was cut off had.
  if (ctx?.abortReason !== INTERRUPT_REASON) {
    return items;
  }
  const holding: HeldBy = {
    step: ctx instanceof ContextImpl ? ctx.currentPath() : '',
    executionId: heldScopeOf(ctx),
    holds: heldCallsOf(harness),
  };
  const answered = new Set(
    items.flatMap((item) => (item.type === 'function_call_output' ? item.callId : [])),
  );
  const recorded = items.filter(isFunctionCall).flatMap((call) => {
    const result = answered.has(call.callId) ? undefined : calls?.take(call);
    return result ? resultItem(call.callId, result) : [];
  });
  return itemsOfCutRound(holding, [
    ...items,
    ...recorded,
  ]);
}

/**
 * The items that the finished steps and rounds of the run in `window` added to the thread's
 * conversation, in order, and the steers they took. A call that had not started is left out or said
 * not to have run, and any other has a result.
 */
export async function finishedWork(
  window: StepLedgerWindow,
  reading: Reading,
): Promise<FinishedWork> {
  const items: Item[] = [];
  const steers: string[] = [];
  for (const entry of inOrder(window).filter((saved) => !isApart(saved))) {
    const step = unfinishedStepOf(entry, window);
    if (step !== undefined) {
      const rounds = await workOfRounds(window, step, reading);
      items.push(...rounds.items);
      steers.push(...rounds.steers);
    }
    if (entry.kind !== ROUND_KIND && entry.kind !== CALL_KIND) {
      items.push(...withoutLoneReasoning(reading.parse(itemsOfStep(entry))));
      steers.push(...(entry.steers ?? []));
    }
  }
  return {
    items,
    steers,
  };
}

/**
 * The finished tool calls that the run in `window` made in conversations other than the thread's,
 * by the path of the model step, those that it was to go on from itself (`carriedCalls`) with them.
 */
export async function finishedCallsApart(
  window: StepLedgerWindow,
  reading: Reading,
): Promise<CarriedCalls[]> {
  const { carriedCalls: earlier = [] } = reading;
  const placeOf = (calls: CarriedCalls): string => calls.flowPath ?? calls.path;
  /** What the steps of this run had, by path. */
  const own = new Map<string, CarriedCalls>();
  /** Those that a step with another input went on from: they come after all others. */
  const taken = new Set<CarriedCalls>();
  const add = (calls: CarriedCalls, keepsEarlier: boolean): void => {
    // The step may have been given something else than the one that it went on from.
    const before =
      own.get(calls.path) ??
      earlier.find(({ path }) => path === calls.path) ??
      earlier.find((had) => placeOf(had) === placeOf(calls));
    if (before && before.path !== calls.path) {
      taken.add(before);
    }
    own.set(calls.path, {
      ...calls,
      items: [
        ...(keepsEarlier ? (before?.items ?? []) : []),
        ...calls.items,
      ],
    });
  };
  for (const entry of inOrder(window)) {
    // A finished step's entry has what the step went on from too.
    for (const calls of callsOfEntry(entry).filter(isOfUse)) {
      // That of a path that failed or lost a race can have a call that did not end.
      const holding: HeldBy = {
        ...reading,
        step: calls.path,
      };
      add(
        {
          ...calls,
          items: await itemsOfCutRound(holding, reading.parse(calls.items)),
        },
        false,
      );
    }
    const step = unfinishedStepOf(entry, window);
    const isNamed = entry.contextNamespace !== undefined;
    if (step !== undefined && !isNamed && isInOwnConversation(entry)) {
      const { items } = await workOfRounds(window, step, reading);
      add(
        {
          path: step,
          flowPath: entry.flowPath,
          items: finishedCalls(items),
        },
        true,
      );
    }
  }
  const others = earlier.filter(({ path }) => !own.has(path));
  return [
    ...own.values(),
    ...others.filter((calls) => !taken.has(calls)),
    ...others.filter((calls) => taken.has(calls)),
  ].filter(isOfUse);
}

//#endregion
