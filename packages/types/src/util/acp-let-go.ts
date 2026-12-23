/** Aborts that end a host's hold on a running agent without ending the agent's work. */

/** Why a host lets go of an agent: its turn goes on, on another host or a later attempt. */
const LET_GO_REASONS: ReadonlySet<unknown> = new Set([
  'turn_cut',
  'acp_link_lost',
]);

/**
 * Whether an abort for `reason` means "let go of the agent" rather than "stop
 * it": the host lost its lease, its turn was cut to be resumed, or its link
 * dropped. The next host reattaches to the agent, so only the step that owns
 * the connection may stop it, once it knows that nobody can.
 *
 * @public
 */
export function letsGoOfAgent(reason: unknown): boolean {
  return (
    LET_GO_REASONS.has(reason) || (typeof reason === 'string' && reason.startsWith('lease_lost: '))
  );
}
