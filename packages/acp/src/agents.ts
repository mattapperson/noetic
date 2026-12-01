/**
 * Presets for the coding agents that speak ACP today.
 *
 * A preset is only a launch recipe: which binary to run and with which flags.
 * There is no vendor SDK, no optional peer dependency, and no per-agent
 * protocol code — that is the whole point of standardising on ACP. Any agent
 * not listed here works through {@link customAcpAgent}.
 *
 * A preset starts nothing itself: its command runs through a subprocess
 * adapter, so this module imports no `node:*`.
 */

import type { AcpAgent, AcpTransportFactory } from '@noetic-tools/types';
import type { InstructionsMeta } from './connection';
import { defineAcpAgent } from './define';
import type { AcpToolWiring } from './tool-bridge';
import { antigravityToolId, claudeToolId, codexToolId } from './tool-ids';
import {
  antigravityToolWiring,
  claudeToolWiring,
  codexToolWiring,
  geminiToolWiring,
  opencodeToolWiring,
  piToolWiring,
  sessionToolWiring,
} from './tool-wiring';
import type { TurnUsageOf } from './turn-usage';
import { codexTurnUsage, turnUsage } from './turn-usage';

/** @public How to launch an agent as a process. */
export interface AcpProcessSpec {
  command: string;
  args?: ReadonlyArray<string>;
  env?: Record<string, string | undefined>;
}

/**
 * The `pi-acp` the `pi()` preset runs. 0.0.34 waits for an `agent_settled`
 * event `@mariozechner/pi-coding-agent` 0.73.1 never sends, so every prompt
 * hangs; 0.0.32 works with it. pi 1.x (`@earendil-works/pi-coding-agent`) is
 * untested.
 */
const PI_ACP_VERSION = '0.0.32';

/**
 * The command each preset starts, by agent id. A remote runner started with
 * `--agent <id>` starts only that command.
 * @public
 */
export const PRESET_COMMANDS = {
  antigravity: {
    command: 'agy',
    args: [
      'acp',
    ],
  },
  'claude-code': {
    command: 'npx',
    args: [
      '-y',
      '@agentclientprotocol/claude-agent-acp',
    ],
  },
  codex: {
    command: 'npx',
    args: [
      '-y',
      '@agentclientprotocol/codex-acp',
    ],
  },
  gemini: {
    command: 'gemini',
    args: [
      '--experimental-acp',
    ],
  },
  opencode: {
    command: 'opencode',
    args: [
      'acp',
    ],
  },
  pi: {
    command: 'npx',
    args: [
      '-y',
      `pi-acp@${PI_ACP_VERSION}`,
    ],
  },
} as const satisfies Record<string, AcpProcessSpec>;

/**
 * The environment names each preset's tool settings set on its agent. A
 * remote runner started with `--agent <id>` lets a host set these for that
 * preset's command, and no others.
 * @public
 */
export const PRESET_ENV = {
  antigravity: [],
  'claude-code': [
    'MCP_TOOL_TIMEOUT',
    'MAX_MCP_OUTPUT_TOKENS',
  ],
  codex: [
    'CODEX_CONFIG',
  ],
  gemini: [
    'GEMINI_CLI_TRUST_WORKSPACE',
  ],
  opencode: [
    'OPENCODE_CONFIG_CONTENT',
  ],
  pi: [
    'PI_ACP_PI_COMMAND',
    'NOETIC_PI_COMMAND',
    'NOETIC_TOOLS_URL',
    'NOETIC_TOOLS_HEADERS',
  ],
} as const satisfies Record<keyof typeof PRESET_COMMANDS, ReadonlyArray<string>>;

//#region Shared options

/** @public Options common to every process-backed preset. */
export interface AcpPresetOptions {
  /** Override the executable (e.g. a locally built binary). */
  command?: string;
  /** Extra arguments appended after the preset's own. */
  args?: ReadonlyArray<string>;
  /** Environment overrides for the agent process — API keys, feature flags. */
  env?: Record<string, string | undefined>;
  /**
   * Where the agent runs — a remote runner, a sandbox: the name of one of the
   * harness's `environment.subprocess` adapters. The preset's command runs
   * there, with its tool settings. A step's own `subprocess` name comes
   * first. Without either the agent runs through the harness's default. The
   * adapter it lands on must have `open`.
   */
  subprocess?: string;
  /** Attach to an agent this package does not start, in place of the preset's command. */
  transport?: AcpTransportFactory;
  /**
   * The agent's own session options, sent as `_meta` on every session it opens
   * (Claude Code's `{ claudeCode: { options } }`).
   */
  sessionMeta?: Readonly<Record<string, unknown>>;
  /**
   * How a turn's tokens are read from the agent's answer, in place of the
   * preset's own reader; `false` charges no turn. The presets read each
   * turn's own figures, as the bridge versions they were checked against
   * report them; a bridge that reports the session's running total instead
   * needs `false` or a reader of its own.
   */
  usageOf?: TurnUsageOf | false;
}

