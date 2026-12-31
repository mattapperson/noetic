/**
 * Building the MCP transport for a target: stdio subprocess, Streamable HTTP,
 * the deprecated HTTP+SSE transport (loaded only when asked for), or a
 * caller-built transport.
 *
 * Configured HTTP headers and credentials never reach another origin. Plain
 * `fetch` re-sends custom headers to the redirect target; the origin-aware
 * fetch below follows redirects manually and drops the configured headers —
 * and `Authorization`, however it was set — when the origin changes, as Agent
 * Plugins §7.2.1 requires. It also drops the configured headers from a request
 * the SDK sends straight to another origin (OAuth metadata and token
 * endpoints), which keep only the credentials the SDK sets for them.
 */

import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  SSEClientTransport,
  Transport,
} from '@modelcontextprotocol/client';
import {
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { SubprocessChoice } from '@noetic-tools/types';
import { z } from 'zod';
import { BatchReadBuffer, withoutBatches } from './batches';
import type { McpAuth, McpFetch, McpHttpServer, McpServerTarget, McpStdioServer } from './config';
import { isStdioTarget, isTransportTarget, namedRecord } from './config';
import { ToolCallRefusedError } from './errors';
import type { HttpTransportOptions } from './sse-transport';
import { createSseTransport } from './sse-transport';
import { SpawnedTransport } from './stream-transport';

//#region Origin-aware fetch

/** Redirect hops to follow before giving up, matching the fetch default. */
const MAX_REDIRECTS = 20;

/** Tool calls remembered so that none is sent twice; far more than are ever open together. */
const SENT_LIMIT = 1e3;

const RpcMessageSchema = z.looseObject({
  jsonrpc: z.literal('2.0'),
  method: z.string().optional(),
  id: z
    .union([
      z.string(),
      z.number(),
    ])
    .optional(),
});

function isRedirect(response: Response): boolean {
  return response.status >= 300 && response.status < 400 && response.headers.has('location');
}

function becomesGet(status: number, method: string | undefined): boolean {
  return status === 303 || ((status === 301 || status === 302) && method === 'POST');
}

function withoutHeaders(headers: Headers, names: ReadonlyArray<string>): Headers {
  const stripped = new Headers(headers);
  for (const name of names) {
    stripped.delete(name);
  }
  return stripped;
}

/** The MCP message a request carries; an OAuth request carries none. */
function rpcMessage(init: RequestInit | undefined): z.infer<typeof RpcMessageSchema> | undefined {
  if (typeof init?.body !== 'string' || !init.body.includes('"jsonrpc"')) {
    return undefined;
  }
  try {
    return RpcMessageSchema.safeParse(JSON.parse(init.body)).data;
  } catch {
    return undefined;
  }
}

/**
 * Sends a request and follows its redirects. `url` is where it ended up, unless
 * it became a GET on the way.
 */
async function followRedirects(
  base: McpFetch,
  asked: URL,
  request: {
    readonly init: RequestInit | undefined;
    readonly headers: Headers;
    /** Dropped once a redirect leaves the origin asked for. */
    readonly credentialNames: ReadonlyArray<string>;
    /** An OAuth request carries none, and its body goes to no other origin. */
    readonly carriesMessage: boolean;
  },
): Promise<{
  readonly response: Response;
  readonly url?: URL;
}> {
  let { headers } = request;
  let url = asked;
  let init: RequestInit = {
    ...request.init,
  };
  for (let hop = 0; ; hop++) {
    const response = await base(url, {
      ...init,
      headers,
      redirect: 'manual',
    });
    const here = {
      response,
      ...(init.method === 'POST'
        ? {
            url,
          }
        : {}),
    };
    if (!isRedirect(response) || hop >= MAX_REDIRECTS) {
      return here;
    }
    const next = new URL(response.headers.get('location') ?? '', url);
    const leaves = next.origin !== asked.origin;
    if (becomesGet(response.status, init.method)) {
      init = {
        ...init,
        method: 'GET',
        body: undefined,
      };
    }
    if (leaves && !request.carriesMessage && init.body) {
      return here;
    }
    url = next;
    if (leaves) {
      headers = withoutHeaders(headers, request.credentialNames);
    }
  }
}

/** Remembers which tool calls went out, and what the server answered. */
class SentCalls {
  private readonly statuses = new Map<string | number, number | undefined>();

  /** @throws ToolCallRefusedError when the call was sent before. */
  send(id: string | number): void {
    if (this.statuses.has(id)) {
      throw new ToolCallRefusedError(this.statuses.get(id));
    }
    this.statuses.set(id, undefined);
    const [oldest] = this.statuses.keys();
    if (this.statuses.size > SENT_LIMIT && oldest !== undefined) {
      this.statuses.delete(oldest);
    }
  }

  answered(id: string | number, status: number): void {
    this.statuses.set(id, status);
  }
}

/**
 * @public
 * A `fetch` that keeps credentials on their origin and sends a tool call once.
 *
 * `configured` headers are dropped from a request sent to an origin other than
 * `origin` (the SDK's OAuth metadata and token requests), and, with
 * `Authorization` however it was set, from any redirect that leaves the
 * request's own origin. Same-origin redirects keep them; a 303 (or a 301/302
 * on a POST) becomes a bodyless GET. Without `origin`, only redirects are
 * checked. An OAuth request (a code, a refresh token, a client secret) is never
 * redirected to another origin.
 *
 * A `tools/call` is sent once. It goes straight to where the server last
 * redirected its other messages; one the server redirects itself, or that the
 * transport would send again after a sign-in, fails with a
 * `ToolCallRefusedError` instead.
 */
export function originAwareFetch(
  configured: Readonly<Record<string, string>>,
  base: McpFetch = fetch,
  origin?: string | URL,
): McpFetch {
  const configuredNames = Object.keys(configured).map((name) => name.toLowerCase());
  const credentialNames = [
    ...new Set([
      'authorization',
      // A proof of the token's key, which is made for one address.
      'dpop',
      ...configuredNames,
    ]),
  ];
  const home = origin === undefined ? undefined : new URL(origin).origin;
  const calls = new SentCalls();
  /** Where the server last redirected a message sent to an address. */
  const moved = new Map<string, URL>();
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const asked = new URL(input);
    const headers =
      home !== undefined && asked.origin !== home
        ? withoutHeaders(new Headers(init?.headers), configuredNames)
        : new Headers(init?.headers);
    const message = rpcMessage(init);
    if (message?.method !== 'tools/call' || message.id === undefined) {
      const { response, url } = await followRedirects(base, asked, {
        init,
        headers,
        credentialNames,
        carriesMessage: message !== undefined,
      });
      if (url !== undefined && message !== undefined) {
        moved.set(asked.href, url);
      }
      return withoutBatches(response);
    }
    calls.send(message.id);
    const url = moved.get(asked.href) ?? asked;
    const response = await base(url, {
      ...init,
      headers: url.origin === asked.origin ? headers : withoutHeaders(headers, credentialNames),
      redirect: 'manual',
    });
    calls.answered(message.id, response.status);
    if (isRedirect(response)) {
      throw new ToolCallRefusedError(response.status);
    }
    return withoutBatches(response);
  };
}

