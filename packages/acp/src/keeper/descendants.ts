/**
 * A keeper has one chance to see children that left the agent's process group:
 * before stopping their parent. Never signal a target from a saved PID.
 */

import type { ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { killWindowsTree, stopProcessTree } from '../stdio-process';
import type { KeeperProcs, ProcessIdentity } from './protocol';

//#region Types

export interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  started: string;
}

export interface ProcessSnapshot {
  rows: Map<number, ProcessRow>;
  /** PID of the spawned lister process itself, so an exited agent's reused PID is not misread. */
  listerPid?: number;
}

export type ProcessLister = (timeoutMs: number) => Promise<ProcessSnapshot>;

export interface ListProcessesOptions {
  lister?: ProcessLister;
  attempts?: number;
  timeoutMs?: number;
  retryBaseMs?: number;
  deadline?: number;
}

export interface StopEvidence {
  keeper: ProcessIdentity;
  group: number | null;
  agentStarted: string | null;
  processes: ProcessIdentity[];
}

export interface StopAgentTreeResult {
  confirmed: boolean;
  evidence?: StopEvidence;
}

export interface StopAgentTreeOptions extends ListProcessesOptions {
  graceMs?: number;
  remainingWaitMs?: number;
  budgetMs?: number;
  stopTree?: (
    agent: ChildProcess,
    opts?: {
      graceMs?: number;
    },
  ) => Promise<void>;
}

//#endregion

//#region Constants

const windows = process.platform === 'win32';

/** Per-attempt timeout for process enumeration. */
export const LIST_TIMEOUT_MS = windows ? 5_000 : 2_500;
/** Maximum process enumeration attempts per check. */
export const LIST_ATTEMPTS = 3;
/** Linear retry backoff base between failed enumeration attempts. */
const LIST_RETRY_BASE_MS = 150;
/** Budget cap for one multi-attempt enumeration call inside shutdown. */
const LIST_BUDGET_MS = windows ? 10_000 : 5_500;
/** How long to wait for surviving descendants after escalation. */
export const REMAINING_WAIT_MS = 1_500;
/** Total bounded budget for stopping and confirming an agent tree. */
export const STOP_TREE_BUDGET_MS = windows ? 20_000 : 11_000;

//#endregion

//#region Helpers

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function signalProcess(pid: number, sig: NodeJS.Signals | 0): 'sent' | 'gone' | 'eperm' {
  try {
    process.kill(pid, sig);
    return 'sent';
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ESRCH') {
      return 'gone';
    }
    if (code === 'EPERM') {
      return 'eperm';
    }
    throw error;
  }
}

function pidMayBeAlive(pid: number): boolean {
  return signalProcess(pid, 0) !== 'gone';
}

function terminateOutsideGroup(known: ProcessRow[], pid: number): void {
  for (const child of known) {
    if (!windows && child.group !== pid) {
      signalProcess(child.pid, 'SIGTERM');
    }
  }
}

//#endregion

//#region Process Enumeration

/** Parse `ps` / PowerShell process rows into a map keyed by PID. */
export function parseProcessRows(text: string): Map<number, ProcessRow> {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error('Empty process list while stopping the agent.');
  }
  const rows = new Map<number, ProcessRow>();
  for (const line of trimmed.split(/\r?\n/)) {
    const parts = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!parts) {
      throw new Error('Incomplete process list while stopping the agent.');
    }
    const pid = Number(parts[1]);
    rows.set(pid, {
      pid,
      parent: Number(parts[2]),
      group: Number(parts[3]),
      started: parts[4].trim(),
    });
  }
  if (!rows.has(process.pid)) {
    throw new Error('The process list does not include the current process.');
  }
  return rows;
}

