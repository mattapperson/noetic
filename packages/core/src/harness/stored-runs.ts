/** What storage keeps of the harness's executions and threads: read back, cleared, and forgotten. */

import type {
  ForgetOptions,
  ForgetReport,
  ListStoredOptions,
  RecordedToolCall,
  StoredExecution,
  TrailMark,
} from '@noetic-tools/types';
import { heldCallsOf } from '../runtime/held-calls';
import { clearPendingEntries } from './deps/interpreter';
import type { StepLedgerStore } from './deps/runtime';
import { clearCheckpoint } from './deps/runtime';
import type { ForgetHost } from './forget';
import { forgetExecution, forgetThread, listStoredExecutions, listStoredThreads } from './forget';
import { keepTrailAndClear, readTrail, recordedToolCalls } from './recorded-tool-calls';
import type { StoredFlows } from './stored-flows';

//#region Types

export interface StoredRunsHost extends Omit<ForgetHost, 'harness' | 'clearCheckpoint'> {
  readonly harness: Parameters<typeof clearCheckpoint>[0] & Parameters<typeof heldCallsOf>[0];
  readonly flows: StoredFlows;
}

//#endregion

//#region Public API

export class StoredRuns {
  readonly #host: StoredRunsHost;
  readonly #forgetHost: ForgetHost;

  constructor(host: StoredRunsHost) {
    this.#host = host;
    this.#forgetHost = {
      ...host,
      clearCheckpoint: (executionId) => this.clear(executionId),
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

  /** Forget what a run recorded so it runs again from the top. Its snapshot and trail stay. */
  async restart(executionId: string): Promise<void> {
    // The snapshot stays: it holds the turn's input. What the run recorded goes.
    // What the first run did still happened: its marks go on the trail first.
    await keepTrailAndClear(this.ledger, executionId);
    await this.clearWaits(executionId);
  }

  /** Drop everything a resume of the execution would use. Its trail stays. */
  async clear(executionId: string): Promise<void> {
    await clearCheckpoint(this.#host.harness, executionId);
    await this.clearWaits(executionId);
    // The flow a turn stored is read only to resume that turn.
    await this.#host.flows.drop(executionId);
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