//#endregion

//#region Credentials

/** @public What the transport is given besides its target. */
export interface TransportHooks {
  /** Registers a credential so the harness scrubs it (`ConnectOptions.redact`). */
  readonly redact?: (value: string) => void;
  /** This transport redeems a sign-in's code, and carries no messages. */
  readonly finishingSignIn?: boolean;
  /** Told when each new access token expires, if it says. */
  readonly onAccessToken?: (expiresAt: number | undefined) => void;
  /** The harness's subprocess adapters (`ConnectOptions.subprocess`), passed to a stdio server's `spawn`. */
  readonly subprocess?: SubprocessChoice;
}

type Tokens = Awaited<ReturnType<OAuthClientProvider['tokens']>>;

function redactTokens(tokens: Tokens, redact: ((value: string) => void) | undefined): void {
  if (!tokens) {
    return;
  }
  redact?.(tokens.access_token);
  if (tokens.refresh_token !== undefined) {
    redact?.(tokens.refresh_token);
  }
}

/** The parameters of a token request that prove who the client is. */
const SECRET_PARAMS = [
  'assertion',
  'client_assertion',
  'client_secret',
] as const;

function redactParams(
  params: URLSearchParams | undefined,
  redact: ((value: string) => void) | undefined,
): void {
  for (const name of SECRET_PARAMS) {
    const value = params?.get(name);
    if (value) {
      redact?.(value);
    }
  }
}

