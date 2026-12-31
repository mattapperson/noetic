/**
 * A keeper has one chance to see children that left the agent's process group:
 * before stopping their parent. Never signal a target from a saved PID.
 */

import type { ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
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

export type ProcessLister = (timeoutMs: number) => Promise<Map<number, ProcessRow>>;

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

//#endregion

//#region Constants

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';

/** Per-attempt timeout for process enumeration. */
const LIST_TIMEOUT_MS = windows ? 5_000 : 2_500;
/** Maximum process enumeration attempts when failures are quick. */
const LIST_ATTEMPTS = 3;
/** Only retry failures that return faster than this threshold. */
const QUICK_FAILURE_MS = 1_000;
/** Delay between retries of quick enumeration failures. */
const LIST_RETRY_DELAY_MS = 100;
/** How long to wait for surviving descendants after escalation. */
const REMAINING_WAIT_MS = 1_500;
/** Overall keeper shutdown budget. */
const STOP_TREE_BUDGET_MS = windows ? 15_000 : 8_000;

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

function bootPrefixOf(started: string): string | undefined {
  if (!started.startsWith('boot:')) {
    return undefined;
  }
  const sep = started.lastIndexOf(':');
  return sep > 5 ? started.slice(0, sep + 1) : undefined;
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

/**
 * Parse a Linux `/proc/<pid>/stat` line using the kernel boot ID and monotonic
 * start ticks (field 22) so process identities do not depend on the wall clock.
 */
export function parseLinuxProcStat(stat: string, bootId: string): ProcessRow | undefined {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open <= 0 || close <= open) {
    return undefined;
  }
  const pid = Number(stat.slice(0, open).trim());
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // After `(comm)`, fields[0] is state (field 3), [1] is ppid (4), [2] is pgrp (5), [19] is starttime (22).
  if (fields.length <= 19) {
    return undefined;
  }
  const parent = Number(fields[1]);
  const group = Number(fields[2]);
  const startTicks = fields[19];
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parent) || !Number.isInteger(group)) {
    return undefined;
  }
  if (!/^\d+$/.test(startTicks)) {
    return undefined;
  }
  return {
    pid,
    parent,
    group,
    started: `boot:${bootId}:${startTicks}`,
  };
}

async function listLinuxProcesses(): Promise<Map<number, ProcessRow>> {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  if (bootId.length === 0) {
    throw new Error('Empty Linux boot_id while listing processes.');
  }
  const entries = await readdir('/proc');
  const rows = new Map<number, ProcessRow>();
  await Promise.all(
    entries
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        try {
          const stat = await readFile(`/proc/${name}/stat`, 'utf8');
          const row = parseLinuxProcStat(stat, bootId);
          if (row) {
            rows.set(row.pid, row);
          }
        } catch {
          // Process exited or is hidden by hidepid between readdir and readFile.
        }
      }),
  );
  if (!rows.has(process.pid)) {
    throw new Error('The process list does not include the current process.');
  }
  return rows;
}

