/**
 * The keeper's entry point: read its config from stdin, listen, say `ready`
 * on stdout, then let go of both — the host that started it may go away
 * while the keeper runs on.
 *
 * Importing this module (`@noetic-tools/acp/keeper`) runs the keeper: it is for
 * a host built into one file, which starts itself again to be its own keeper
 * (`keeper: { args }`).
 */

import { stdin, stdout } from 'node:process';
import { runKeeper } from './process';
import { KeeperConfigSchema, LineSplitter } from './protocol';

async function main(): Promise<void> {
  const splitter = new LineSplitter();
  let running: Awaited<ReturnType<typeof runKeeper>> | undefined;
  for await (const chunk of stdin) {
    const [first] = splitter.push(chunk);
    if (first !== undefined && !running) {
      running = await runKeeper(KeeperConfigSchema.parse(JSON.parse(first)));
      void running.stopped.then(() => process.exit(0));
      stdout.on('error', () => undefined);
      stdout.end('{"ready":true}\n');
    }
  }
  if (!running) {
    throw new Error('The keeper got no config.');
  }
  running.startupEnded();
}

main().catch((error: unknown) => {
  process.stderr.write(
    `noetic acp keeper: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
