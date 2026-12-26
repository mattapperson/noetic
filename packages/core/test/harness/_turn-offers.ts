/**
 * Whose tools a turn may offer the model (spec 23 § Which options a turn runs with), worked
 * out from what the hosts of `_two-hosts.ts` were sent and wrote.
 *
 * Each message, decision and host brings one tool, named after it, or none.
 */

//#region Types

/** A tool, or undefined for none. */
type Offer = string | undefined;

interface Turn {
  readonly executionId: string;
  readonly messageIds: ReadonlyArray<string>;
  readonly startedBy?: string;
  readonly parked?: unknown;
  readonly stuck?: unknown;
  readonly stopped?: unknown;
  readonly answerReady?: true;
  readonly restart?: true;
  readonly decided?: ReadonlyArray<{
    readonly of: string;
  }>;
}

interface StoredThread {
  /** The lease that the last write of a run was made under. */
  readonly term?: number;
  readonly turn?: Turn;
  readonly steers: ReadonlyArray<{
    readonly id: string;
  }>;
}

export interface Decision {
  readonly host: string;
  /** The execution it was about. */
  readonly about: string;
  /** What it decided: held calls, paths, changes to the graph, or `SETTLED`. */
  readonly keys: ReadonlyArray<string>;
  readonly tool: Offer;
  /** Its options drop kept steers. */
  readonly drops: boolean;
}

/** A decision, and when it was sent. */
interface SentDecision extends Decision {
  readonly at: number;
  /** The harness rejected it. It can have taken the first of what the message decided. */
  isRefused?: true;
  /** Its host looked it up, and found it stored: the harness has its options by then. */
  foundAt?: number;
}

/** The key of a decision that settles a stuck turn. */
export const SETTLED = 'settled';

/** A decision about a turn that `host` stored. */
interface Landing {
  readonly host: string;
  readonly about: string;
  readonly key: string;
  /** What the turn's record calls it. */
  readonly name: string;
  readonly at: number;
  /** Another one about the same path took its place before any run heard of it. */
  isReplaced?: true;
  /**
   * The turn's record has it too, which its host writes just after what it decided. A run that
   * begins in between can die without having heard of it.
   */
  isOnRecord?: true;
  /** A run began with it on record. */
  isBegun?: true;
}

interface Wake {
  readonly offer: Offer;
  /** The harness has queued the turn, or left it alone. */
  isTaken?: boolean;
}

/** A turn that a host began or took up under one lease. */
interface Opening {
  readonly term: number;
  readonly executionId: string;
  /** What it may offer. One of them, once the model was asked. */
  offers: ReadonlySet<Offer>;
  /** Those of them that no decision brought: what the turn goes on with after it. */
  own: ReadonlySet<Offer>;
  /** The turn came to rest. It can be taken up again under the same lease. */
  isOver?: boolean;
}

export interface OfferSource {
  /** What the host's `turnOptions` brings, if it has one. */
  readonly ofHost: Offer;
  ofMessage(id: string): Offer;
  wasSent(host: string, id: string): boolean;
  /** Whether no run has heard of the decision, as storage says. */
  isUnheard(executionId: string, key: string): boolean;
}

//#endregion

//#region Helpers

export function starterOf(turn: Pick<Turn, 'messageIds' | 'startedBy'>): string {
  return turn.startedBy ?? turn.messageIds[0] ?? '';
}

function isAtRest({ parked, stuck, answerReady }: Turn): boolean {
  return parked !== undefined || stuck !== undefined || answerReady === true;
}

/**
 * A decision was put on the record of a turn that another host may be running. To accept one is
 * not to run the turn (spec 23: "A run takes a decision up when it begins with it, or hears it").
 */
export function onlyDecides(before: Turn | undefined, after: Turn | undefined): boolean {
  const added = (after?.decided?.length ?? 0) - (before?.decided?.length ?? 0);
  const rest = (turn: Turn | undefined): string =>
    JSON.stringify({
      ...turn,
      decided: undefined,
    });
  return added > 0 && rest(before) === rest(after);
}

/** Whether `turn` is `prior` resumed. It can be under a new execution, when its checkpoint was not written. */
function goesOn(prior: Turn, turn: Turn): boolean {
  return (
    prior.executionId === turn.executionId || prior.messageIds.join() === turn.messageIds.join()
  );
}

//#endregion

//#region Public API

export class TurnOffers {
  private readonly decisions: SentDecision[] = [];
  private readonly landings: Landing[] = [];
  /** What each host was told to wake a turn with, until it opens one after that. */
  private readonly wakes = new Map<string, Wake[]>();
  private readonly openings = new Map<string, Opening>();
  /** The last lease each host took. */
  private readonly leases = new Map<
    string,
    {
      readonly term: number;
      readonly at: number;
    }
  >();
  /** Each turn as it was last on record. */
  private readonly turns = new Map<string, Turn>();
  private time = 0;

