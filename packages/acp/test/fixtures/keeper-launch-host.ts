/** Kill this host on either side of the real spawn, config and socket handshake. */
import { mock } from 'bun:test';
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import net from 'node:net';

const [, , record, phase] = process.argv;
function crash(at: string): void {
  if (phase === at) {
    process.kill(process.pid, 'SIGKILL');
  }
}

const spawn = childProcess.spawn;
mock.module('node:child_process', () => ({
  ...childProcess,
  spawn(...args: Parameters<typeof spawn>) {
    crash('before spawn');
    const child = spawn(...args);
    writeFileSync(`${record}.pid`, String(child.pid));
    crash('spawned');
    if (child.stdin && phase === 'configured') {
      const input = child.stdin;
      const write = input.write;
      Reflect.set(input, 'write', (...args: unknown[]) => {
        const result = Reflect.apply(write, input, args);
        crash('configured');
        return result;
      });
    }
    child.stdout?.once('data', () => crash('ready'));
    return child;
  },
}));
const connect = net.createConnection;
mock.module('node:net', () => ({
  ...net,
  createConnection(address: string) {
    const socket = connect(address);
    socket.once('connect', () => crash('connected'));
    return socket;
  },
}));
const { openLocalLink } = await import('../../src/stdio');
const link = await openLocalLink({
  async beforeKeeperStart(handle) {
    writeFileSync(record, JSON.stringify(handle));
    crash('recorded');
  },
});
await link.reach({
  serverName: 'test',
  headers: [],
  url: 'http://127.0.0.1:12345/test',
});
crash('welcomed');
await link.close();