function preset({
  agentId,
  base,
  opts = {},
  wiring,
  instructionsMeta,
  toolIdOf,
  usageOf,
  assumeHttpMcp,
}: {
  agentId: string;
  base: AcpProcessSpec;
  opts?: AcpPresetOptions;
  wiring: AcpToolWiring;
  instructionsMeta?: InstructionsMeta;
  toolIdOf?: AcpAgent['toolIdOf'];
  usageOf?: TurnUsageOf;
  assumeHttpMcp?: boolean;
}): AcpAgent {
  const spec: AcpProcessSpec = {
    command: opts.command ?? base.command,
    args: [
      ...(base.args ?? []),
      ...(opts.args ?? []),
    ],
    env: {
      ...base.env,
      ...opts.env,
    },
  };
  return defineAcpAgent({
    agentId,
    ...(opts.transport
      ? {
          transport: opts.transport,
        }
      : {
          command: {
            command: spec.command,
            args: spec.args,
          },
          subprocess: opts.subprocess,
        }),
    env: spec.env,
    tools: wiring,
    instructionsMeta,
    sessionMeta: opts.sessionMeta,
    toolIdOf,
    usageOf: opts.usageOf === false ? undefined : (opts.usageOf ?? usageOf),
    assumeHttpMcp,
  });
}

//#endregion

/**
 * claude-agent-acp's own system prompt extension, read by bridges that predate
 * `sessionCapabilities.systemPrompt`: appended to Claude Code's own prompt.
 */
const claudeInstructionsMeta: InstructionsMeta = (instructions) => ({
  systemPrompt: {
    append: instructions,
  },
});

/**
 * Antigravity (`agy acp`)'s own system prompt extension, advertised under
 * `_meta.antigravity.systemPrompt.append` rather than
 * `sessionCapabilities.systemPrompt`.
 */
const antigravityInstructionsMeta: InstructionsMeta = (instructions) => ({
  antigravity: {
    systemPrompt: {
      append: instructions,
    },
  },
});

//#region Presets

/**
 * Google Antigravity CLI (`agy acp`).
 *
 * Initial support includes temporary workarounds for `agy acp` v1.5.20 that
 * will be removed once fixed upstream:
 * - `assumeHttpMcp: true` — `agy acp` supports HTTP MCP servers in
 *   `session/new` but omits `mcpCapabilities.http` in `initialize`
 *   (`google-antigravity/antigravity-cli#1604`).
 * - {@link antigravityToolId} and {@link antigravityBridgedPermission} read the
 *   non-standard top-level `toolCall.name` field until Antigravity exposes
 *   tool/MCP identity in `toolCall._meta`.
 * - Bridged tool `callId` correlation falls back to matching the
 *   `Run mcp_<server>_<tool>` title until `agy acp` passes `toolCallId` in MCP
 *   `tools/call` `_meta`.
 * - MCP call timeouts and output-size limits cannot yet be lifted at launch
 *   (`google-antigravity/antigravity-cli#1929`).
 * @public
 */
export function antigravity(opts: AcpPresetOptions = {}): AcpAgent {
  return preset({
    agentId: 'antigravity',
    base: PRESET_COMMANDS.antigravity,
    opts,
    wiring: antigravityToolWiring,
    instructionsMeta: antigravityInstructionsMeta,
    toolIdOf: antigravityToolId,
    usageOf: turnUsage,
    assumeHttpMcp: true,
  });
}

/**
 * Claude Code via `@agentclientprotocol/claude-agent-acp`, the ACP bridge over
 * the Claude Agent SDK.
 * @public
 */
export function claudeCode(opts: AcpPresetOptions = {}): AcpAgent {
  return preset({
    agentId: 'claude-code',
    base: PRESET_COMMANDS['claude-code'],
    opts,
    wiring: claudeToolWiring,
    instructionsMeta: claudeInstructionsMeta,
    toolIdOf: claudeToolId,
    usageOf: turnUsage,
  });
}

/**
 * OpenAI Codex via `@agentclientprotocol/codex-acp`.
 * @public
 */
export function codex(opts: AcpPresetOptions = {}): AcpAgent {
  return preset({
    agentId: 'codex',
    base: PRESET_COMMANDS.codex,
    opts,
    wiring: codexToolWiring,
    toolIdOf: codexToolId,
    usageOf: codexTurnUsage,
  });
}

