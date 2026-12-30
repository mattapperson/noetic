/**
 * The actions that an earlier run left on record: `durable` tool calls, and calls of a connection
 * with a lasting effect. A step that is about to act and has no record of its own asks here whether
 * one of them can be its own (spec 23a § Actions that no step came to).
 *
 * Every record is there for one step. A step of this run claims it by standing where it is with the
 * same call, by replaying the result that it is part of, or by a person's word (`claim`).
 */

import { isBeneath, placesIn } from './parking';

//#region Types

/** What tells one action from others. */
export interface Action {
  /** The path of the step that did it, or of one that it was part of when no more is known. */
  readonly place: string;
  /** What tells the call: its tool or operation and the arguments. None when the record does not say. */
  readonly call?: string;
  /** Which one of several, when the same call was made there more than once. */
  readonly nth?: number;
}

/** An action as it is on record. */
export interface LeftAction extends Action {
  /**
   * No result above it covers it: another step has taken the place that it is at (`StepLedger.leave`).
   */
  readonly isLoose?: true;
  /** It waits for an answer, and has not acted. */
  readonly isWaiting?: true;
  /** An earlier run did it. */
  readonly isEarlier?: true;
  /** It has a record of its own for as long as the turn has any. */
  readonly isKept?: true;
  /** It stands for all that the step at its place did, which may be several calls. */
  readonly isSeveral?: boolean;
  /** What the step at its place was given, if a result of that is on record. */
  readonly inputHash?: string;
  /** The marks of the work that its run had come to by then, with no result (`StepLedger.besideOf`). */
  readonly beside?: ReadonlyArray<string>;
  /** The key that it was sent with, if its place does not say. */
  readonly key?: string;
  /** The tool that was called, and its arguments as text, which may be cut. */
  readonly name?: string;
  readonly shown?: string;
  /** The one that took place, if the step at its place went on with what another had done. */
  readonly origin?: Action;
  /**
   * Where its tool's code ran. What that did beneath it is part of its result, and yet on record as
   * actions of their own: a step has the one or the other. None when the record does not say.
   */
  readonly code?: string;
}

/** An action about to begin. */
export interface ActionAbout {
  readonly place: string;
  /** Its call, in each form that a record can have it. */
  readonly calls: ReadonlyArray<string>;
  /** Its call as a question whether it may be made has it, if that is another form. */
  readonly asked?: string;
  /** Which one of several equal calls of a model's round. */
  readonly nth?: number;
  /** The path that `place` has if its steps are numbered in the order that they were started in. */
  readonly byOrder?: string;
  /** The name of the tool. */
  readonly name?: string;
  /** The marks of the places that it is at. An action with one of them was done beside it. */
  readonly marks?: ReadonlyArray<string>;
  /** The key that a call at a place is sent with, if its record does not say. */
  keyAt?(place: string): string;
  /** A model makes the call: that it has other arguments each time says nothing. */
  readonly isOfModel?: boolean;
}

/** An action on record that can be the one about to begin. */
export interface FoundAction extends LeftAction {
  /** `other`: a call with other arguments, which the code may have made anew. */
  readonly match: 'same' | 'unknown' | 'other';
  /** The step that did it failed since, in this run. */
  readonly hasEnded: boolean;
  /** The step about to act has the number of the one that did it. */
  readonly isInOrder: boolean;
}

/** Who asks whether an action is claimed. */
interface Asking {
  readonly by?: string;
  readonly movedAt?: ReadonlyArray<string>;
}

//#endregion

/**
 * @internal Whether a call with other arguments is also held up by one that finished. If not, only by
 * one that was cut off, of which nobody knows what it did.
 */
export const RULE = {
  holdsForFinished: true,
};

//#region Helpers

/**
 * `path` without what numbers its steps, and without the inputs that they are named by. So too without
 * the ids of the calls, of a model or of an ACP agent, whose tools started them: one that is asked
 * again gives other ones.
 */
