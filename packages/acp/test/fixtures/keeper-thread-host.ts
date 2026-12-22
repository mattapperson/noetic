/**
 * Child-process fixture: a durable harness whose thread runs the keeper agent
 * and is sent a message mid-turn. Its permission request is never answered: it
 * waits to be killed.
 *
 * argv: storage directory.
 */

import { threadHarness } from './thread-harness';

const dir = process.argv[2];
if (!dir) {
  throw new Error('a storage directory is required');
}
const harness = threadHarness(dir, () => new Promise(() => undefined));
await harness.execute('go', {
  threadId: 't',
  messageId: 'go',
});
await harness.execute('LEFT', {
  threadId: 't',
  messageId: 'steer',
  deliveryMode: 'between-rounds',
});
setInterval(() => undefined, 1e3);