function defaultProcessLister(timeoutMs: number): Promise<ProcessSnapshot> {
  const command = windows
    ? join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : '/bin/ps';
  const args = windows
    ? [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter 'ProcessId > 0' | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} 0 {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
      ]
    : [
        '-axo',
        'pid=,ppid=,pgid=,lstart=',
      ];
  const env = windows
    ? process.env
    : {
        ...process.env,
        LC_ALL: 'C',
        TZ: 'UTC',
      };
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve({
            rows: parseProcessRows(stdout),
            listerPid: child.pid,
          });
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/**
 * List running processes asynchronously with bounded retries so transient load
 * spikes never drop confirmation or block the keeper's event loop.
 */
export async function listProcesses(opts: ListProcessesOptions = {}): Promise<ProcessSnapshot> {
  const lister = opts.lister ?? defaultProcessLister;
  const attempts = Math.max(1, opts.attempts ?? LIST_ATTEMPTS);
  const timeoutMs = opts.timeoutMs ?? LIST_TIMEOUT_MS;
  const retryBaseMs = opts.retryBaseMs ?? LIST_RETRY_BASE_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const remaining = opts.deadline !== undefined ? opts.deadline - Date.now() : timeoutMs;
    if (opts.deadline !== undefined && remaining <= 0) {
      break;
    }
    const perAttempt = opts.deadline !== undefined ? Math.min(timeoutMs, remaining) : timeoutMs;
    try {
      return await lister(perAttempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) {
        break;
      }
      const backoff = retryBaseMs * attempt;
      if (opts.deadline !== undefined && Date.now() + backoff >= opts.deadline) {
        break;
      }
      await wait(backoff);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to list running processes.');
}

//#endregion

//#region Verification Helpers

export function descendants(params: {
  root: number;
  rows: Map<number, ProcessRow>;
  launched: number;
  isWindows?: boolean;
}): ProcessRow[] {
  const { root, rows, launched, isWindows = windows } = params;
  const known = new Set([
    root,
  ]);
  const children: ProcessRow[] = [];
  for (const parent of known) {
    for (const row of rows.values()) {
      if (row.pid > 1 && !known.has(row.pid) && (row.parent === parent || row.group === root)) {
        // Windows keeps the original parent ID even after the parent exits.
        // A process older than this occupant of that ID belongs to another tree.
        const owner = rows.get(parent);
        if (isWindows && Number(row.started) < Number(owner?.started ?? launched)) {
          continue;
        }
        known.add(row.pid);
        children.push(row);
      }
    }
  }
  return children;
}

/**
 * Whether a POSIX process group is proven empty from a process table snapshot.
 * If another process has already reused the leader's PID with a different start
 * time, POSIX guarantees the old process group was already empty before reuse.
 */
export function isPosixGroupGone(
  rows: Map<number, ProcessRow>,
  group: number,
  agentStarted: string | null,
): boolean {
  const leader = rows.get(group);
  const groupReused =
    leader !== undefined && (agentStarted === null || leader.started !== agentStarted);
  if (groupReused) {
    return true;
  }
  for (const row of rows.values()) {
    if (row.group === group) {
      return false;
    }
  }
  return true;
}

/**
 * Pure read-only verification that the keeper, the agent, every recorded
 * descendant, and (on POSIX) the agent's process group are all gone.
 * Never signals any PID.
 */
export function allProcessesGone(evidence: KeeperProcs, rows: Map<number, ProcessRow>): boolean {
  if (rows.get(evidence.keeper.pid)?.started === evidence.keeper.started) {
    return false;
  }
  for (const proc of evidence.processes) {
    if (rows.get(proc.pid)?.started === proc.started) {
      return false;
    }
  }
  if (evidence.platform === 'posix' && evidence.group !== null) {
    return isPosixGroupGone(rows, evidence.group, evidence.agentStarted);
  }
  return true;
}

//#endregion

//#region Shutdown

/** Escalate only for descendants still present after group shutdown. */
async function stopRemaining(
  known: ProcessRow[],
  opts: {
    listOpts: ListProcessesOptions;
    remainingWaitMs: number;
    deadline: number;
  },
): Promise<boolean> {
  if (known.length === 0) {
    return true;
  }
  let remaining: Map<number, ProcessRow>;
  try {
    ({ rows: remaining } = await listProcesses({
      ...opts.listOpts,
      deadline: Math.min(opts.deadline, Date.now() + LIST_BUDGET_MS),
    }));
  } catch {
    return false;
  }
  const survivors: ProcessRow[] = [];
  for (const child of [
    ...known,
  ].reverse()) {
    if (remaining.get(child.pid)?.started !== child.started) {
      continue;
    }
    survivors.push(child);
    if (windows) {
      try {
        await killWindowsTree(child.pid);
      } catch {
        // Confirm liveness below.
      }
    } else {
      signalProcess(child.pid, 'SIGKILL');
    }
  }
  if (survivors.length === 0) {
    return true;
  }
  const until = Math.min(opts.deadline, Date.now() + opts.remainingWaitMs);
  while (survivors.some((child) => pidMayBeAlive(child.pid))) {
    if (Date.now() >= until) {
      if (opts.deadline - Date.now() < 500) {
        return false;
      }
      // Recheck identities once in case a survivor's PID was reused or returned EPERM.
      try {
        const after = (
          await listProcesses({
            ...opts.listOpts,
            attempts: 1,
            deadline: opts.deadline,
          })
        ).rows;
        return survivors.every((child) => after.get(child.pid)?.started !== child.started);
      } catch {
        return false;
      }
    }
    await wait(20);
  }
  return true;
}

interface DiscoveryOutcome {
  abort?: boolean;
  known?: ProcessRow[];
  evidence?: StopEvidence;
  agentStarted: string | null;
  skipGroupSignal: boolean;
}

function buildStopEvidence(params: {
  keeperRow: ProcessRow;
  agentRow: ProcessRow | undefined;
  known: ProcessRow[];
  pid: number;
}): StopEvidence {
  const { keeperRow, agentRow, known, pid } = params;
  const recorded: ProcessIdentity[] = [];
  if (agentRow) {
    recorded.push({
      pid: agentRow.pid,
      started: agentRow.started,
    });
  }
  for (const child of known) {
    recorded.push({
      pid: child.pid,
      started: child.started,
    });
  }
  return {
    keeper: {
      pid: keeperRow.pid,
      started: keeperRow.started,
    },
    group: windows ? null : pid,
    agentStarted: agentRow?.started ?? null,
    processes: recorded,
  };
}

async function discoverTree(params: {
  pid: number;
  launched: number;
  exitedBeforeList: boolean;
  listOpts: ListProcessesOptions;
  deadline: number;
}): Promise<DiscoveryOutcome> {
  const { pid, launched, exitedBeforeList, listOpts, deadline } = params;
  let snapshot: ProcessSnapshot;
  try {
    snapshot = await listProcesses({
      ...listOpts,
      deadline: Math.min(deadline, Date.now() + LIST_BUDGET_MS),
    });
  } catch {
    return {
      agentStarted: null,
      skipGroupSignal: false,
    };
  }
  const leader = snapshot.rows.get(pid);
  let agentRow: ProcessRow | undefined;
  let skipGroupSignal = false;
  if (leader) {
    if (snapshot.listerPid !== undefined && leader.pid === snapshot.listerPid) {
      // Our own lister process reused the already-reaped agent's PID.
      skipGroupSignal = true;
    } else if (exitedBeforeList || leader.parent !== process.pid) {
      // Another process reused the agent's PID or parent mismatch; never signal `-pid`.
      return {
        abort: true,
        agentStarted: null,
        skipGroupSignal: true,
      };
    } else {
      agentRow = leader;
    }
  }
  const known = skipGroupSignal
    ? []
    : descendants({
        root: pid,
        rows: snapshot.rows,
        launched,
      });
  const keeperRow = snapshot.rows.get(process.pid);
  const evidence = keeperRow
    ? buildStopEvidence({
        keeperRow,
        agentRow,
        known,
        pid,
      })
    : undefined;
  terminateOutsideGroup(known, pid);
  return {
    known,
    evidence,
    agentStarted: agentRow?.started ?? null,
    skipGroupSignal,
  };
}

async function verifyGroupGone(params: {
  pid: number;
  agentStarted: string | null;
  listOpts: ListProcessesOptions;
  deadline: number;
}): Promise<boolean> {
  const { pid, agentStarted, listOpts, deadline } = params;
  if (!pidMayBeAlive(-pid)) {
    return true;
  }
  // Group still answers to kill(-pid, 0) (or EPERM): verify with a snapshot in
  // case the PID/PGID was recycled or an exiting zombie returned EPERM.
  if (deadline - Date.now() < 500) {
    return false;
  }
  try {
    const after = (
      await listProcesses({
        ...listOpts,
        attempts: 1,
        deadline,
      })
    ).rows;
    return isPosixGroupGone(after, pid, agentStarted);
  } catch {
    return false;
  }
}

/**
 * Stop the agent even when enumeration fails, but never attest to an unverified
 * shutdown. When initial enumeration succeeds, returns `evidence` so a host can
 * later confirm that all recorded processes have exited.
 */
export async function stopAgentTree(
  agent: ChildProcess,
  launched: number,
  opts: StopAgentTreeOptions = {},
): Promise<StopAgentTreeResult> {
  const pid = agent.pid;
  if (!pid) {
    return {
      confirmed: false,
    };
  }
  const deadline = opts.deadline ?? Date.now() + (opts.budgetMs ?? STOP_TREE_BUDGET_MS);
  const listOpts: ListProcessesOptions = {
    lister: opts.lister,
    attempts: opts.attempts,
    timeoutMs: opts.timeoutMs,
    retryBaseMs: opts.retryBaseMs,
  };
  const stopTree = opts.stopTree ?? stopProcessTree;
  const remainingWaitMs = opts.remainingWaitMs ?? REMAINING_WAIT_MS;
  const exited = (): boolean => agent.exitCode !== null || agent.signalCode !== null;

  const discovered = await discoverTree({
    pid,
    launched,
    exitedBeforeList: exited(),
    listOpts,
    deadline,
  });
  if (discovered.abort) {
    return {
      confirmed: false,
    };
  }
  const { known, evidence, agentStarted, skipGroupSignal } = discovered;

  // A POSIX group can outlive its leader. On Windows never pass a dead
  // leader's PID to taskkill: use the surviving children below.
  if (!skipGroupSignal && (!windows || !exited())) {
    try {
      await stopTree(
        agent,
        opts.graceMs !== undefined
          ? {
              graceMs: opts.graceMs,
            }
          : undefined,
      );
    } catch {
      return {
        confirmed: false,
        evidence,
      };
    }
  }
  if (!known) {
    return {
      confirmed: false,
      evidence,
    };
  }
  const remainingOk = await stopRemaining(known, {
    listOpts,
    remainingWaitMs,
    deadline,
  });
  if (!remainingOk || !exited()) {
    return {
      confirmed: false,
      evidence,
    };
  }
  if (windows || skipGroupSignal) {
    return {
      confirmed: true,
      evidence,
    };
  }
  return {
    confirmed: await verifyGroupGone({
      pid,
      agentStarted,
      listOpts,
      deadline,
    }),
    evidence,
  };
}

//#endregion
