/**
 * A keeper has one chance to see children that left the agent's process group:
 * before stopping their parent. Never signal a target from a saved PID.
 */

import type { ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { killWindowsTree, stopProcessTree } from '../stdio-process';
import type { KeeperProcs } from './protocol';

//#region Types & Constants

export interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  started: string;
}

export interface StopAgentTreeResult {
  confirmed: boolean;
  evidence?: KeeperProcs;
}

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';

/** Generous timeout for the background launch record and the first shutdown listing. */
const INITIAL_LIST_TIMEOUT_MS = 10_000;
/** Per-attempt timeout for follow-up listings inside the shutdown budget. */
const LIST_TIMEOUT_MS = windows ? 5_000 : 2_500;
/** Maximum attempts when failures return quickly. */
const LIST_ATTEMPTS = 3;
/** Only retry failures that return faster than this threshold. */
const QUICK_FAILURE_MS = 1_000;
/** Delay between retries of quick enumeration failures. */
const LIST_RETRY_DELAY_MS = 100;
/** How long to wait for surviving descendants after escalation. */
const REMAINING_WAIT_MS = 1_500;
/** Overall keeper shutdown budget after the initial shutdown listing completes. */
const STOP_TREE_BUDGET_MS = windows ? 15_000 : 8_000;
/** Per-process `/proc/<pid>/stat` errors that mean the process exited or is inaccessible. */
const IGNORED_PROC_ERRORS = new Set([
  'ENOENT',
  'ESRCH',
  'EACCES',
  'EPERM',
]);

//#endregion

//#region Public Functions

/**
 * Stop the agent even when enumeration fails, but never attest to an unverified
 * shutdown. Returns `evidence` only when the initial shutdown listing succeeded.
 */
export async function stopAgentTree(
  agent: ChildProcess,
  launched: number,
): Promise<StopAgentTreeResult> {
  const pid = agent.pid;
  if (!pid) {
    return {
      confirmed: false,
    };
  }
  const exited = (): boolean => agent.exitCode !== null || agent.signalCode !== null;
  const discovered = await discoverTree(pid, launched, exited());
  if (discovered.abort) {
    return {
      confirmed: false,
    };
  }
  const { known, evidence } = discovered;
  const deadline = Date.now() + STOP_TREE_BUDGET_MS;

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
  if (!known || !(await stopRemaining(known, deadline)) || !exited()) {
    return {
      confirmed: false,
      evidence,
    };
  }
  return {
    confirmed: windows || !pidMayBeAlive(-pid),
    evidence,
  };
}

/** Capture keeper + agent identity right after launch for crash/SIGKILL recovery. */
export async function captureLaunchEvidence(agent: ChildProcess): Promise<KeeperProcs | undefined> {
  const pid = agent.pid;
  if (!pid || agent.exitCode !== null || agent.signalCode !== null) {
    return undefined;
  }
  const rows = await listProcesses({
    timeoutMs: INITIAL_LIST_TIMEOUT_MS,
  });
  const keeperRow = rows.get(process.pid);
  const agentRow = rows.get(pid);
  if (!keeperRow || !agentRow || agentRow.parent !== process.pid) {
    return undefined;
  }
  return buildEvidence({
    keeperRow,
    agentRow,
    known: [],
    pid,
  });
}

/**
 * List running processes asynchronously, retrying only quick failures so busy
 * listings stay bounded without blocking the keeper's event loop.
 */
export async function listProcesses(
  opts: { timeoutMs?: number; deadline?: number } = {},
): Promise<Map<number, ProcessRow>> {
  const limit = opts.timeoutMs ?? LIST_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= LIST_ATTEMPTS; attempt += 1) {
    const remaining = opts.deadline !== undefined ? opts.deadline - Date.now() : limit;
    if (opts.deadline !== undefined && remaining <= 0) {
      break;
    }
    const started = Date.now();
    try {
      return await runProcessList(Math.min(limit, remaining));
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

/**
 * Pure read-only verification that the keeper, the agent, every recorded
 * descendant, and (on POSIX) the agent's process group are all gone.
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
  if (evidence.group === null) {
    return true;
  }
  const agentStarted = evidence.processes.find((p) => p.pid === evidence.group)?.started ?? null;
  const leader = rows.get(evidence.group);
  if (leader !== undefined && (agentStarted === null || leader.started !== agentStarted)) {
    return true;
  }
  for (const row of rows.values()) {
    if (row.group === evidence.group) {
      return false;
    }
  }
  return true;
}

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
  // After `(comm)`: [0]=state(3), [1]=ppid(4), [2]=pgrp(5), [19]=starttime(22).
  if (fields.length <= 19) {
    return undefined;
  }
  const parent = Number(fields[1]);
  const group = Number(fields[2]);
  const startTicks = fields[19];
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isInteger(parent) ||
    !Number.isInteger(group) ||
    !/^\d+$/.test(startTicks)
  ) {
    return undefined;
  }
  return {
    pid,
    parent,
    group,
    started: `${bootId}:${startTicks}`,
  };
}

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

function buildEvidence(params: {
  keeperRow: ProcessRow;
  agentRow: ProcessRow | undefined;
  known: ProcessRow[];
  pid: number;
}): KeeperProcs {
  const { keeperRow, agentRow, known, pid } = params;
  const processes = agentRow
    ? [
        {
          pid: agentRow.pid,
          started: agentRow.started,
        },
      ]
    : [];
  for (const child of known) {
    processes.push({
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
    processes,
  };
}

async function discoverTree(
  pid: number,
  launched: number,
  exitedBeforeList: boolean,
): Promise<{
  abort?: boolean;
  known?: ProcessRow[];
  evidence?: KeeperProcs;
}> {
  let rows: Map<number, ProcessRow>;
  try {
    rows = await listProcesses({
      timeoutMs: INITIAL_LIST_TIMEOUT_MS,
    });
  } catch {
    return {};
  }
  const leader = rows.get(pid);
  if (leader && (exitedBeforeList || leader.parent !== process.pid)) {
    return {
      abort: true,
    };
  }
  const known = descendants({
    root: pid,
    rows,
    launched,
  });
  const keeperRow = rows.get(process.pid);
  for (const child of known) {
    if (!windows && child.group !== pid) {
      signalProcess(child.pid, 'SIGTERM');
    }
  }
  return {
    known,
    evidence: keeperRow
      ? buildEvidence({
          keeperRow,
          agentRow: leader,
          known,
          pid,
        })
      : undefined,
  };
}

async function stopRemaining(known: ProcessRow[], deadline: number): Promise<boolean> {
  const candidates = known.filter((child) => pidMayBeAlive(child.pid));
  if (candidates.length === 0) {
    return true;
  }
  let remaining: Map<number, ProcessRow>;
  try {
    remaining = await listProcesses({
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
      return false;
    }
    await wait(20);
  }
  return true;
}

function parseProcessRows(text: string): Map<number, ProcessRow> {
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
          const row = parseLinuxProcStat(await readFile(`/proc/${name}/stat`, 'utf8'), bootId);
          if (row) {
            rows.set(row.pid, row);
          }
        } catch (error) {
          const code = errorCode(error);
          if (!code || !IGNORED_PROC_ERRORS.has(code)) {
            throw error;
          }
        }
      }),
  );
  if (!rows.has(process.pid)) {
    throw new Error('The process list does not include the current process.');
  }
  return rows;
}

function runProcessList(timeoutMs: number): Promise<Map<number, ProcessRow>> {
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
        env: windows
          ? process.env
          : {
              ...process.env,
              LC_ALL: 'C',
              TZ: 'UTC',
            },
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

//#endregion