function defaultProcessLister(timeoutMs: number): Promise<Map<number, ProcessRow>> {
  if (linux) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out listing /proc.')), timeoutMs);
      listLinuxProcesses().then(
        (rows) => {
          clearTimeout(timer);
          resolve(rows);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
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
    execFile(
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
          resolve(parseProcessRows(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/**
 * List running processes asynchronously, retrying only quick failures so slow
 * listings stay within the client's stop deadline without blocking the keeper.
 */
export async function listProcesses(
  opts: { lister?: ProcessLister; deadline?: number } = {},
): Promise<Map<number, ProcessRow>> {
  const lister = opts.lister ?? defaultProcessLister;
  let lastError: unknown;
  for (let attempt = 1; attempt <= LIST_ATTEMPTS; attempt += 1) {
    const remaining = opts.deadline !== undefined ? opts.deadline - Date.now() : LIST_TIMEOUT_MS;
    if (opts.deadline !== undefined && remaining <= 0) {
      break;
    }
    const started = Date.now();
    try {
      return await lister(Math.min(LIST_TIMEOUT_MS, remaining));
    } catch (error) {
      lastError = error;
      if (attempt === LIST_ATTEMPTS || Date.now() - started >= QUICK_FAILURE_MS) {
        break;
      }
      if (opts.deadline !== undefined && Date.now() + LIST_RETRY_DELAY_MS >= opts.deadline) {
        break;
      }
      await wait(LIST_RETRY_DELAY_MS);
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
  const evidenceBoot = bootPrefixOf(evidence.keeper.started);
  const currentRow = rows.get(process.pid);
  const currentBoot = currentRow ? bootPrefixOf(currentRow.started) : undefined;
  if (evidenceBoot && currentBoot && evidenceBoot !== currentBoot) {
    return true;
  }
  if (rows.get(evidence.keeper.pid)?.started === evidence.keeper.started) {
    return false;
  }
  for (const proc of evidence.processes) {
    if (rows.get(proc.pid)?.started === proc.started) {
      return false;
    }
  }
  if (evidence.group !== null) {
    return isPosixGroupGone(rows, evidence.group, evidence.agentStarted);
  }
  return true;
}

//#endregion

//#region Launch & Shutdown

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

/** Capture keeper + agent identity right after launch for crash/SIGKILL recovery. */
export async function captureLaunchEvidence(
  agent: ChildProcess,
  lister?: ProcessLister,
): Promise<StopEvidence | undefined> {
  const pid = agent.pid;
  if (!pid || agent.exitCode !== null || agent.signalCode !== null) {
    return undefined;
  }
  const rows = await listProcesses({
    lister,
  });
  const keeperRow = rows.get(process.pid);
  const agentRow = rows.get(pid);
  if (!keeperRow || !agentRow || agentRow.parent !== process.pid) {
    return undefined;
  }
  return buildStopEvidence({
    keeperRow,
    agentRow,
    known: [],
    pid,
  });
}

/** Escalate only for descendants still present after group shutdown. */
async function stopRemaining(
  known: ProcessRow[],
  deadline: number,
  lister?: ProcessLister,
): Promise<boolean> {
  const candidates = known.filter((child) => pidMayBeAlive(child.pid));
  if (candidates.length === 0) {
    return true;
  }
  let remaining: Map<number, ProcessRow>;
  try {
    remaining = await listProcesses({
      lister,
      deadline,
    });
  } catch {
    return false;
  }
  const survivors: ProcessRow[] = [];
  for (const child of [
    ...candidates,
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
  const until = Math.min(deadline, Date.now() + REMAINING_WAIT_MS);
  while (survivors.some((child) => pidMayBeAlive(child.pid))) {
    if (Date.now() >= until) {
      if (deadline - Date.now() < 500) {
        return false;
      }
      // Recheck identities once in case a survivor's PID was reused or returned EPERM.
      try {
        const after = await listProcesses({
          lister,
          deadline,
        });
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
}

async function discoverTree(params: {
  pid: number;
  launched: number;
  exitedBeforeList: boolean;
  deadline: number;
  lister?: ProcessLister;
}): Promise<DiscoveryOutcome> {
  const { pid, launched, exitedBeforeList, deadline, lister } = params;
  let rows: Map<number, ProcessRow>;
  try {
    rows = await listProcesses({
      lister,
      deadline,
    });
  } catch {
    return {
      agentStarted: null,
    };
  }
  const leader = rows.get(pid);
  if (leader && (exitedBeforeList || leader.parent !== process.pid)) {
    return {
      abort: true,
      agentStarted: null,
    };
  }
  const known = descendants({
    root: pid,
    rows,
    launched,
  });
  const keeperRow = rows.get(process.pid);
  const evidence = keeperRow
    ? buildStopEvidence({
        keeperRow,
        agentRow: leader,
        known,
        pid,
      })
    : undefined;
  terminateOutsideGroup(known, pid);
  return {
    known,
    evidence,
    agentStarted: leader?.started ?? null,
  };
}

async function verifyGroupGone(params: {
  pid: number;
  agentStarted: string | null;
  deadline: number;
  lister?: ProcessLister;
}): Promise<boolean> {
  const { pid, agentStarted, deadline, lister } = params;
  if (!pidMayBeAlive(-pid)) {
    return true;
  }
  if (deadline - Date.now() < 500) {
    return false;
  }
  try {
    const after = await listProcesses({
      lister,
      deadline,
    });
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
  lister?: ProcessLister,
): Promise<StopAgentTreeResult> {
  const pid = agent.pid;
  if (!pid) {
    return {
      confirmed: false,
    };
  }
  const deadline = Date.now() + STOP_TREE_BUDGET_MS;
  const exited = (): boolean => agent.exitCode !== null || agent.signalCode !== null;

  const discovered = await discoverTree({
    pid,
    launched,
    exitedBeforeList: exited(),
    deadline,
    lister,
  });
  if (discovered.abort) {
    return {
      confirmed: false,
    };
  }
  const { known, evidence, agentStarted } = discovered;

  // A POSIX group can outlive its leader. On Windows never pass a dead
  // leader's PID to taskkill: use the surviving children below.
  if (!windows || !exited()) {
    try {
      await stopProcessTree(agent);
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
  if (!(await stopRemaining(known, deadline, lister)) || !exited()) {
    return {
      confirmed: false,
      evidence,
    };
  }
  if (windows) {
    return {
      confirmed: true,
      evidence,
    };
  }
  return {
    confirmed: await verifyGroupGone({
      pid,
      agentStarted,
      deadline,
      lister,
    }),
    evidence,
  };
}

//#endregion
