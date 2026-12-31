/**
 * Signing in with no person: the extensions of MCP authorization. The MCP SDK
 * has the providers for client credentials, enterprise-managed authorization
 * and DPoP. This adds workload identity (SEP-1933), and names the extensions a
 * provider uses, as a server is to be told of them.
 */

import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthTokens,
} from '@modelcontextprotocol/client';
import { CrossAppAccessProvider, UnauthorizedError } from '@modelcontextprotocol/client';
import type { McpServerTarget } from './config';
import { isHttpTarget } from './config';

//#region Types

/** @public What a workload's token is asked for. */
export interface WorkloadAssertionRequest {
  /** The authorization server the token is for: its `aud` claim. */
  readonly audience: string;
  /** The scopes wanted, separated by spaces. */
  readonly scope?: string;
}

/** @public Options of `WorkloadIdentityProvider`. */
export interface WorkloadIdentityOptions {
  /**
   * Returns the signed token (JWT) the platform gives this workload, such as a
   * Kubernetes service account token. Asked for each time an access token is
   * needed, so return a current one.
   */
  readonly assertion: (request: WorkloadAssertionRequest) => string | Promise<string>;
  /** The `client_id` the authorization server knows this workload by. */
  readonly clientId: string;
  /** The authorization server's `issuer`. The token goes to no other. */
  readonly expectedIssuer: string;
  /** The scopes to ask for when the server names none, separated by spaces. */
  readonly scope?: string;
}

//#endregion

//#region Constants

const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

const SignInExtension = {
  ClientCredentials: 'io.modelcontextprotocol/oauth-client-credentials',
  EnterpriseManaged: 'io.modelcontextprotocol/enterprise-managed-authorization',
  WorkloadIdentity: 'io.modelcontextprotocol/auth/wif',
  Dpop: 'io.modelcontextprotocol/auth/dpop',
} as const;

//#endregion

//#region Public API

/**
 * @public
 * Signs in with the identity a platform gives a running workload, in place of a
 * stored secret: its token is exchanged for an access token (RFC 7523). For
 * `auth: { kind: 'oauth', provider }`.
 *
 * When the authorization server refuses the token, that sign-in ends: the token
 * is not sent again. The next connection or call asks `assertion` for one.
 */
export class WorkloadIdentityProvider implements OAuthClientProvider {
  readonly redirectUrl = undefined;
  readonly clientMetadata: OAuthClientMetadata;
  private readonly options: WorkloadIdentityOptions;
  private current: OAuthTokens | undefined;

  constructor(options: WorkloadIdentityOptions) {
    this.options = options;
    this.clientMetadata = {
      client_name: options.clientId,
      redirect_uris: [],
      grant_types: [
        JWT_BEARER_GRANT,
      ],
      token_endpoint_auth_method: 'none',
      ...(options.scope === undefined
        ? {}
        : {
            scope: options.scope,
          }),
    };
  }

  clientInformation(): OAuthClientInformationMixed {
    return {
      client_id: this.options.clientId,
      issuer: this.options.expectedIssuer,
    };
  }

  tokens(): OAuthTokens | undefined {
    return this.current;
  }

  saveTokens(tokens: OAuthTokens): void {
    // Renewed with the workload's token, so that a refusal is always of that.
    const { refresh_token: _unused, ...current } = tokens;
    this.current = current;
  }

  /**
   * The SDK calls this when the authorization server refuses, and would then send
   * the workload's token once more.
   *
   * @throws UnauthorizedError always, which ends the sign-in.
   */
  invalidateCredentials(): never {
    this.current = undefined;
    throw new UnauthorizedError(`${this.options.expectedIssuer} refused the workload's token.`);
  }

  async prepareTokenRequest(scope?: string): Promise<URLSearchParams> {
    const wanted = scope ?? this.options.scope;
    const assertion = await this.options.assertion({
      audience: this.options.expectedIssuer,
      ...(wanted === undefined
        ? {}
        : {
            scope: wanted,
          }),
    });
    const request = new URLSearchParams({
      grant_type: JWT_BEARER_GRANT,
      assertion,
    });
    if (wanted !== undefined) {
      request.set('scope', wanted);
    }
    return request;
  }

  redirectToAuthorization(): never {
    throw new Error('A workload signs in with no person.');
  }

  saveCodeVerifier(): void {}

  codeVerifier(): never {
    throw new Error('A workload signs in with no code.');
  }
}

/** The sign-in extensions a server is told of: those the target's provider uses. */
export function signInExtensions(target: McpServerTarget): Record<string, object> {
  if (!isHttpTarget(target) || target.auth?.kind !== 'oauth') {
    return {};
  }
  const { provider } = target.auth;
  const used: ReadonlyArray<
    readonly [
      string,
      boolean,
    ]
  > = [
    [
      SignInExtension.ClientCredentials,
      provider.clientMetadata.grant_types?.includes('client_credentials') === true,
    ],
    [
      SignInExtension.EnterpriseManaged,
      provider instanceof CrossAppAccessProvider,
    ],
    [
      SignInExtension.WorkloadIdentity,
      provider instanceof WorkloadIdentityProvider,
    ],
    [
      SignInExtension.Dpop,
      provider.dpop !== undefined,
    ],
  ];
  return Object.fromEntries(
    used
      .filter(([, isUsed]) => isUsed)
      .map(([extension]) => [
        extension,
        {},
      ]),
  );
}

//#endregion
