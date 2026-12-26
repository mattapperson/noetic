/**
 * Messages sent while `forget({ threadId })` still runs, most of all while it closes the
 * thread's kept ACP session (spec 23 § Forgetting). Each scenario runs in a process of its own with a
 * kill timeout: a waiter that spins freezes the event loop, so no timer here could
 * end it from inside.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';

const KILL_AFTER_MS = 4e3;

const ReportSchema = z.object({
  forgotten: z.string(),
  again: z.string().optional(),
  sent: z.array(z.string()),
  last: z.array(z.string()).optional(),
});

async function run(scenario: string): Promise<z.infer<typeof ReportSchema>> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../fixtures/forget-waiters.ts'),
      scenario,
    ],
    {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: KILL_AFTER_MS,
      killSignal: 'SIGKILL',
    },
  );
  const [out, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (child.signalCode !== null) {
    return expect.unreachable(`'${scenario}' froze and was killed after ${KILL_AFTER_MS} ms`);
  }
  expect(errors).toBe('');
  return ReportSchema.parse(JSON.parse(out));
}

const ALL_SENT = [
  'ok',
  'ok',
  'ok',
];

const IN_ORDER = [
  'one',
  'two',
  'three',
];

describe('messages sent while their thread is being forgotten', () => {
  it('wait for it, then run in order on a fresh thread', async () => {
    expect(await run('forget')).toEqual({
      forgotten: 'ok',
      sent: ALL_SENT,
      last: IN_ORDER,
    });
  });

  it('go on with the thread it had when the forget fails, which only its caller hears of', async () => {
    expect(await run('fails')).toEqual({
      forgotten: expect.stringContaining('storage is down'),
      sent: ALL_SENT,
      last: [
        'old',
        ...IN_ORDER,
      ],
    });
  });

  it('still wait for the first forget when a second one is refused', async () => {
    expect(await run('overlap')).toEqual({
      forgotten: 'ok',
      again: 'lease_lost',
      sent: ALL_SENT,
      last: IN_ORDER,
    });
  });
});
