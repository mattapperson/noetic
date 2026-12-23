/**
 * Preloaded into a keeper: its first redelivered request fails with `EPIPE`. A host
 * being killed does that when its port still takes the connection and is gone at the
 * write, which no test can time. It then writes the file its last argument names.
 */

import assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { ClientRequest } from 'node:http';

const marker = process.argv.at(-1);
assert(marker);
const end = ClientRequest.prototype.end;
let failed = false;

Reflect.set(ClientRequest.prototype, 'end', function (this: ClientRequest, ...args: unknown[]) {
  if (failed || this.getHeader('x-noetic-redelivered') === undefined) {
    return Reflect.apply(end, this, args);
  }
  failed = true;
  this.once('error', () => writeFileSync(marker, ''));
  return this.destroy(
    Object.assign(new Error('write EPIPE'), {
      code: 'EPIPE',
    }),
  );
});
