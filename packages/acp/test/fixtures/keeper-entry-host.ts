/**
 * A host program that is also its own keeper, as a single-file executable must be:
 * run with `keeper <marker>`, it writes the marker and becomes the keeper.
 */

import { writeFileSync } from 'node:fs';

const [mode, marker] = process.argv.slice(2);
if (mode === 'keeper' && marker) {
  writeFileSync(marker, 'started');
  await import('@noetic-tools/acp/keeper');
}
