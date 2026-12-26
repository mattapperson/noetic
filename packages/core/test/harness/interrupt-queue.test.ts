/** An `interrupt` stops the running turn, and nothing that waits behind it (spec 08 § Delivery modes). */

import { describe, expect, it } from 'bun:test';
import { CountedThread, send, until } from './_counted';

describe('an interrupt', () => {
  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('leaves the messages that waited behind the running turn, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const host = thread.open();
    thread.hold('one');
    await send(host, 'one');
    await until(() => thread.countOf('one') > 0);
    await send(host, 'two');
    await send(host, 'three');
    await send(host, 'now', {
      deliveryMode: 'interrupt',
    });
    thread.letGo();
    await until(() => thread.countOf('three') > 0, 2e3);
    await host.waitForIdle();
    expect(
      [
        'now',
        'two',
        'three',
      ].map((text) => thread.countOf(text)),
    ).toEqual([
      1,
      1,
      1,
    ]);
    thread.stop();
  });
});
