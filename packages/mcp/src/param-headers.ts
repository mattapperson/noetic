/**
 * Custom headers from arguments (2026-07-28 Streamable HTTP § Custom Headers
 * from Tool Parameters): a property a server marks `x-mcp-header` is sent as
 * an `Mcp-Param-<Name>` header too, so a proxy can route on it. Tools and
 * event types carry the mark the same way. One that breaks the rules makes the
 * whole tool or event type invalid, and the client must leave it out.
 */

//#region Types

interface MarkedProperty {
  readonly path: ReadonlyArray<string>;
  readonly header: string;
}

//#endregion

//#region Constants

const MARK = 'x-mcp-header';
const PREFIX = 'Mcp-Param-';

/** RFC 9110 `token`. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const MARKABLE_TYPES: ReadonlySet<unknown> = new Set([
  'string',
  'integer',
  'boolean',
]);

/** Printable ASCII with no blank at either end. */
const PLAIN = /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/;
const SENTINEL = /^=\?base64\?.*\?=$/;

//#endregion

//#region Helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a mark sits anywhere under `value`: a schema keyword that is not a `properties` chain. */
function hasMark(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasMark);
  }
  return isRecord(value) && (MARK in value || Object.values(value).some(hasMark));
}

/** Keywords whose value is data and not a schema, so a key spelled like the mark in them is not one. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set([
  'default',
  'const',
  'enum',
  'examples',
]);

/** The marked properties of a schema, or `undefined` when one breaks the rules. */
function markedProperties(
  schema: unknown,
  path: ReadonlyArray<string> = [],
): MarkedProperty[] | undefined {
  if (!isRecord(schema)) {
    return [];
  }
  const found: MarkedProperty[] = [];
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === MARK) {
      const valid =
        path.length > 0 &&
        typeof value === 'string' &&
        TOKEN.test(value) &&
        MARKABLE_TYPES.has(schema.type);
      if (!valid) {
        return undefined;
      }
      found.push({
        path,
        header: value,
      });
      continue;
    }
    if (keyword !== 'properties') {
      if (!DATA_KEYWORDS.has(keyword) && hasMark(value)) {
        return undefined;
      }
      continue;
    }
    for (const [name, child] of Object.entries(isRecord(value) ? value : {})) {
      const inner = markedProperties(child, [
        ...path,
        name,
      ]);
      if (inner === undefined) {
        return undefined;
      }
      found.push(...inner);
    }
  }
  const names = new Set(found.map((property) => property.header.toLowerCase()));
  return names.size === found.length ? found : undefined;
}

function valueAt(root: unknown, path: ReadonlyArray<string>): unknown {
  return path.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), root);
}

function headerText(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return String(value);
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function encode(text: string): string {
  if (PLAIN.test(text) && !SENTINEL.test(text)) {
    return text;
  }
  const bytes = new TextEncoder().encode(text);
  return `=?base64?${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))}?=`;
}

//#endregion

//#region Public API

/** Whether a client may use a tool or event type with this `inputSchema`. */
export function hasValidParamHeaders(inputSchema: unknown): boolean {
  return markedProperties(inputSchema) !== undefined;
}

/** The `Mcp-Param-*` headers of a request, from what `inputSchema` marks and the arguments sent. */
export function paramHeaders(inputSchema: unknown, args: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { path, header } of markedProperties(inputSchema) ?? []) {
    const text = headerText(valueAt(args, path));
    if (text !== undefined) {
      headers[`${PREFIX}${header}`] = encode(text);
    }
  }
  return headers;
}

//#endregion
