/** A keeper has one chance to see children that left the agent's process group:
 * before stopping their parent. Never recover a target from a saved PID. */
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { killWindowsTree, stopProcessTree } from '../stdio-process';

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  started: string;
}

const windows = process.platform === 'win32';

/** Recheck creation times before escalating across a shutdown grace period. */
function processes(): Map<number, ProcessRow> {
  const options = {
    encoding: 'utf8',
    timeout: windows ? 2000 : 1000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  } as const;
  const text = windows
    ? execFileSync(
        join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter 'ProcessId > 0' | ForEach-Object { '{0} {1} 0 {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
        ],
        options,
      )
    : execFileSync(
        '/bin/ps',
        [
          '-axo',
          'pid=,ppid=,pgid=,lstart=',
        ],
        options,
      );
  const rows = new Map<number, ProcessRow>();
  for (const line of text.trim().split(/\r?\n/)) {
    const parts = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!parts) {
      throw new Error('Incomplete process list while stopping the agent.');
    }
    const pid = Number(parts[1]);
    rows.set(pid, {
      pid,
      parent: Number(parts[2]),
      group: Number(parts[3]),
      started: parts[4],
    });
  }
  if (!rows.has(process.pid)) {
    throw new Error('The process list does not include the keeper.');
  }
  return rows;
}

function descendants(root: number, rows: Map<number, ProcessRow>, launched: number): ProcessRow[] {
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
        if (windows && Number(row.started) < Number(owner?.started ?? launched)) {
          continue;
        }
        known.add(row.pid);
        children.push(row);
      }
    }
  }
  return children;
}

function signal(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

function terminateOutsideGroup(known: ProcessRow[], pid: number): void {
  for (const child of known) {
    if (!windows && child.group !== pid) {
      signal(child.pid, 'SIGTERM');
    }
  }
}

/** Stop the agent even when enumeration fails, but never attest to an unverified shutdown. */
export async function stopAgentTree(agent: ChildProcess, launched: number): Promise<boolean> {
  const pid = agent.pid;
  if (!pid) {
    return false;
  }
  const exited = (): boolean => agent.exitCode !== null || agent.signalCode !== null;
  let known: ProcessRow[] | undefined;
  try {
    const rows = processes();
    const leader = rows.get(pid);
    if (leader && (leader.parent !== process.pid || exited())) {
      return false;
    }
    known = descendants(pid, rows, launched);
    terminateOutsideGroup(known, pid);
  } catch {
    known = undefined;
  }
  // A POSIX group can outlive its leader. On Windows never pass a dead
  // leader's PID to taskkill: use the surviving children below.
  if (!windows || !exited()) {
    await stopProcessTree(agent);
  }
  if (!known || !(await stopRemaining(known))) {
    return false;
  }
  return exited() && (windows || !signal(-pid, 0));
}

/** Escalate only for descendants still present after group shutdown. */
async function stopRemaining(known: ProcessRow[]): Promise<boolean> {
  if (known.length) {
    const remaining = processes();
    for (const child of known.reverse()) {
      if (remaining.get(child.pid)?.started !== child.started) {
        continue;
      }
      if (windows) {
        await killWindowsTree(child.pid);
      } else {
        signal(child.pid, 'SIGKILL');
      }
    }
    const until = Date.now() + 500;
    while (known.some((child) => signal(child.pid, 0))) {
      if (Date.now() >= until) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return true;
}
