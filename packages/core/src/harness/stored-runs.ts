/** What storage keeps of the harness's executions and threads: read back, cleared, and forgotten. */

import type {
  AdapterSet,
  ForgetOptions,
  ForgetReport,
  ListStoredOptions,
  RecordedToolCall,
  StoredExecution,
  SubprocessAdapter,
  TrailMark,
} from '@noetic-tools/types';
import { acpSessionsOf } from '../runtime/acp-session-store';
import { heldCallsOf } from '../runtime/held-calls';
import type { LeftAgent } from './deps/interpreter';
import { clearPendingEntries, leftAgentsOf, stopLeftAgent } from './deps/interpreter';
import type { StepLedgerStore } from './deps/runtime';
import { clearCheckpoint } from './deps/runtime';
import type { ForgetHost } from './forget';
import { forgetExecution, forgetThread, listStoredExecutions, listStoredThreads } from './forget';
import { keepTrailAndClear, readTrail, recordedToolCalls } from './recorded-tool-calls';
import type { StoredFlows } from './stored-flows';

//#region Types

export interface StoredRunsHost
  extends Omit<ForgetHost, 'harness' | 'clearCheckpoint' | 'dropExecution'> {
  readonly harness: Parameters<typeof clearCheckpoint>[0] & Parameters<typeof heldCallsOf>[0];
  readonly flows: StoredFlows;
  /** Where the agents of the harness's ACP steps run. */
  readonly subprocesses: AdapterSet<SubprocessAdapter>;
}

//#endregion

//#region Public API

export class StoredRuns {
  readonly #host: StoredRunsHost;
  readonly #forgetHost: ForgetHost;
  /** Agents being stopped, which nothing but `close()` waits for. */
  readonly #stopping = new Set<Promise<void>>();

  constructor(host: StoredRunsHost) {
    this.#host = host;
    this.#forgetHost = {
      ...host,
      clearCheckpoint: (executionId) => this.clear(executionId),
      dropExecution: (executionId, isOurs) => this.drop(executionId, isOurs),
    };
  }

  async toolCalls(executionId: string): Promise<RecordedToolCall[]> {
    const window = await this.ledger?.load(executionId);
    return window ? recordedToolCalls(window) : [];
  }

  /** The trail of each execution `ids` resolves. It is not asked without durable storage. */
  async trail(
    ids: () => Promise<ReadonlyArray<string>> | ReadonlyArray<string>,
  ): Promise<TrailMark[]> {
    const store = this.ledger;
    return store ? readTrail(store, await ids()) : [];
  }

  /**
   * Forget what a run recorded so it runs again from the top. Its snapshot and trail
   * stay. The agents it left running are stopped, as in `drop`: its steps start new ones.
   */
  async restart(executionId: string, isOurs: () => Promise<boolean>): Promise<void> {
    const agents = await this.leftAgents(executionId);
    // The snapshot stays: it holds the turn's input. What the run recorded goes.
    // What the first run did still happened: its marks go on the trail first.
    await keepTrailAndClear(this.ledger, executionId);
    await this.clearWaits(executionId);
    await this.stopAgents(agents, isOurs);
  }

  /** Drop everything a resume of the execution would use. Its trail stays. */
  async clear(executionId: string): Promise<void> {
    await clearCheckpoint(this.#host.harness, executionId);
    await this.clearWaits(executionId);
    // The flow a turn stored is read only to resume that turn.
    await this.#host.flows.drop(executionId);
  }

  /**
   * `clear`, for a turn dropped for good: the agents its steps left running are
   * stopped too, in the background. `isOurs` says, once the turn is off the record,
   * whether this harness still held the thread as it dropped it: if not, another may
   * have picked the turn up, and its agents are left alone.
   */
  async drop(executionId: string, isOurs: () => Promise<boolean>): Promise<void> {
    const agents = await this.leftAgents(executionId);
    await this.clear(executionId);
    await this.stopAgents(agents, isOurs);
  }

  /** Stop the agents of a turn that was cancelled but is still on record. */
  async stopLeftAgents(executionId: string, isOurs: () => Promise<boolean>): Promise<void> {
    await this.stopAgents(await this.leftAgents(executionId), isOurs);
  }

  /** Resolves once every agent being stopped has stopped, or was given up. */
  async agentsStopped(): Promise<void> {
    await Promise.all(this.#stopping);
  }

  forgetExecution(executionId: string, options?: ForgetOptions): Promise<ForgetReport> {
    return forgetExecution(this.#forgetHost, executionId, options);
  }

  forgetThread(threadId: string, options?: ForgetOptions): Promise<ForgetReport> {
    return forgetThread(this.#forgetHost, threadId, options);
  }

  listThreads(options?: ListStoredOptions): Promise<string[]> {
    return listStoredThreads(this.#forgetHost, options);
  }

  listExecutions(options?: ListStoredOptions): Promise<StoredExecution[]> {
    return listStoredExecutions(this.#forgetHost, options);
  }

  private get ledger(): StepLedgerStore | undefined {
    return this.#host.harness.stepLedgerStore;
  }

  private async leftAgents(executionId: string): Promise<LeftAgent[]> {
    return this.#host.storage ? leftAgentsOf(this.#host.storage, executionId) : [];
  }

  private async stopAgents(
    agents: readonly LeftAgent[],
    isOurs: () => Promise<boolean>,
  ): Promise<void> {
    const live = acpSessionsOf(this.#host.harness);
    // One this harness still holds has an owner of its own to close it.
    const left = agents.filter((agent) => !live.holds(agent));
    if (left.length === 0 || !(await isOurs().catch(() => false))) {
      return;
    }
    for (const agent of left) {
      const stopping = stopLeftAgent(this.#host.subprocesses, agent).finally(() =>
        this.#stopping.delete(stopping),
      );
      this.#stopping.add(stopping);
    }
  }

  private async clearWaits(executionId: string): Promise<void> {
    // Calls the execution held for a person have nobody left to answer to.
    await heldCallsOf(this.#host.harness).clear(executionId);
    // Nor is anything left to pick up what its steps were waiting on.
    if (this.#host.storage) {
      await clearPendingEntries(this.#host.storage, executionId);
    }
  }
}

//#endregion
