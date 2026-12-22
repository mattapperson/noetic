/**
 * The MCP Apps extension (`io.modelcontextprotocol/ui`): what a tool and a
 * `ui://` resource say about a server's own interface, in their `_meta.ui`.
 * A malformed part is dropped, so it never costs a server its tool. Rendering
 * an app, and the bridge to its frame, are the host's.
 */

import type { ConnectionOperationUi } from '@noetic-tools/types';
import { z } from 'zod';

//#region Constants

/** @public The MCP `extensions` capability key of MCP Apps. */
export const UI_EXTENSION = 'io.modelcontextprotocol/ui';

/** @public The MIME type of an MCP App's HTML resource. */
export const UI_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

const UI_SCHEME = 'ui://';

//#endregion

//#region Schemas

const DomainsSchema = z
  .array(z.unknown())
  .transform((items) => items.filter((item): item is string => typeof item === 'string'))
  .optional()
  .catch(undefined);

const PermissionSchema = z.record(z.string(), z.unknown()).optional().catch(undefined);

/** A `ui://` resource's `_meta.ui`: what its frame asks the host for. Keys it does not know are kept. */
export const McpUiMetaSchema = z.looseObject({
  /** Origins to add to the frame's content security policy. */
  csp: z
    .looseObject({
      connectDomains: DomainsSchema,
      resourceDomains: DomainsSchema,
      frameDomains: DomainsSchema,
      baseUriDomains: DomainsSchema,
    })
    .optional()
    .catch(undefined),
  /** Browser features the frame asks for; present means asked. */
  permissions: z
    .looseObject({
      camera: PermissionSchema,
      microphone: PermissionSchema,
      geolocation: PermissionSchema,
      clipboardWrite: PermissionSchema,
    })
    .optional()
    .catch(undefined),
  /** A dedicated origin for the frame. */
  domain: z.string().optional().catch(undefined),
  prefersBorder: z.boolean().optional().catch(undefined),
});

/** @public A `ui://` resource's `_meta.ui`. */
export type McpUiMeta = z.infer<typeof McpUiMetaSchema>;

/** The `_meta` of a resource and of its contents. */
export const ResourceMetaSchema = z
  .looseObject({
    ui: McpUiMetaSchema.optional().catch(undefined),
  })
  .optional()
  .catch(undefined);

const UiUriSchema = z.string().refine(isUiUri).optional().catch(undefined);

const VisibilitySchema = z
  .array(z.unknown())
  .transform((items) => [
    ...new Set(items.filter((item) => item === 'model' || item === 'app')),
  ])
  .optional()
  .catch(undefined);

/** A tool's `_meta`. */
export const ToolMetaSchema = z
  .looseObject({
    ui: z
      .object({
        resourceUri: UiUriSchema,
        visibility: VisibilitySchema,
      })
      .optional()
      .catch(undefined),
    /** Where the extension's first drafts put `ui.resourceUri`. */
    'ui/resourceUri': UiUriSchema,
  })
  .optional()
  .catch(undefined);

//#endregion

//#region Public API

/** Whether `uri` names an MCP App resource. */
export function isUiUri(uri: string): boolean {
  return uri.startsWith(UI_SCHEME) && uri.length > UI_SCHEME.length && !/\s/.test(uri);
}

/** A tool's UI, as `ConnectionOperationInfo.ui`; absent when it has none. */
export function toolUi(tool: { readonly _meta?: z.infer<typeof ToolMetaSchema> }): {
  readonly ui?: ConnectionOperationUi;
} {
  const resourceUri = tool._meta?.ui?.resourceUri ?? tool._meta?.['ui/resourceUri'];
  const visibility = tool._meta?.ui?.visibility;
  if (resourceUri === undefined && visibility === undefined) {
    return {};
  }
  return {
    ui: {
      ...(resourceUri === undefined
        ? {}
        : {
            resourceUri,
          }),
      ...(visibility === undefined
        ? {}
        : {
            visibility,
          }),
    },
  };
}

//#endregion
