/** Child-process fixture: the current SDK's server over stdio. */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { currentServer, currentState } from '../_current';

const state = currentState();
serveStdio(() => currentServer(state));