  constructor(private readonly source: OfferSource) {}

  /** Resolves what to call when the harness rejects it. */
  decide(decision: Decision): () => void {
    this.time += 1;
    const sent: SentDecision = {
      ...decision,
      at: this.time,
    };
    this.decisions.push(sent);
    return () => {
      sent.isRefused = true;
      // Of a message with more than one it can have taken the first.
      if (decision.keys.length <= 1) {
        this.decisions.splice(this.decisions.indexOf(sent), 1);
      }
    };
  }

  /** `host` is told to wake the turn, with options that bring `offer`. */
  wake(host: string, wake: Wake): void {
    this.wakes.set(host, [
      ...(this.wakes.get(host) ?? []),
      wake,
    ]);
  }

  /** `host` stored a decision. */
  land(host: string, about: string, key: string, name: string): void {
    // One that comes as the turn is to run from the top is given up with those before it.
    if (this.turns.get(about)?.restart) {
      return;
    }
    for (const landing of this.landings) {
      if (landing.about === about && landing.key === key) {
        landing.isReplaced = true;
      }
    }
    this.time += 1;
    this.landings.push({
      host,
      about,
      key,
      name,
      at: this.time,
    });
  }

  /** `host` looked up a decision that it was sent, and found it stored as `name`. */
  find(host: string, about: string, name: string): void {
    const landing = this.landings.find((each) => each.about === about && each.name === name);
    const again = landing && this.about(host, landing).find(({ foundAt }) => foundAt === undefined);
    if (again) {
      this.time += 1;
      again.foundAt = this.time;
    }
  }

  observeLease(holder: string, term: number): void {
    if (this.leases.get(holder)?.term !== term) {
      this.time += 1;
      this.leases.set(holder, {
        term,
        at: this.time,
      });
    }
  }

  /** `host` wrote the record. */
  observeRecord(host: string, before: StoredThread | undefined, after: StoredThread): void {
    const { turn } = after;
    const prior = before?.turn;
    this.forgetEnded(prior, turn);
    if (!turn) {
      return;
    }
    this.turns.set(turn.executionId, turn);
    if (before?.turn?.stuck && !turn.stuck && turn.answerReady) {
      this.settle(host, turn);
    }
    if (turn.parked !== undefined || turn.stuck !== undefined || turn.stopped !== undefined) {
      this.rest(turn.executionId);
    }
    const lease = this.leases.get(host);
    if (
      !lease ||
      // "The turn's own writes ... carry the lease's term" (spec 23). One that keeps a message or a
      // decision has the term that was there: the host can still be opening the turn.
      after.term !== lease.term ||
      this.isStillOpen(host, turn) ||
      isAtRest(turn)
    ) {
      this.markLandings(turn, (landing) => {
        landing.isOnRecord ||= turn.decided?.some(({ of }) => of === landing.name) || undefined;
      });
      return;
    }
    this.openings.set(host, {
      term: lease.term,
      executionId: turn.executionId,
      ...(prior && goesOn(prior, turn)
        ? this.offersOnResume(host, prior, lease.at)
        : this.offersOnStart(host, before, turn)),
    });
    this.markLandings(turn, (landing) => {
      landing.isBegun ||= landing.isOnRecord;
    });
  }

  /** "A `restart` gives up every decision before it, and so does the end of the turn" (spec 23). */
  private forgetEnded(prior: Turn | undefined, turn: Turn | undefined): void {
    if (prior && !(turn && goesOn(prior, turn))) {
      this.forget(({ about }) => about === prior.executionId);
    }
  }

  /** `host` settled the turn, which was stuck. */
  private settle(host: string, { executionId, restart }: Turn): void {
    if (restart) {
      this.forget(({ about }) => about === executionId);
    }
    this.time += 1;
    this.landings.push({
      host,
      about: executionId,
      key: SETTLED,
      name: SETTLED,
      at: this.time,
      isOnRecord: true,
    });
  }

  private markLandings({ executionId }: Turn, mark: (landing: Landing) => void): void {
    for (const landing of this.landings) {
      if (landing.about === executionId) {
        mark(landing);
      }
    }
  }

  /** Whether `host` runs the turn since an earlier write. One that comes to rest is over. */
  private isStillOpen(host: string, turn: Turn): boolean {
    const opening = this.openings.get(host);
    if (opening?.executionId !== turn.executionId || opening.term !== this.leases.get(host)?.term) {
      return false;
    }
    opening.isOver ||= turn.parked !== undefined || turn.stuck !== undefined;
    return !opening.isOver;
  }

