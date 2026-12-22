/**
 * What a document's host reads of the harness's connections before the document
 * runs: whether its allowlist names real ones, the profile versions they serve,
 * and what the planner may be shown of them.
 */

import type { ConnectionAllowlist, ConnectionOperationInfo, Context } from '@noetic-tools/types';
import { NoeticConfigError } from '@noetic-tools/types';
import { harnessInternal } from '../util/harness-internals';
import { isForModel } from '../util/model-visibility';
import { rootOf } from '../util/root-context';
import { globMatches } from './workflow-connections';
import type { ProfileVersions } from './workflow-document-check';
import type { PlannerConnection } from './workflow-grants';

//#region Connection Registry

/** The registry surface the planner reads. Structural: builders sit below the registry and must not import it. */
interface PlannerRegistry {
  names(): ReadonlyArray<string>;
  /** Harness names, then the names the turn rooted at `rootId` attached. */
  visibleNames(rootId?: string): ReadonlyArray<string>;
  current?(
    name: string,
    rootId?: string,
  ):
    | {
        readonly manifest: {
          readonly profiles: Readonly<Record<string, string>>;
          readonly operations: Readonly<
            Record<string, Pick<ConnectionOperationInfo, 'inputSchema' | 'ui'>>
          >;
        };
      }
    | undefined;
}

/** Structural: builders sit below the connection registry and must not import it. */
function registryOf(ctx: Context): PlannerRegistry | undefined {
  return harnessInternal<PlannerRegistry>(ctx.harness, 'connectionRegistry');
}

//#endregion

//#region Public API

/**
 * Checks an allowlist names only connections the harness or the turn has, when
 * the harness has a connection registry to ask.
 *
 * @throws `NoeticConfigError` `CONNECTION_UNKNOWN` for a name neither has.
 */
export function checkAllowlistNames(
  allowlist: ConnectionAllowlist | undefined,
  ctx: Context,
): void {
  const registry = registryOf(ctx);
  if (!allowlist || !registry) {
    return;
  }
  const known = new Set(registry.visibleNames(rootOf(ctx).id));
  for (const name of Object.keys(allowlist)) {
    if (known.has(name)) {
      continue;
    }
    throw new NoeticConfigError({
      code: 'CONNECTION_UNKNOWN',
      message: `The connection allowlist names '${name}', which neither the harness nor the turn has.`,
      hint: `Connections: ${
        [
          ...known,
        ].join(', ') || '(none)'
      }.`,
    });
  }
}

/** The profile versions each harness connection serves right now. */
export function profileVersions(ctx: Context): ProfileVersions {
  const registry = registryOf(ctx);
  const versions = new Map<string, Readonly<Record<string, string>>>();
  for (const name of registry?.names() ?? []) {
    const profiles = registry?.current?.(name)?.manifest.profiles;
    if (profiles) {
      versions.set(name, profiles);
    }
  }
  return versions;
}

/** What the planner may see of each allowed connection: its profiles and allowed operations with their schemas. */
export function plannerConnections(
  allowlist: ConnectionAllowlist | undefined,
  ctx: Context,
): ReadonlyMap<string, PlannerConnection> {
  const registry = registryOf(ctx);
  const out = new Map<string, PlannerConnection>();
  for (const [name, entry] of Object.entries(allowlist ?? {})) {
    const manifest = registry?.current?.(name, rootOf(ctx).id)?.manifest;
    if (!manifest) {
      continue;
    }
    const operations = Object.entries(manifest.operations)
      .filter(
        ([op, info]) =>
          isForModel(info) && (entry.ops ?? []).some((pattern) => globMatches(pattern, op)),
      )
      .map(([op, info]) => ({
        name: op,
        inputSchema: info.inputSchema,
      }));
    out.set(name, {
      profiles: manifest.profiles,
      operations,
    });
  }
  return out;
}

//#endregion
