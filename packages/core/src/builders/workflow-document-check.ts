/**
 * Parses the JSON of a workflow document a host did not write, and checks it
 * against the schema, its depth, and what the host grants it.
 */

import type { Context, SecretResolver } from '@noetic-tools/types';
import { hasOpenGraph, isNoeticConfigError, NoeticConfigError } from '@noetic-tools/types';
import { expressionErrors } from '../expression/check';
import type { WorkflowDocument, WorkflowNode } from '../schemas/workflow';
import {
  stepEntryToNode,
  stepListEntries,
  WorkflowDocumentSchema,
  walkWorkflow,
  workflowDepth,
} from '../schemas/workflow';
import type { Grants } from './workflow-grants';
import { checkGrants } from './workflow-grants';
import { outputSchemaErrors } from './workflow-output';
import { checkParamGrants, checkUncheckedOptions, paramOf, paramUses } from './workflow-params';

//#region Types

interface ParseOk {
  ok: true;
  doc: WorkflowDocument;
}

interface ParseFail {
  ok: false;
  error: string;
  /** A connection error (spec 35) that callers surface as is rather than as `WORKFLOW_VALIDATION_FAILED`. */
  configError?: NoeticConfigError;
}

/** What a document is checked against. */
interface DocumentCheck {
  extract?: boolean;
  input?: string;
  grants: Grants;
  /**
   * Harness connection → profile → installed version. When given, a manifest
   * entry naming a profile without a range gets `^<major>` of the version the
   * connection serves (dynamicWorkflow fills the ranges in itself).
   */
  ranges?: ProfileVersions;
  /** The harness's secret resolver, which a `$secret` in an MCP server needs. */
  secrets?: SecretResolver;
  /** The harness params the document may read; none when absent. */
  params: ReadonlyArray<string>;
  /** The context the document will run on, whose harness holds the params it reads. */
  ctx: Context;
}

/** Harness connection → profile → the version it serves. */
export type ProfileVersions = ReadonlyMap<string, Readonly<Record<string, string>>>;

type ParseResult = ParseOk | ParseFail;

//#endregion

//#region Public API

/**
 * The document `raw` holds, or why it cannot run. A config error the caller
 * surfaces as is comes back as `configError`.
 */
export function tryParseWorkflow(
  raw: unknown,
  maxDepth: number,
  check: DocumentCheck,
): ParseResult {
  const json = typeof raw === 'string' ? safeParse(raw) : raw;
  if (json === null) {
    return {
      ok: false,
      error: 'Input is not valid JSON.',
    };
  }
  const parsed = check.ranges ? withProfileRanges(json, check.ranges) : json;

  const result = WorkflowDocumentSchema.safeParse(parsed);
  if (!result.success) {
    const manifestError = manifestErrorOf(result.error.issues);
    return {
      ok: false,
      error: manifestError
        ? `${manifestError.code}: ${manifestError.message} ${manifestError.hint}`
        : result.error.message,
      ...(manifestError
        ? {
            configError: manifestError,
          }
        : {}),
    };
  }

  if (check.extract === false && usesExtract(result.data.root)) {
    return {
      ok: false,
      error: 'This harness cannot run extract nodes. Use another node kind.',
    };
  }

  if (
    check.input !== undefined &&
    startsWithSourcelessExtract(result.data.root, check.input.trim() === '')
  ) {
    return {
      ok: false,
      error:
        'The first extract node has no input. For the user’s message, set state to { "from": "turn" }.',
    };
  }

  if (hasOpenGraph(result.data.root)) {
    return {
      ok: false,
      error: "An 'open' inParallel is only for the document a thread runs. Leave 'open' out.",
    };
  }

  const depth = workflowDepth(result.data.root);
  if (depth > maxDepth) {
    return {
      ok: false,
      error: `Workflow tree depth ${depth} exceeds maximum ${maxDepth}.`,
    };
  }

  const errors = [
    ...expressionErrors(result.data.root),
    ...outputSchemaErrors(result.data.root),
  ];
  if (errors.length > 0) {
    return {
      ok: false,
      error: errors.join(' '),
    };
  }

  const connectionError = connectionErrorOf(result.data, check);
  if (connectionError) {
    return {
      ok: false,
      error: `${connectionError.code}: ${connectionError.message} ${connectionError.hint}`,
      configError: connectionError,
    };
  }

  return {
    ok: true,
    doc: result.data,
  };
}

/** Whether any node of the workflow is an `extract`. */
export function usesExtract(root: WorkflowNode): boolean {
  for (const node of walkWorkflow(root)) {
    if (node.kind === 'extract') {
      return true;
    }
  }
  return false;
}