  /** The model was asked by `host` in the turn, and offered `offer`. Resolves what was wrong. */
  check(host: string, executionId: string, offer: Offer): string | undefined {
    const opening = this.openings.get(host);
    if (opening?.executionId !== executionId || opening.term !== this.leases.get(host)?.term) {
      return 'asked the model in a run that was not seen to begin';
    }
    if (!opening.offers.has(offer)) {
      const allowed = [
        ...opening.offers,
      ].map((each) => each ?? 'none');
      return `was offered ${offer ?? 'no tool of its own'}, not ${allowed.join(' or ')}`;
    }
    opening.offers = new Set([
      offer,
    ]);
    if (opening.own.has(offer)) {
      opening.own = opening.offers;
    }
    return undefined;
  }

  private offersOnStart(
    host: string,
    before: StoredThread | undefined,
    turn: Turn,
  ): Pick<Opening, 'offers' | 'own'> {
    const starter = starterOf(turn);
    const wasKept = before?.steers.some(({ id }) => id === starter) === true;
    const offers = new Set<Offer>();
    if (!wasKept || this.source.wasSent(host, starter)) {
      offers.add(this.source.ofMessage(starter));
    }
    if (wasKept) {
      // Storage keeps no tools.
      offers.add(undefined);
    }
    return {
      offers,
      own: offers,
    };
  }

  /** The decisions of `host` that a landing is of. */
  private about(host: string, { about, key }: Landing): SentDecision[] {
    return this.decisions.filter(
      (decision) =>
        decision.host === host && decision.about === about && decision.keys.includes(key),
    );
  }

  /**
   * Whether `host` is sure to have had the decision before `leasedAt`, and each time with a tool.
   * Sent again to another host it counts there as well (spec 23: "Sent again before that, it does
   * count, for the harness it was sent to"), once that one has it: "a turn that is opening counts
   * as going on from the moment its options are chosen", and one that is still on its way then
   * comes too late. So it is sure only when this host had found it stored by then. That is after
   * what another host stored: a call that is held again after a `restart` has the same id, and the
   * restart "gives up every decision before it". One that was refused is none.
   */
  private alwaysBringsTool(host: string, landing: Landing, leasedAt: number): boolean {
    const from = this.about(host, landing);
    const isSure = from.some(
      ({ foundAt = leasedAt, isRefused }) =>
        !isRefused && (landing.host === host || (foundAt > landing.at && foundAt < leasedAt)),
    );
    return isSure && from.every(({ tool, at }) => tool !== undefined && at < leasedAt);
  }

  /** Whether a decision that `host` was sent lets it drop kept steers as it begins the turn. */
  mayDrop(host: string, executionId: string): boolean {
    return this.landings.some(
      (landing) =>
        landing.about === executionId &&
        !landing.isBegun &&
        this.about(host, landing).some(({ drops }) => drops),
    );
  }

  /**
   * The tools of the decisions that `host` was sent and that still count: one of those when one
   * landed before it had the lease. Else also those that the turn has without them.
   */
  private offersOnResume(
    host: string,
    turn: Turn,
    leasedAt: number,
  ): Pick<Opening, 'offers' | 'own'> {
    const { executionId } = turn;
    const landings = this.landings.filter(({ about }) => about === executionId);
    const decided = new Set(
      landings.flatMap((landing) => this.about(host, landing)).map(({ tool }) => tool),
    );
    decided.delete(undefined);
    const mustHaveOne = landings.some(
      (landing) =>
        landing.at < leasedAt &&
        !landing.isReplaced &&
        this.alwaysBringsTool(host, landing, leasedAt),
    );
    const woken = this.wakes.get(host) ?? [];
    this.wakes.set(
      host,
      woken.filter(({ isTaken }) => !isTaken),
    );
    const last = this.openings.get(host);
    const starter = starterOf(turn);
    const own = new Set([
      ...woken.map(({ offer }) => offer),
      this.source.ofHost,
      ...(last?.executionId === executionId ? last.own : []),
      ...(this.source.wasSent(host, starter)
        ? [
            this.source.ofMessage(starter),
          ]
        : []),
    ]);
    return {
      offers: mustHaveOne
        ? decided
        : new Set([
            ...decided,
            ...own,
          ]),
      own,
    };
  }

  /**
   * The script left the turn stuck, as a host that cannot go on with it does. That is a rest
   * (spec 23: "when it ends, parks, fails or gets stuck").
   */
  stick(turn: Turn): void {
    this.turns.set(turn.executionId, turn);
    this.rest(turn.executionId);
  }

  /**
   * The turn came to rest by itself. What storage says that a run took up no longer counts (spec
   * 23: a name leaves then "unless storage says that no run has taken it up").
   */
  private rest(executionId: string): void {
    this.forget(({ about, key }) => about === executionId && !this.source.isUnheard(about, key));
  }

  private forget(isOver: (landing: Landing) => boolean): void {
    for (const landing of this.landings.filter(isOver)) {
      this.landings.splice(this.landings.indexOf(landing), 1);
    }
  }
}

//#endregion