function idsOf(path: string): string {
  return withoutCalls(path).replace(/(?::\w{1,13})?(?::after\w+)?#\d+(?=[/[]|$)/g, '');
}

/** The same for a path of an earlier release, which had no inputs: an id with a colon is whole. */
function idsOfEarlier(path: string): string {
  return withoutCalls(path).replace(/#\d+(?=[/[]|$)/g, '');
}

const withoutCalls = (path: string): string =>
  path.replace(/\/round#\d+$/, '').replace(/(\/round#\d+\/call|\/call(?=:acp:)):[^/]*/g, '$1');

const keyOf = ({ place, call = '', nth = 0 }: Action): string => `${place} ${call} ${nth}`;

/** Extracts `place` from a `keyOf` string (`"${place} ${call} ${nth}"`), safe when `place` has spaces. */
const placeOfActionKey = (key: string): string => {
  const lastSpace = key.lastIndexOf(' ');
  if (lastSpace === -1) {
    return key;
  }
  const prevSpace = key.lastIndexOf(' ', lastSpace - 1);
  return prevSpace === -1 ? key : key.slice(0, prevSpace);
};

/** The key of a call without the id of the run: for most it is their place. */
const placeOfKey = (key: string): string => key.slice(key.indexOf(':/') + 1);

/** Who asks: the step at its place, or that call of a model's round. */
const askerOf = ({ place, calls: [call], nth }: ActionAbout): string =>
  keyOf({
    place,
    call,
    nth,
  });

const aboutOf = ({ place, call, nth }: Action): ActionAbout => ({
  place,
  calls:
    call === undefined
      ? []
      : [
          call,
        ],
  nth,
});

export function pushTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) {
    list.push(value);
    return;
  }
  lists.set(key, [
    value,
  ]);
}

const addTo = (sets: Map<string, Set<string>>, name: string, key: string): void => {
  sets.set(name, (sets.get(name) ?? new Set()).add(key));
};

/** Whether `path` is `place` or beneath it. */
export const isWithin = (path: string, place: string): boolean =>
  path === place || isBeneath(path, place);

/** What `path` begins with, up to the number of its step. */
export const startOf = (path: string): string => path.replace(/\d+$/, '');

//#endregion

//#region Public API

/** The actions on record of one execution, and which of them the steps of this run have claimed. */
export class LeftActions {
  private readonly all = new Map<string, LeftAction>();
  /**
   * The keys of those that a step can still have to come to, as an earlier run did them or their step
   * failed: by the ids of the steps that they are in and, if that is known, their call.
   */
  private readonly alike = new Map<string, Set<string>>();
  /** The keys of what earlier runs did, by the ids of the steps, until they are claimed. */
  private readonly earlier = new Map<string, Set<string>>();
  /** Their keys, by each place that they are in. */
  private readonly within = new Map<string, string[]>();
  private readonly indexed = new Set<string>();
  /** Claimed by a person's word. */
  private readonly claimed = new Set<string>();
  /** Where the step is that each of those is of which another step had done. */
  private readonly served = new Map<string, string>();
  /** Claimed by the step that stands there with the same call. */
  private readonly stood = new Set<string>();
  /** For each place whose key was used, the calls that it was sent with, and their last numbers. */
  private readonly numbered = new Map<string, Map<string, number>>();
  /** Those that a person is asked about, for which call, and who has the question. */
  private readonly asked = new Map<
    string,
    {
      readonly call: string | undefined;
      readonly by: string;
      /** Where the step is that has the question. */
      readonly at: string;
      /** It is that very call. */
      readonly isSame: boolean;
    }
  >();
  /** Those that a step waits for which makes that very call, and which one does. */
  private readonly wanted = new Map<string, string>();
  /** Of `stood`, those whose step went on with their result: its code did not run. */
  private readonly settled = new Set<string>();
  /** The keys of actions, by where their code ran. */
  private readonly byCode = new Map<string, Set<string>>();
  /** The steps that code started, by place: where their code is, and what they were given. */
  private readonly started = new Map<string, string | undefined>();
  /** Where a result was replayed, and the input that it was for. */
  private readonly replayed = new Map<string, string | undefined>();
  /** What a step had claimed when it failed, by the place of that step. */
  private readonly ended = new Map<string, string>();
  /** How often the step at a place failed. */
  private readonly failures = new Map<string, number>();
  /** What began and failed, with nothing left of it. */
  private readonly over = new Set<string>();
  /** Where a call was refused, or its long operation failed: nothing is left of it. */
  private readonly refused = new Set<string>();
  /** How often code started a step again after that, by place. */
  private readonly anew = new Map<string, number>();
  /** Those that the host said to go on past: no call with other arguments is held up by them. */
  private readonly passed = new Set<string>();
  /** Those whose result was on record. */
  private readonly finished = new Set<string>();

  /** The result of `action` is on record. */
  noteFinished(action: Action): void {
    this.finished.add(keyOf(action));
  }

  /** The host said to go on past `action`: other calls are other actions. */
  pass(action: Action): void {
    this.passed.add(keyOf(action));
  }

  isPassed(action: Action): boolean {
    return this.passed.has(keyOf(action));
  }

  /** What an earlier run did at `places` or beneath them, and that was not gone past until now. */
  earlierWithin(places: ReadonlyArray<string>): LeftAction[] {
    return [
      ...this.all.values(),
    ].filter(
      (action) =>
        action.isEarlier &&
        !this.isPassed(action) &&
        places.some((place) => isWithin(action.place, place)),
    );
  }

  /**
   * What the next run can find in the way, and goes past after a `continue`: what an earlier run did
   * and no step of this one has come back to, and what this one did. Those whose outcome is not known
   * come first. A call that a model made in this run is not among them: it comes back with its round.
   */
  leftBehind(): Array<
    LeftAction & {
      readonly isFinished: boolean;
    }
  > {
    return [
      ...this.all.values(),
    ]
      .filter((action) =>
        action.isEarlier
          ? !action.isWaiting && !this.isPassed(action) && !this.isClaimed(action)
          : action.name !== undefined,
      )
      .map((action) => ({
        ...action,
        isFinished: this.finished.has(keyOf(action)),
      }))
      .sort((one, other) => Number(one.isFinished) - Number(other.isFinished));
  }

  /** `call` was sent with `key`, or with that of its place. */
  noteKey({ place, call, key }: LeftAction): void {
    if (call === undefined) {
      return;
    }
    const [sentAt = '', number = 0] = (key === undefined ? place : placeOfKey(key)).split('~');
    const numbers = this.numbered.get(sentAt) ?? new Map<string, number>();
    numbers.set(call, Math.max(numbers.get(call) ?? 0, Number(number)));
    this.numbered.set(sentAt, numbers);
  }

  /**
   * The number for the key of `call` at `place`: the one that it had there, or the first after those of
   * other calls. A server gives the outcome of the first call for its key.
   */
  numberOf(place: string, call = ''): number {
    const numbers = this.numbered.get(place) ?? new Map<string, number>();
    return numbers.get(call) ?? Math.max(-1, ...numbers.values()) + 1;
  }

  /** What no step has claimed of the calls that were sent with `key`. */
  sentWith(key: string): LeftAction[] {
    return [
      ...this.all.values(),
    ].filter(
      (action) =>
        !action.isWaiting &&
        !this.isClaimed(action) &&
        (action.key === undefined ? placeOfKey(key) === action.place : action.key === key),
    );
  }

  add(action: LeftAction): void {
    const key = keyOf(action);
    this.noteKey(action);
    if (action.code !== undefined) {
      addTo(this.byCode, action.code, key);
    }
    const known = this.all.get(key);
    if (known && !known.isWaiting && (known.isLoose || !action.isLoose)) {
      // Not each record of it says what it was, or which key it was sent with.
      this.all.set(key, {
        ...known,
        key: known.key ?? action.key,
        name: known.name ?? action.name,
        shown: known.shown ?? action.shown,
        origin: known.origin ?? action.origin,
        code: known.code ?? action.code,
      });
      return;
    }
    this.all.set(key, action);
    if (this.indexed.has(key)) {
      return;
    }
    this.indexed.add(key);
    if (action.isEarlier) {
      this.noteAlike(key, action);
    }
    for (const place of placesIn(action.place)) {
      pushTo(this.within, place, key);
    }
    this.noteEarlier(key);
  }

  clear(): void {
    for (const part of [
      this.all,
      this.indexed,
      this.alike,
      this.earlier,
      this.within,
      this.claimed,
      this.served,
      this.stood,
      this.settled,
      this.byCode,
      this.asked,
      this.wanted,
      this.numbered,
      this.started,
      this.replayed,
      this.ended,
      this.failures,
      this.over,
      this.passed,
      this.finished,
    ]) {
      part.clear();
    }
  }

  /**
   * Purges all in-memory action state at or beneath `path` (e.g., for a dropped open-graph
   * path so reusing the path ID after compaction in the same live turn starts clean).
   */
  forgetWithin(path: string): void {
    const removedKeys = this.removePrimaryActionKeys(path);
    const matchesActionKey = (key: string): boolean =>
      removedKeys.has(key) || isWithin(placeOfActionKey(key), path);
    this.removeKeyedSets(matchesActionKey, removedKeys);
    this.removeKeyedMaps(path, matchesActionKey, removedKeys);
    this.pruneIndexedSets(path, removedKeys);
    this.removePlaceEntries(path);
  }

  private removePrimaryActionKeys(path: string): Set<string> {
    const removedKeys = new Set<string>();
    for (const [key, action] of this.all) {
      if (isWithin(action.place, path)) {
        removedKeys.add(key);
        this.all.delete(key);
      }
    }
    for (const key of this.within.get(path) ?? []) {
      removedKeys.add(key);
      this.all.delete(key);
    }
    return removedKeys;
  }

  private removeKeyedSets(
    matchesActionKey: (key: string) => boolean,
    removedKeys: Set<string>,
  ): void {
    for (const keySet of [
      this.indexed,
      this.claimed,
      this.stood,
      this.settled,
      this.over,
      this.passed,
      this.finished,
    ]) {
      for (const key of [
        ...keySet,
      ]) {
        if (matchesActionKey(key)) {
          removedKeys.add(key);
          keySet.delete(key);
        }
      }
    }
  }

  private removeKeyedMaps(
    path: string,
    matchesActionKey: (key: string) => boolean,
    removedKeys: Set<string>,
  ): void {
    for (const map of [
      this.wanted,
      this.ended,
    ]) {
      for (const key of [
        ...map.keys(),
      ]) {
        if (matchesActionKey(key)) {
          removedKeys.add(key);
          map.delete(key);
        }
      }
    }
    for (const [key, { at }] of [
      ...this.asked.entries(),
    ]) {
      if (matchesActionKey(key) || isWithin(at, path)) {
        removedKeys.add(key);
        this.asked.delete(key);
      }
    }
    for (const [key, servedAt] of [
      ...this.served.entries(),
    ]) {
      if (matchesActionKey(key) || isWithin(servedAt, path)) {
        removedKeys.add(key);
        this.served.delete(key);
      }
    }
  }

  private pruneIndexedSets(path: string, removedKeys: ReadonlySet<string>): void {
    for (const map of [
      this.alike,
      this.earlier,
      this.byCode,
    ]) {
      for (const [mapKey, set] of map) {
        for (const key of removedKeys) {
          set.delete(key);
        }
        if (set.size === 0 || (map === this.byCode && isWithin(mapKey, path))) {
          map.delete(mapKey);
        }
      }
    }
    for (const [place, keys] of this.within) {
      if (isWithin(place, path)) {
        this.within.delete(place);
      } else if (removedKeys.size > 0) {
        const kept = keys.filter((key) => !removedKeys.has(key));
        if (kept.length === 0) {
          this.within.delete(place);
        } else if (kept.length !== keys.length) {
          this.within.set(place, kept);
        }
      }
    }
  }

  private removePlaceEntries(path: string): void {
    for (const placeMap of [
      this.numbered,
      this.started,
      this.replayed,
      this.failures,
      this.anew,
    ]) {
      for (const place of placeMap.keys()) {
        if (isWithin(place, path)) {
          placeMap.delete(place);
        }
      }
    }
    for (const place of this.refused) {
      if (isWithin(place, path)) {
        this.refused.delete(place);
      }
    }
  }

  /** Whether code started a step of this run at `place`. */
  isStarted(place: string): boolean {
    return this.started.has(place);
  }

  /** Code started a step at `place`. */
  noteStarted(place: string, inputHash: string | undefined): void {
    this.started.set(place, inputHash);
  }

  /** The step at `place` goes on with the result on record there, and with all that is part of it. */
  noteReplayed(place: string, inputHash: string | undefined): void {
    this.replayed.set(place, inputHash);
  }

  /** The step at `place` runs after all: the steps in it come to their own actions. */
  dropReplayed(place: string): void {
    this.replayed.delete(place);
  }

  /**
   * The step at `place` goes on from its own `calls` on record there. What is beneath it, or was left
   * there by another step, is not its own.
   */
  standAt(place: string, calls: ReadonlySet<string>): void {
    for (const action of this.at(this.within, place)) {
      if (action.place === place && !action.isLoose && calls.has(action.call ?? '')) {
        this.standOrSettle(action);
      }
    }
  }

  /**
   * One that has its result is told that again, with no code run: what that did stays its own. If the
   * code does run, it begins first (`begin`).
   */
  private standOrSettle(action: LeftAction): void {
    if (this.isWhole(action, true)) {
      this.settle(action);
      return;
    }
    this.stand(action);
  }

  /** The step that is to make the call `action` stands at its place: what is on record of it there is its own. */
  stand(action: Action): void {
    this.stood.add(keyOf(action));
  }

  /** The same, and it goes on with the result of `action`: what its code did is no other step's. */
  settle(action: LeftAction): void {
    this.stand(action);
    this.settled.add(keyOf(action));
    this.noteCode(action);
  }

  /** `action` is to have the result of another: where its own code ran in a try that failed is no part of it. */
  dropCode(action: Action): void {
    const key = keyOf(action);
    const known = this.all.get(key);
    if (known?.code !== undefined) {
      this.all.set(key, {
        ...known,
        code: undefined,
      });
    }
  }

  /** Whether its step goes on with the result of `action`, which no other one has. */
  isSettledAs(action: Action): boolean {
    const key = keyOf(action);
    return this.settled.has(key) && !this.claimed.has(key);
  }

  /** Where the code of `action` ran, if that is on record and did not say. */
  private noteCode(action: LeftAction): void {
    if (this.all.has(keyOf(action))) {
      this.add(action);
    }
  }

  /** `action` begins. Whether a person's word had given what is on record of it to another step. */
  begin(action: LeftAction): boolean {
    this.add(action);
    const key = keyOf(action);
    // Whether it has a record of its own is as this run does it, not as the earlier one did.
    this.all.set(key, {
      ...this.all.get(key),
      ...action,
      isKept: action.isKept,
    });
    this.stand(action);
    this.settled.delete(key);
    this.asked.delete(key);
    this.served.delete(key);
    return this.claimed.delete(key);
  }

  /** `action` did not take place after all. */
  forget(action: Action): void {
    this.all.delete(keyOf(action));
    this.noteOver(action);
  }

  /** `action` failed once. A later try can have done it. */
  noteOver(action: Action): void {
    this.over.add(keyOf(action));
  }

  /** The call at `place` is over for good without having acted, or with what it did known. */
  refuse(place: string): void {
    this.refused.add(place);
  }

  /** How often the call at `place` was over like that and its code then started it again. */
  timesAnew(place: string): number {
    return this.anew.get(place) ?? 0;
  }

  /** `action` belongs to a step that stands elsewhere. */
  claim(action: Action): void {
    this.claimed.add(keyOf(action));
  }

  /** The step that took `action` over did not go on with it. */
  unclaim(action: Action): void {
    const key = keyOf(action);
    this.claimed.delete(key);
    this.served.delete(key);
  }

  /** Whether what was done at `place` belongs to a step that stands elsewhere, by a person's word. */
  isClaimedAt(place: string): boolean {
    return this.at(this.within, place).some(
      (action) => action.place === place && this.claimed.has(keyOf(action)),
    );
  }

  /** The action that took place, of which `action` has the result. */
  originOf(action: Action): Action {
    return this.all.get(keyOf(action))?.origin ?? action;
  }

  /** What was done as `action` is of the step at `place` from now on, and of no other. */
  serve(action: Action, place: string): void {
    this.served.set(keyOf(action), place);
  }

  /** Whether what was done at `path` or beneath it is, or is in part, of a step elsewhere by now. */
  isServedFrom(path: string): boolean {
    return (this.within.get(path) ?? []).some((key) => {
      const place = this.served.get(key);
      return place !== undefined && !isWithin(place, path);
    });
  }

  /**
   * Whether a step elsewhere has a part of what the code did that ran at `code`. The result of that says
   * that all of it was done, so no other step is told so.
   */
  isInParts(code: string | undefined): boolean {
    return (
      code !== undefined &&
      (this.within.get(code) ?? []).some((key) => {
        const place = this.served.get(key);
        return place !== undefined && this.all.get(key)?.place !== code && !isWithin(place, code);
      })
    );
  }

  /** Where the code of `action` ran, if that is on record. That of a step ran at its place. */
  codeAt(action: Action, isOfModel = false): string | undefined {
    return this.all.get(keyOf(action))?.code ?? (isOfModel ? undefined : action.place);
  }

  /** A person is asked about `action` for the call `about` to begin: no other one asks too. */
  ask(action: LeftAction, about: ActionAbout = aboutOf(action)): void {
    this.noteCode(action);
    this.asked.set(keyOf(action), {
      call: about.calls[0],
      by: askerOf(about),
      at: about.place,
      isSame: action.call !== undefined && about.calls.includes(action.call),
    });
  }

  /** The call `about` to begin is `action`, unless that is another step's still to come. */
  want(action: Action, about: ActionAbout): void {
    this.wanted.set(keyOf(action), askerOf(about));
  }

  /** The call `about` to begin has waited. */
  unwant(about: ActionAbout): void {
    for (const [key, by] of this.wanted) {
      if (by === askerOf(about)) {
        this.wanted.delete(key);
      }
    }
  }

  /** The call that had the question about `action` ended without an answer: the next one asks again. */
  unask(action: Action): void {
    this.asked.delete(keyOf(action));
  }

  /** The step at `path` failed. What it did is known to be its own, and may be what a next try is to do. */
  end(path: string): void {
    if (this.refused.delete(path)) {
      this.anew.set(path, this.timesAnew(path) + 1);
    }
    for (const [key, { at }] of this.asked) {
      if (isWithin(at, path)) {
        this.asked.delete(key);
      }
    }
    const had = this.at(this.within, path).filter((action) => this.isHad(action));
    this.restart(path);
    for (const action of had) {
      const key = keyOf(action);
      this.ended.set(key, path);
      this.noteAlike(key, action);
    }
    this.failures.set(path, (this.failures.get(path) ?? 0) + 1);
  }

  /** Which try the step at `path` is, if it or one that it is part of failed there before. */
  triesOf(path: string): string {
    return placesIn(path)
      .flatMap((at, above) => {
        const failures = this.failures.get(at);
        return failures === undefined
          ? []
          : [
              `${above}x${failures}`,
            ];
      })
      .join('_');
  }

  /** Whether a step at `path` failed that had acted, or one that it was part of. */
  hasFailedAt(path: string): boolean {
    return this.at(this.within, path).some((action) => this.hasEndedAround(action, path));
  }

  /** Whether the step at `path` that did `action` failed, or one that it was part of. */
  private hasEndedAround(action: Action, path: string): boolean {
    const ended = this.ended.get(keyOf(action));
    return ended !== undefined && isWithin(path, ended);
  }

  /** Whether the step that did `action` failed since, in this run. */
  hasEnded(action: Action): boolean {
    return this.ended.has(keyOf(action));
  }

  /** What is known of `action`, if its step failed since: for the next try, at the same place. */
  endedAs(action: Action): FoundAction | undefined {
    const known = this.hasEnded(action) ? this.all.get(keyOf(action)) : undefined;
    return (
      known && {
        ...known,
        match: 'same',
        hasEnded: true,
        isInOrder: true,
      }
    );
  }

  /** Whether a step that failed made a call at `place`. */
  hasEndedAt(place: string): boolean {
    return this.at(this.within, place).some(
      (action) => action.place === place && this.ended.has(keyOf(action)),
    );
  }

  /** The code at `path` runs again from its start: what it starts has to come to what it did again. */
  restart(path: string): void {
    for (const places of [
      this.replayed,
      this.failures,
    ]) {
      for (const place of places.keys()) {
        if (isBeneath(place, path)) {
          places.delete(place);
        }
      }
    }
    for (const key of this.within.get(path) ?? []) {
      const action = this.all.get(key);
      this.stood.delete(key);
      this.settled.delete(key);
      this.ended.delete(key);
      this.noteEarlier(key);
      if (action) {
        this.noteAlike(key, action);
      }
    }
  }

  /** The actions that the step now at `path` did, or a step that it is made of. */
  doneBy(path: string): LeftAction[] {
    return this.at(this.within, path).filter(
      (action) =>
        !action.isWaiting &&
        !action.isLoose &&
        (this.isStood(action) || !this.hasEndedAround(action, path)),
    );
  }

  /** Whether `action` is on record, and no step of this run has it, be it one that failed since. */
  isFree(action: Action): boolean {
    const known = this.all.get(keyOf(action));
    return known !== undefined && !known.isWaiting && !this.isHad(known);
  }

  /** What is left at `place` or beneath it that no step of this run has claimed. */
  leftWithin(place: string): LeftAction[] {
    return this.at(this.within, place).filter(
      (action) => !action.isWaiting && !this.isClaimed(action),
    );
  }

  /** Where the call `about` to begin waited for an answer in an earlier run, if no step has come there. */
  waitingFor(about: ActionAbout): string | undefined {
    const code = this.codeOf(about.place);
    if (code === undefined) {
      return undefined;
    }
    return this.alikeAt(idsOf(about.place), about.calls).find(
      (action) => action.isWaiting && isWithin(action.place, code) && !this.isClaimed(action),
    )?.place;
  }

  /** An action on record that no step has claimed and that can be the one `about` to begin. */
  find(about: ActionAbout): FoundAction | undefined {
    const { place, calls, byOrder, name, marks = [], isOfModel } = about;
    const code = this.codeOf(place);
    if (code === undefined) {
      return undefined;
    }
    const asker = askerOf(about);
    const above = placesIn(place).filter((at) => this.started.has(at));
    const by = {
      by: place,
      movedAt: this.hasWaited(about) ? [] : above.filter((at) => this.hasOther(at)),
    };
    const canBe = (action: LeftAction): boolean =>
      !action.isWaiting &&
      isWithin(action.place, code) &&
      !this.isClaimed(action, by) &&
      !this.isAskedFor(action, about);
    const isOver = calls.some((call) =>
      this.over.has(
        keyOf({
          place,
          call,
        }),
      ),
    );
    const unknown = (action: LeftAction): boolean =>
      canBe(action) && !this.isSettled(action, isOver ? above : undefined);
    const isOther = (action: LeftAction): boolean =>
      canBe(action) &&
      !this.wanted.has(keyOf(action)) &&
      (action.name ?? name) === name &&
      !marks.some((mark) => action.beside?.includes(mark)) &&
      (RULE.holdsForFinished || !this.finished.has(keyOf(action)));
    const isInOrder = (action: LeftAction): boolean =>
      byOrder !== undefined && isWithin(byOrder, action.place);
    const all = placesIn(idsOf(place));
    const found = (
      match: FoundAction['match'],
      search: (ids: string) => LeftAction | undefined,
    ): FoundAction | undefined => {
      for (const ids of all) {
        const action = search(ids);
        if (action) {
          return {
            ...action,
            match,
            hasEnded: this.ended.has(keyOf(action)),
            isInOrder: isInOrder(action),
          };
        }
      }
      return undefined;
    };
    return (
      found('same', (ids) => {
        const actions = this.alikeAt(ids, calls).filter(canBe);
        // An answer about one of several equal calls says nothing about the others.
        const open = actions.filter((action) => !this.asked.has(keyOf(action)));
        return (
          // A model's call comes back to its question once that is answered.
          actions.find((action) => this.asked.get(keyOf(action))?.by === asker) ??
          // One whose result is known needs no question.
          open.find((action) => this.isWhole(action, isOfModel)) ??
          open[0] ??
          actions[0]
        );
      }) ??
      found('unknown', (ids) => {
        const actions = this.alikeAt(ids).filter(unknown);
        return actions.find(isInOrder) ?? actions[0];
      }) ??
      (isOfModel || isOver ? undefined : found('other', (ids) => this.otherAt(ids, isOther)))
    );
  }

  /** Whether the result of `action` is on record, and tells of nothing that a step elsewhere has. */
  private isWhole(action: LeftAction, isOfModel: boolean | undefined): boolean {
    return this.finished.has(keyOf(action)) && !this.isInParts(this.codeAt(action, isOfModel));
  }

  /** The place of the code that starts the step at `place`, if code does: what else it did is there too. */
  private codeOf(place: string): string | undefined {
    const outermost = placesIn(place).findLast((at) => this.started.has(at));
    return outermost === undefined ? undefined : (placesIn(outermost)[1] ?? '');
  }

  private alikeAt(
    ids: string,
    calls: ReadonlyArray<string> = [
      '',
    ],
  ): LeftAction[] {
    return calls.flatMap((call) => this.at(this.alike, `${ids} ${call}`));
  }

  /** Of what earlier runs did in steps with these `ids`, what no step of this one came to at all. */
  private otherAt(ids: string, canBe: (action: LeftAction) => boolean): LeftAction | undefined {
    const keys = this.earlier.get(ids);
    for (const key of keys ?? []) {
      const action = this.all.get(key);
      if (!action || this.isHad(action) || this.passed.has(key)) {
        // It is looked at again once its code starts over.
        keys?.delete(key);
        continue;
      }
      if (canBe(action)) {
        return action;
      }
    }
    return undefined;
  }

  private noteAlike(key: string, { place, call = '' }: Action): void {
    for (const ids of [
      idsOf(place),
      idsOfEarlier(place),
    ]) {
      addTo(this.alike, `${ids} ${call}`, key);
    }
  }

  private noteEarlier(key: string): void {
    const action = this.all.get(key);
    if (action?.isEarlier && action.call !== undefined && !action.isLoose && !action.isWaiting) {
      addTo(this.earlier, idsOf(action.place), key);
      addTo(this.earlier, idsOfEarlier(action.place), key);
    }
  }

  /**
   * Whether a person is asked about `action` already, for another call. That is one with other arguments,
   * or an equal one that has the question: their answer is for that one, and this is one more.
   */
  private isAskedFor(action: LeftAction, about: ActionAbout): boolean {
    const asked = this.asked.get(keyOf(action));
    if (asked === undefined || asked.by === askerOf(about)) {
      return false;
    }
    return asked.isSame || asked.call === undefined || !about.calls.includes(asked.call);
  }

  /**
   * An `action` whose call is not on record is no more to ask about: a person had the turn go past it,
   * or, for a call that is over, it is of a step in `above` with other input.
   */
  private isSettled(action: LeftAction, above: ReadonlyArray<string> | undefined): boolean {
    return this.isPassed(action) || (above !== undefined && this.isOfOtherInput(action, above));
  }

  /**
   * Whether `action`, which does not say which call it was, is part of a step that was given another
   * input than the one of its id among `above`. A call that failed at its own place is not that one.
   */
  private isOfOtherInput(action: LeftAction, above: ReadonlyArray<string>): boolean {
    const own = above.find((at) => idsOf(at) === idsOf(action.place));
    return (
      action.inputHash !== undefined &&
      own !== undefined &&
      this.started.get(own) !== action.inputHash
    );
  }

  private at(index: ReadonlyMap<string, Iterable<string>>, name: string): LeftAction[] {
    return [
      ...(index.get(name) ?? []),
    ].flatMap((key) => this.all.get(key) ?? []);
  }

  /**
   * Whether an earlier run asked at the very place of the call `about` to begin whether it may be made.
   * Its step is the one that was there, then, and so are those that it is part of. Such a question
   * about another call says the opposite, as any call does that no step came to (`hasOther`).
   */
  private hasWaited({ place, calls, asked }: ActionAbout): boolean {
    return this.at(this.within, place).some(
      ({ isWaiting, place: at, call = '' }) =>
        isWaiting && at === place && (call === asked || calls.includes(call)),
    );
  }

  /**
   * Whether a call is on record at `place` or beneath it that no step of this run came to. The step
   * there is not the one that left it, then: code starts its steps in another order.
   */
  private hasOther(place: string): boolean {
    return this.at(this.within, place).some(
      (action) =>
        action.call !== undefined && !this.isHad(action) && !this.ended.has(keyOf(action)),
    );
  }

  /** Whether a step of this run did `action`, or came to the result that it is part of. */
  private isStood(action: LeftAction, movedAt: ReadonlyArray<string> = []): boolean {
    return this.stood.has(keyOf(action)) || this.isInResult(action, movedAt);
  }

  /** Whether `action` is part of a result that a step of this run went on with. */
  private isInResult(
    action: LeftAction,
    movedAt: ReadonlyArray<string>,
    seen: ReadonlySet<string> = new Set(),
  ): boolean {
    const own = keyOf(action);
    const parts = placesIn(action.place);
    const isReplayed =
      !action.isLoose &&
      parts.some(
        (part) => this.replayed.has(part) && !movedAt.some((at) => this.isEqual(at, part)),
      );
    return (
      isReplayed ||
      parts
        .filter((part) => part !== action.place)
        .flatMap((part) => [
          ...(this.byCode.get(part) ?? []),
        ])
        .some((key) => {
          const whole = this.all.get(key);
          return (
            whole?.code !== undefined &&
            parts.includes(whole.code) &&
            !seen.has(key) &&
            (this.settled.has(key) ||
              this.isInDoubt(whole) ||
              this.isInResult(whole, movedAt, new Set(seen).add(own)))
          );
        })
    );
  }

  /** Whether that very call waits for a person to say what became of `action`: until then all of it is its own. */
  private isInDoubt(action: LeftAction): boolean {
    const key = keyOf(action);
    const asked = this.asked.get(key);
    return asked?.isSame === true && !this.claimed.has(key);
  }

  /** Whether `action` has its step, be it one that failed since. */
  private isHad(action: LeftAction): boolean {
    const key = keyOf(action);
    return this.claimed.has(key) || this.isStood(action) || this.ended.has(key);
  }

  /**
   * Whether no other step can be the one that `action` is of. What a failed step did can be what its
   * next try is to do: that makes the same call, wherever it is. If its call is not known, only a step
   * within the same one counts as that.
   *
   * The result of an equal step does not claim it for those that stand at one of `movedAt`: which of
   * the two had it is not known.
   */
  private isClaimed(action: LeftAction, { by, movedAt }: Asking = {}): boolean {
    const key = keyOf(action);
    if (this.claimed.has(key) || this.isStood(action, movedAt)) {
      return true;
    }
    const ended = this.ended.get(key);
    return (
      ended !== undefined &&
      action.call === undefined &&
      (by === undefined || !this.isTriedAgain(ended, by))
    );
  }

  /** Whether what runs at `by` is part of the step that failed at `ended`, started once more. */
  private isTriedAgain(ended: string, by: string): boolean {
    // The step can go on under a number of an earlier release, and has its own the next time.
    const input = this.started.get(ended);
    return placesIn(by).some(
      (at) =>
        at === ended ||
        (input !== undefined && this.started.get(at) === input && idsOf(at) === idsOf(ended)),
    );
  }

  /** Whether the steps at two places were given the same by the same code. */
  private isEqual(started: string, replayed: string): boolean {
    return (
      started !== replayed &&
      this.started.get(started) === this.replayed.get(replayed) &&
      idsOf(started) === idsOf(replayed) &&
      placesIn(started)[1] === placesIn(replayed)[1]
    );
  }
}

//#endregion