//#endregion

//#region Helpers

/** Follow children that receive the node's input before any step can replace it. */
function startsWithSourcelessExtract(node: WorkflowNode, blank: boolean): boolean {
  if (node.kind === 'extract') {
    return (
      blank &&
      node.state === undefined &&
      node.fromParams?.state === undefined &&
      Object.keys(node.assets ?? {}).length === 0
    );
  }
  if (node.kind === 'subflow') {
    return (
      node.document !== undefined &&
      startsWithSourcelessExtract(
        node.document.root,
        node.input === undefined ? blank : node.input.trim() === '',
      )
    );
  }
  return inputChildren(node).some((child) => startsWithSourcelessExtract(child, blank));
}

function inputChildren(node: WorkflowNode): WorkflowNode[] {
  switch (node.kind) {
    case 'sequence':
    case 'wait':
    case 'verify': {
      const list =
        node.kind === 'sequence' ? node.steps : node.kind === 'wait' ? node.around : node.act;
      const first = list === undefined ? undefined : stepListEntries(list)[0];
      return first === undefined
        ? []
        : [
            stepEntryToNode(first, node.id),
          ];
    }
    case 'loop':
      return [
        node.body,
      ];
    case 'schedule':
      return [
        node.step,
      ];
    case 'spawn':
    case 'withContext':
      return [
        node.child,
      ];
    case 'conditional':
      return [
        ...node.routes.map((route) => route.target),
        ...(node.default
          ? [
              node.default,
            ]
          : []),
      ];
    case 'routeSwitch':
      return [
        ...Object.values(node.cases),
        ...(node.default
          ? [
              node.default,
            ]
          : []),
        ...(node.uncertain
          ? [
              node.uncertain,
            ]
          : []),
      ];
    case 'inParallel':
      // A path with `dependsOn` reads its dependencies' outputs too, not this node's input alone.
      return (node.paths ?? []).filter((path) => path.dependsOn === undefined);
    default:
      return [];
  }
}

/** The error a document has, checked against the host's grants. */
function connectionErrorOf(
  doc: WorkflowDocument,
  check: DocumentCheck,
): NoeticConfigError | undefined {
  try {
    checkGrants(doc, check.grants, check.secrets);
    checkParamGrants(doc, check.params);
    checkUncheckedOptions(doc);
    for (const use of paramUses(doc.root)) {
      paramOf(check.ctx, use.name, use.where);
    }
    return undefined;
  } catch (error) {
    if (isNoeticConfigError(error)) {
      return error;
    }
    throw error;
  }
}

/**
 * A malformed manifest entry (spec 35 § Errors) is `CONNECTION_INVALID`, not a
 * generic validation failure: the issues under the root `connections` map.
 */
function manifestErrorOf(
  issues: ReadonlyArray<{
    readonly path: ReadonlyArray<PropertyKey>;
    readonly message: string;
  }>,
): NoeticConfigError | undefined {
  const manifest = issues.filter((issue) => issue.path[0] === 'connections');
  if (manifest.length === 0) {
    return undefined;
  }
  const detail = manifest
    .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
    .join('; ');
  return new NoeticConfigError({
    code: 'CONNECTION_INVALID',
    message: `The document's connections map is malformed: ${detail}`,
    hint: 'Each entry is { "profile": "<profile>@<range>", "extensions"?, "from"?, "fresh"?, "setup"? } or { "events": [...] }, with "mcp": { ... } for an inline server, or {} for a server with no profile.',
  });
}

/** `^<major>` of `version`, or undefined when it is not a version. */
function caretRange(version: string | undefined): string | undefined {
  const major = version?.split('.')[0];
  return major && /^\d+$/.test(major) ? `^${major}` : undefined;
}

/** `json` with each manifest entry's bare `"profile": "<name>"` given the range its connection serves. */
function withProfileRanges(json: unknown, ranges: ProfileVersions): unknown {
  if (!isRecord(json) || !isRecord(json.connections)) {
    return json;
  }
  const connections: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(json.connections)) {
    connections[name] = withProfileRange(name, entry, ranges);
  }
  return {
    ...json,
    connections,
  };
}

function withProfileRange(name: string, entry: unknown, ranges: ProfileVersions): unknown {
  if (!isRecord(entry) || typeof entry.profile !== 'string' || entry.profile.includes('@')) {
    return entry;
  }
  const target = typeof entry.from === 'string' ? entry.from : name;
  const range = caretRange(ranges.get(target)?.[entry.profile]);
  return range
    ? {
        ...entry,
        profile: `${entry.profile}@${range}`,
      }
    : entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

//#endregion