/** @public Options for {@link gemini}. */
export interface GeminiOptions extends AcpPresetOptions {
  /**
   * Trust the session's folder for this process (`GEMINI_CLI_TRUST_WORKSPACE`).
   * Gemini starts no MCP server, so serves no Noetic tools, in a folder it does
   * not trust, and it has no way to trust one server alone: trusting the
   * folder also loads its own `.gemini/settings.json` (MCP servers, hooks,
   * tool commands), `GEMINI.md`, and `.env`. A step that gives the agent
   * tools without it fails with `ACP_AGENT_CANNOT_TAKE_TOOLS` before the agent
   * starts. Leave it off for a repository you did not write.
   */
  trustWorkspace?: boolean;
}

/**
 * Gemini CLI, which speaks ACP natively behind its experimental flag.
 * @public
 */
export function gemini(opts: GeminiOptions = {}): AcpAgent {
  const { trustWorkspace, ...rest } = opts;
  const agent = preset({
    agentId: 'gemini',
    base: trustWorkspace
      ? {
          ...PRESET_COMMANDS.gemini,
          env: {
            GEMINI_CLI_TRUST_WORKSPACE: 'true',
          },
        }
      : PRESET_COMMANDS.gemini,
    opts: rest,
    wiring: geminiToolWiring,
  });
  const trusted = trustWorkspace || rest.env?.GEMINI_CLI_TRUST_WORKSPACE === 'true';
  // An attached agent already refuses tools, for the transport's reason.
  if (trusted || agent.refusesTools) {
    return agent;
  }
  return {
    ...agent,
    refusesTools: UNTRUSTED_GEMINI,
  };
}

/**
 * Gemini would start without the bridge and serve the step none of its tools,
 * where `callModel` would offer them all.
 */
const UNTRUSTED_GEMINI = {
  code: 'ACP_AGENT_CANNOT_TAKE_TOOLS',
  reason:
    'Gemini CLI starts no MCP server, the tool bridge included, in a folder it does not trust, so the agent would run with none of the tools.',
  hint: "Pass `gemini({ trustWorkspace: true })` to trust the session's folder for the agent process. That also loads the folder's own `.gemini/settings.json`, `GEMINI.md` and `.env`, so do it only for a repository you wrote; otherwise leave `tools` off the step.",
} as const;

/**
 * opencode, which speaks ACP natively via its `opencode acp` command.
 * @public
 */
export function opencode(opts: AcpPresetOptions = {}): AcpAgent {
  return preset({
    agentId: 'opencode',
    base: PRESET_COMMANDS.opencode,
    opts,
    wiring: opencodeToolWiring,
  });
}

/**
 * The pi coding agent, reached through the community `pi-acp` adapter — the
 * same adapter Zed's agent registry points at. pi itself has no native ACP
 * mode yet, so this preset depends on a third-party bridge; if it misbehaves,
 * the issue belongs there rather than in pi or here. `pi-acp` drops the MCP
 * servers it is given, so Noetic tools reach pi as native pi tools through
 * the `pi-noetic-tools` extension (see {@link piToolWiring}). The preset pins
 * `pi-acp@0.0.32`, the newest that works with pi 0.73
 * (`@mariozechner/pi-coding-agent`); pass `command`/`args` to run another.
 * @public
 */
export function pi(opts: AcpPresetOptions = {}): AcpAgent {
  return preset({
    agentId: 'pi',
    base: PRESET_COMMANDS.pi,
    opts,
    wiring: piToolWiring,
  });
}

/**
 * Any other ACP-speaking agent. Because the protocol is uniform, this is a
 * first-class way to use an agent — not a fallback.
 * @public
 */
export function customAcpAgent(opts: {
  agentId: string;
  command?: string;
  args?: ReadonlyArray<string>;
  env?: Record<string, string | undefined>;
  /** See {@link AcpPresetOptions.subprocess}. */
  subprocess?: string;
  /** See {@link AcpPresetOptions.transport}. */
  transport?: AcpTransportFactory;
}): AcpAgent {
  if (!opts.transport && !opts.command) {
    throw new TypeError(
      `customAcpAgent(${JSON.stringify(opts.agentId)}) requires either a 'command' to spawn or a 'transport'.`,
    );
  }
  return preset({
    agentId: opts.agentId,
    base: {
      command: opts.command ?? '',
      args: opts.args,
      env: opts.env,
    },
    opts: {
      subprocess: opts.subprocess,
      transport: opts.transport,
    },
    wiring: sessionToolWiring,
  });
}

//#endregion