/** The first authorization server each provider signed in at, for one that stores no `issuer`. */
const FIRST_ISSUERS = new WeakMap<OAuthClientProvider, string>();

/** Where each sign-in under way was sent, for a provider that does not store it (`saveDiscoveryState`). */
const SIGN_IN_SERVERS = new WeakMap<OAuthClientProvider, OAuthDiscoveryState>();

function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, '') === b.replace(/\/$/, '');
}

/**
 * `stored` when it may go to the authorization server `issuer`. The SDK checks
 * the `issuer` it stamps on what it saves; this covers what carries no stamp,
 * so a server that names another authorization server is never sent a refresh
 * token or client secret made for the first.
 */
function forIssuer<
  T extends {
    issuer?: string;
  },
>(
  stored: T | null | undefined,
  issuer: string | undefined,
  signIn: {
    readonly provider: OAuthClientProvider;
    readonly issuer?: string;
  },
): T | undefined {
  if (!stored || issuer === undefined) {
    return stored ?? undefined;
  }
  const recorded = signIn.issuer ?? stored.issuer ?? FIRST_ISSUERS.get(signIn.provider);
  if (recorded === undefined) {
    FIRST_ISSUERS.set(signIn.provider, issuer);
    return stored;
  }
  return sameIssuer(recorded, issuer) ? stored : undefined;
}

/**
 * An `OAuthClientProvider` that registers every token it hands out or is given
 * with `redact`, says when the access token expires, and hands credentials to
 * their own issuer only. Otherwise it is the provider itself (methods are
 * bound to it, so class instances with private state keep working).
 */
