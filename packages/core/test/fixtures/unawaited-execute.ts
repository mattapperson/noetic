/** Sends a message that is refused and never looks at it; prints what the process hears of it. */

import { AgentHarness } from '../../src/harness/agent-harness';

process.on('unhandledRejection', (error) => {
  console.log(String(error));
});

const harness = new AgentHarness({
  name: 'unawaited',
  params: {},
});
void harness.execute('  ');
await harness.waitForIdle();
await Bun.sleep(10);