function guardedProvider(
  signIn: Extract<
    McpAuth,
    {
      kind: 'oauth';
    }
  >,
  hooks: TransportHooks,
): OAuthClientProvider {
  let seen: string | undefined;
  const note = (tokens: Tokens): void => {
    redactTokens(tokens, hooks.redact);
    if (!tokens || tokens.access_token === seen) {
      return;
    }
    seen = tokens.access_token;
    // How long it has left is unknown for one that was stored, so this is the latest it can be.
    hooks.onAccessToken?.(
      tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1e3,
    );
  };
  const wrapped: Partial<OAuthClientProvider> = {
    ...(signIn.provider.saveDiscoveryState === undefined
      ? {
          saveDiscoveryState: (state) => {
            SIGN_IN_SERVERS.set(signIn.provider, state);
          },
          // Read only to finish a sign-in: at any other time a server may have moved to another one.
          discoveryState: () =>
            hooks.finishingSignIn === true ? SIGN_IN_SERVERS.get(signIn.provider) : undefined,
        }
      : {}),
    tokens: async (ctx) => {
      const tokens = await signIn.provider.tokens(ctx);
      note(tokens);
      return forIssuer(tokens, ctx?.issuer, signIn);
    },
    saveTokens: (tokens, ctx) => {
      note(tokens);
      return signIn.provider.saveTokens(tokens, ctx);
    },
    ...(signIn.provider.prepareTokenRequest === undefined
      ? {}
      : {
          prepareTokenRequest: async (scope) => {
            const request = await signIn.provider.prepareTokenRequest?.(scope);
            redactParams(request, hooks.redact);
            return request;
          },
        }),
    ...(signIn.provider.addClientAuthentication === undefined
      ? {}
      : {
          addClientAuthentication: async (...args) => {
            await signIn.provider.addClientAuthentication?.(...args);
            redactParams(args[1], hooks.redact);
          },
        }),
    clientInformation: async (ctx) => {
      const client = await signIn.provider.clientInformation(ctx);
      if (client && 'client_secret' in client && client.client_secret) {
        hooks.redact?.(client.client_secret);
      }
      if (client?.issuer && ctx?.issuer && !sameIssuer(client.issuer, ctx.issuer)) {
        // The SDK uses none of it, and says which two issuers differ.
        return client;
      }
      return forIssuer(client, ctx?.issuer, signIn);
    },
  };
  return new Proxy(signIn.provider, {
    get(target, property): unknown {
      if (Object.hasOwn(wrapped, property)) {
        return Reflect.get(wrapped, property);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * A `fetch` that makes the proof of a key-bound token (DPoP) for the address each
 * request really goes to. The SDK makes it for the address asked for, before a
 * redirect is followed.
 */
function withOwnProof(base: McpFetch, provider: OAuthClientProvider): McpFetch {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    const accessToken = /^DPoP (.+)$/i.exec(headers.get('authorization') ?? '')?.[1];
    const session = accessToken === undefined ? undefined : await provider.dpop?.();
    if (session === undefined || accessToken === undefined) {
      return base(url, init);
    }
    headers.set(
      'dpop',
      await session.buildProof({
        htm: init?.method ?? 'GET',
        htu: url,
        accessToken,
      }),
    );
    const response = await base(url, {
      ...init,
      headers,
    });
    session.observeNonce(response, url);
    return response;
  };
}

/** The `Authorization` header for a bearer token, and the SDK auth provider for OAuth. */
function credentials(
  auth: McpAuth | undefined,
  hooks: TransportHooks,
): {
  readonly headers: Readonly<Record<string, string>>;
  readonly authProvider?: OAuthClientProvider;
} {
  if (auth === undefined) {
    return {
      headers: {},
    };
  }
  if (auth.kind === 'bearer') {
    hooks.redact?.(auth.token);
    return {
      headers: {
        Authorization: `Bearer ${auth.token}`,
      },
    };
  }
  return {
    headers: {},
    authProvider: guardedProvider(auth, hooks),
  };
}

/**
 * The shortest configured value registered for scrubbing. Below it sit flags
 * and words (`1`, `true`, `json`, `debug`), not credentials, and scrubbing
 * every occurrence of those would turn ordinary output into `<redacted>`.
 */
const MIN_SCRUBBED_LENGTH = 8;

/**
 * An absolute path or path list (`/usr/bin:/bin`, `C:\Tools;D:\Bin`). Env
 * carries these (`PATH`, `HOME`, a plugin's root) and servers echo paths
 * under them in nearly every result, so scrubbing them would hide every file
 * a server names. A base64 token can match only if it opens with `/` and
 * holds no `+` or `=`.
 */
const PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/])[\w.\-~ /\\:;]*$/;

/**
 * Registers with `redact` every configured value that may carry a credential:
 * header values, the URL's userinfo and query values, and stdio env values.
 * The bridge cannot tell which of them are secret, so it registers them all
 * but short values and paths (see `MIN_SCRUBBED_LENGTH`, `PATH_PATTERN`). An
 * `Authorization` header is a credential at any length, and its bearer token
 * is registered alone too, as an `auth` token is.
 */
function redactConfigured(
  target: McpStdioServer | McpHttpServer,
  redact: (value: string) => void,
): void {
  const add = (value: string): void => {
    if (value.length >= MIN_SCRUBBED_LENGTH && !PATH_PATTERN.test(value)) {
      redact(value);
    }
  };
  if (isStdioTarget(target)) {
    for (const { value } of target.env ?? []) {
      add(value);
    }
    return;
  }
  for (const { name, value } of target.headers ?? []) {
    if (name.toLowerCase() !== 'authorization') {
      add(value);
      continue;
    }
    redact(value);
    const token = /^Bearer\s+(.+)$/i.exec(value)?.[1];
    if (token !== undefined) {
      redact(token);
    }
  }
  const url = new URL(target.url);
  for (const part of new Set([
    url.username,
    url.password,
    decoded(url.username),
    decoded(url.password),
  ])) {
    add(part);
  }
  for (const value of url.searchParams.values()) {
    add(value);
  }
}

/** `text` percent-decoded; the URL parser leaves a stray `%` as is, which `decodeURIComponent` refuses. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

//#endregion

//#region Public API

/**
 * A local subprocess. A subclass, because for its own class the SDK asks a
 * second, short-lived copy of the server which version it speaks, and a server
 * must run once.
 */
class LocalTransport extends StdioClientTransport {
  constructor(server: ConstructorParameters<typeof StdioClientTransport>[0]) {
    super(server);
    // The SDK has no option for how output is read. `batches.test.ts` fails if this stops working.
    Reflect.set(this, '_readBuffer', new BatchReadBuffer());
  }
}

/**
 * A `fetch` that fails with the status of a refused message, as Streamable HTTP
 * does. The SDK's HTTP+SSE transport gives only a text. A 401 is left to it
 * when it can sign in.
 */
function withStatus(base: McpFetch, canSignIn: boolean): McpFetch {
  return async (url, init) => {
    const response = await base(url, init);
    if (response.ok || rpcMessage(init) === undefined || (response.status === 401 && canSignIn)) {
      return response;
    }
    const text = await response.text();
    throw new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      `Error POSTing to endpoint (HTTP ${response.status}): ${text}`,
      {
        status: response.status,
        statusText: response.statusText,
        text,
      },
    );
  };
}

function createHttpTransport(
  target: McpHttpServer,
  hooks: TransportHooks,
): StreamableHTTPClientTransport | SSEClientTransport {
  const url = new URL(target.url);
  const signIn = credentials(target.auth, hooks);
  const headers = {
    ...namedRecord(target.headers),
    ...signIn.headers,
  };
  const base = target.fetch ?? fetch;
  const options: HttpTransportOptions = {
    fetch: originAwareFetch(
      headers,
      signIn.authProvider?.dpop === undefined ? base : withOwnProof(base, signIn.authProvider),
      url,
    ),
    ...(Object.keys(headers).length === 0
      ? {}
      : {
          requestInit: {
            headers,
          },
        }),
    ...(signIn.authProvider === undefined
      ? {}
      : {
          authProvider: signIn.authProvider,
        }),
  };
  if (target.type === 'sse') {
    return createSseTransport(url, {
      ...options,
      fetch: withStatus(options.fetch, signIn.authProvider !== undefined),
    });
  }
  return new StreamableHTTPClientTransport(url, options);
}

/**
 * @public
 * Finishes a sign-in that `auth.provider` started: redeems the code in the
 * parameters of the URL the person came back to, at the authorization server
 * they were sent to and no other. Then connect again, or call again.
 *
 * Check `state` against yours first. A provider that is to finish a sign-in
 * another process started must store where it was sent (`saveDiscoveryState`,
 * `discoveryState`).
 *
 * @throws Error when it is not known where the person was sent, another server
 *   answered (`iss`), or the code is refused.
 */
export async function finishSignIn(
  server: McpHttpServer,
  callback: URLSearchParams,
): Promise<void> {
  const { auth } = server;
  if (auth?.kind !== 'oauth') {
    throw new Error("finishSignIn() needs a server with auth: { kind: 'oauth', provider }.");
  }
  const state = auth.provider.discoveryState
    ? await auth.provider.discoveryState()
    : SIGN_IN_SERVERS.get(auth.provider);
  const sentTo = state?.authorizationServerMetadata?.issuer ?? state?.authorizationServerUrl;
  if (sentTo === undefined) {
    throw new Error('No sign-in is under way: it is not known which server the code is for.');
  }
  if (auth.issuer !== undefined && !sameIssuer(auth.issuer, sentTo)) {
    throw new Error(`The sign-in went to ${sentTo}, and auth.issuer is ${auth.issuer}.`);
  }
  await createHttpTransport(server, {
    finishingSignIn: true,
  }).finishAuth(callback);
}

/** @public Builds a fresh transport for one MCP session. */
export async function createTransport(
  target: McpServerTarget,
  hooks: TransportHooks = {},
): Promise<Transport> {
  if (isTransportTarget(target)) {
    return target.transport();
  }
  if (hooks.redact !== undefined) {
    redactConfigured(target, hooks.redact);
  }
  if (isStdioTarget(target) && target.spawn) {
    return new SpawnedTransport(
      target.spawn,
      {
        command: target.command,
        ...(target.args === undefined
          ? {}
          : {
              args: target.args,
            }),
        ...(target.env === undefined
          ? {}
          : {
              env: namedRecord(target.env),
            }),
        ...(target.cwd === undefined
          ? {}
          : {
              cwd: target.cwd,
            }),
      },
      hooks.subprocess,
    );
  }
  if (isStdioTarget(target)) {
    return new LocalTransport({
      command: target.command,
      args: [
        ...(target.args ?? []),
      ],
      ...(target.env === undefined
        ? {}
        : {
            env: namedRecord(target.env),
          }),
      ...(target.cwd === undefined
        ? {}
        : {
            cwd: target.cwd,
          }),
    });
  }
  return createHttpTransport(target, hooks);
}

//#endregion
