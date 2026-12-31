## @noetic-tools/acp-v2.0.0-next.26 (2026-12-31)

* feat(acp)!: serve tools to agents over MCP 2026-07-28 only (#233) ([9faed15](https://github.com/mattapperson/noetic/commit/9faed15)), closes [#233](https://github.com/mattapperson/noetic/issues/233)

### BREAKING CHANGE

* an agent whose MCP client does not speak MCP 2026-07-28
gets no Noetic tools. An agent an older host left running is refused
too: finish or stop it before upgrading. Run the same release on a
remote runner as on its host.

Signed-off-by: Matt Apperson <me@mattapperson.com>

## @noetic-tools/acp-v2.0.0-next.25 (2026-12-31)

* fix(acp): confirm that an agent stopped on a busy computer (#231) ([009c483](https://github.com/mattapperson/noetic/commit/009c483)), closes [#231](https://github.com/mattapperson/noetic/issues/231)

## @noetic-tools/acp-v2.0.0-next.24 (2026-12-29)

* feat: fix 7 upstream types, mcp, acp, and core gaps for noetic-spec (#228) ([6031694](https://github.com/mattapperson/noetic/commit/6031694)), closes [#228](https://github.com/mattapperson/noetic/issues/228)

## @noetic-tools/acp-v2.0.0-next.23 (2026-12-27)

* feat: persist ACP keeper handles before launch and guard interrupted connection calls (#226) ([8aecc1c](https://github.com/mattapperson/noetic/commit/8aecc1c)), closes [#226](https://github.com/mattapperson/noetic/issues/226) [#223](https://github.com/mattapperson/noetic/issues/223) [#225](https://github.com/mattapperson/noetic/issues/225) [#224](https://github.com/mattapperson/noetic/issues/224)

## @noetic-tools/acp-v2.0.0-next.22 (2026-12-26)

* feat(core)!: keep messages in order and make each action once (#220) ([9b3c901](https://github.com/mattapperson/noetic/commit/9b3c901)), closes [#220](https://github.com/mattapperson/noetic/issues/220)

### BREAKING CHANGE

* `interrupt` stops only the turn that was there when it was sent. An action that may
have taken place before a crash asks a person (`outcome` question, or `turn_stuck`) instead of being
sent again. Hold ids and step names in storage changed: let open turns finish before you upgrade,
update all hosts together, and send `questionId` with each decision. `execute('')` rejects. chat-sdk's
`ApprovalRequest.requestId` names the question. `runTurn` on Cloudflare needs a harness with durable
storage.

Signed-off-by: Matt Apperson <mattapperson@Matts-iMac.local>
Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>

## @noetic-tools/acp-v2.0.0-next.21 (2026-12-23)

* feat(core): add paths to an open graph while it runs (#219) ([fe414c4](https://github.com/mattapperson/noetic/commit/fe414c4)), closes [#219](https://github.com/mattapperson/noetic/issues/219)

## @noetic-tools/acp-v2.0.0-next.20 (2026-12-23)

* fix(acp): give up a session whose aborted turn left a steer unanswered (#217) ([5fde1f1](https://github.com/mattapperson/noetic/commit/5fde1f1)), closes [#217](https://github.com/mattapperson/noetic/issues/217)

## @noetic-tools/acp-v2.0.0-next.19 (2026-12-23)

* fix: keep ACP agents with the right host and turn, and stop abandoned ones (#216) ([6a4a216](https://github.com/mattapperson/noetic/commit/6a4a216)), closes [#216](https://github.com/mattapperson/noetic/issues/216) [#215](https://github.com/mattapperson/noetic/issues/215) [#211](https://github.com/mattapperson/noetic/issues/211)

## @noetic-tools/acp-v2.0.0-next.18 (2026-12-22)

* feat: send a message into a running ACP step (#213) ([ec2e2d6](https://github.com/mattapperson/noetic/commit/ec2e2d6)), closes [#213](https://github.com/mattapperson/noetic/issues/213) [#211](https://github.com/mattapperson/noetic/issues/211)
* feat: steer a running ACP turn (#211) ([31db9d7](https://github.com/mattapperson/noetic/commit/31db9d7)), closes [#211](https://github.com/mattapperson/noetic/issues/211)

## @noetic-tools/acp-v2.0.0-next.17 (2026-12-22)

* fix: keep kept ACP sessions, redelivered messages and left-behind agents right after an abort or cra ([ab907f7](https://github.com/mattapperson/noetic/commit/ab907f7)), closes [#215](https://github.com/mattapperson/noetic/issues/215) [#211](https://github.com/mattapperson/noetic/issues/211) [#213](https://github.com/mattapperson/noetic/issues/213) [#211](https://github.com/mattapperson/noetic/issues/211) [#213](https://github.com/mattapperson/noetic/issues/213)

## @noetic-tools/acp-v2.0.0-next.16 (2026-12-22)

* feat(acp): let a single-file host run as its own keeper (#207) ([35e517e](https://github.com/mattapperson/noetic/commit/35e517e)), closes [#207](https://github.com/mattapperson/noetic/issues/207)
* feat(core): report reasoning tokens in usage (#206) ([e98c663](https://github.com/mattapperson/noetic/commit/e98c663)), closes [#206](https://github.com/mattapperson/noetic/issues/206)

## @noetic-tools/acp-v2.0.0-next.15 (2026-12-22)

* feat: audio input parts (#205) ([b08b89c](https://github.com/mattapperson/noetic/commit/b08b89c)), closes [#205](https://github.com/mattapperson/noetic/issues/205)

## @noetic-tools/acp-v2.0.0-next.14 (2026-12-12)

* feat(core): track job-owned activity through harness subprocess adapters (#195) ([6b4e14d](https://github.com/mattapperson/noetic/commit/6b4e14d)), closes [#195](https://github.com/mattapperson/noetic/issues/195) [hi#fan-out](https://github.com/hi/issues/fan-out)

## @noetic-tools/acp-v2.0.0-next.13 (2026-12-01)

* feat(acp): add initial Antigravity (agy acp) preset (#189) ([5c1255d](https://github.com/mattapperson/noetic/commit/5c1255d)), closes [#189](https://github.com/mattapperson/noetic/issues/189)

## @noetic-tools/acp-v2.0.0-next.12 (2026-11-27)

* Recover interrupted durable workflows (#186) ([5aba218](https://github.com/mattapperson/noetic/commit/5aba218)), closes [#186](https://github.com/mattapperson/noetic/issues/186)

## @noetic-tools/acp-v2.0.0-next.11 (2026-11-27)

* feat: say in a JSON workflow document everything a TypeScript workflow can (#185) ([d448249](https://github.com/mattapperson/noetic/commit/d448249)), closes [#185](https://github.com/mattapperson/noetic/issues/185) [#184](https://github.com/mattapperson/noetic/issues/184) [#182](https://github.com/mattapperson/noetic/issues/182) [#184](https://github.com/mattapperson/noetic/issues/184) [#184](https://github.com/mattapperson/noetic/issues/184)

## @noetic-tools/acp-v2.0.0-next.10 (2026-11-26)

* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)

## @noetic-tools/acp-v2.0.0-next.9 (2026-11-26)

* Read Codex quota usage from ACP prompt replies (#176) ([68084b9](https://github.com/mattapperson/noetic/commit/68084b9)), closes [#176](https://github.com/mattapperson/noetic/issues/176)

## @noetic-tools/acp-v2.0.0-next.8 (2026-11-26)

* feat(acp): tell localMachine's wrap the variables the agent sets (#175) ([928c91f](https://github.com/mattapperson/noetic/commit/928c91f)), closes [#175](https://github.com/mattapperson/noetic/issues/175)

## @noetic-tools/acp-v2.0.0-next.7 (2026-11-26)

* feat(acp): what a host that starts its own agents reads from noetic (#174) ([e21dfed](https://github.com/mattapperson/noetic/commit/e21dfed)), closes [#174](https://github.com/mattapperson/noetic/issues/174) [#171](https://github.com/mattapperson/noetic/issues/171)

## @noetic-tools/acp-v2.0.0-next.6 (2026-11-26)

* feat: an agent's tool calls, plans and settings reach the host in one vocabulary (#172) ([cf712bf](https://github.com/mattapperson/noetic/commit/cf712bf)), closes [#172](https://github.com/mattapperson/noetic/issues/172) [#170](https://github.com/mattapperson/noetic/issues/170)

## @noetic-tools/acp-v2.0.0-next.5 (2026-11-25)

* feat: an agent step's turn reaches the host as a model call's does (#171) ([196b1e1](https://github.com/mattapperson/noetic/commit/196b1e1)), closes [#171](https://github.com/mattapperson/noetic/issues/171) [#169](https://github.com/mattapperson/noetic/issues/169)

## @noetic-tools/acp-v2.0.0-next.4 (2026-11-25)

* feat: an agent step's subagents are nested agents on the ordinary event stream (#170) ([31dd1b9](https://github.com/mattapperson/noetic/commit/31dd1b9)), closes [#170](https://github.com/mattapperson/noetic/issues/170) [#169](https://github.com/mattapperson/noetic/issues/169)

## @noetic-tools/acp-v2.0.0-next.3 (2026-11-25)

* feat: an agent step meets the host only through generic concepts (instructions, held questions, Noet ([858cdca](https://github.com/mattapperson/noetic/commit/858cdca)), closes [#169](https://github.com/mattapperson/noetic/issues/169)

### BREAKING CHANGE

* An ACP step's host-facing surface is generic.
`instructions` replaces `systemPrompt`, vendor `_meta` moves to the
adapter (`sessionMeta`), and the step options `onElicitation` /
`onSubagentUpdate` are gone: an agent's questions are held calls with
`reason: 'question'` (MCP `input_required` too), offered by default.
`HeldCall.reason` gains `'question'`. ACP steps throw
`NoeticConfigError` `AGENT_CAPABILITY_MISSING` or `NoeticError`
`step_failed`, never `AcpCapabilityError` / `AcpConnectError`.
`AcpAgentConnection` requires `fingerprintFor`;
`AcpBoundElicitationHandler` takes `AcpElicitationInfo`;
`AcpConnectError` has `gone`. A resume or reattach starts over only when
the agent is confirmed gone; any other failure fails the step.

Signed-off-by: Matt <me@mattapperson.com>

## @noetic-tools/acp-v2.0.0-next.2 (2026-11-25)

* feat(acp): native host support for #96–#100, agents that outlive their host, and reattach (#167) ([3953c32](https://github.com/mattapperson/noetic/commit/3953c32)), closes [#100](https://github.com/mattapperson/noetic/issues/100) [#167](https://github.com/mattapperson/noetic/issues/167) [#156](https://github.com/mattapperson/noetic/issues/156)

## @noetic-tools/acp-v2.0.0-next.1 (2026-11-25)

* fix: an approval never times out unless a timeout is set ([b4c762d](https://github.com/mattapperson/noetic/commit/b4c762d))
* fix(core): a decision that cannot be taken is refused, not half applied ([7d07818](https://github.com/mattapperson/noetic/commit/7d07818))
* feat: one approval seam for every path that asks a person ([f2979cc](https://github.com/mattapperson/noetic/commit/f2979cc))

### BREAKING CHANGE

* a step's call to a connection operation that needs
approval, on a harness with no approveToolCall, is held instead of
denied. A coding agent's permission request that nothing settles, on a
step whose policy names no default, is held instead of denied; name
`default: 'deny'` to keep the old behavior.

Specs 08, 12, 23, 27, 29, 31 and 35, the matching docs, and the
agent-builder skill are updated.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>

## @noetic-tools/acp-v1.4.0 (2026-11-04)

* feat: one way to attach MCP servers, served to every agent (#156) ([2195f69](https://github.com/mattapperson/noetic/commit/2195f69)), closes [#156](https://github.com/mattapperson/noetic/issues/156)

## @noetic-tools/acp-v1.3.1 (2026-10-30)

* ci: publish prereleases from next to the next dist-tag (#152) ([0b247bc](https://github.com/mattapperson/noetic/commit/0b247bc)), closes [#152](https://github.com/mattapperson/noetic/issues/152)

## @noetic-tools/acp-v1.3.1-next.2 (2026-10-30)

* fix: close the harness review gaps and pass the structural gate ([a8d710b](https://github.com/mattapperson/noetic/commit/a8d710b))

## @noetic-tools/acp-v1.3.1-next.1 (2026-10-29)

* ci: publish prereleases from next to the next dist-tag ([5c9f714](https://github.com/mattapperson/noetic/commit/5c9f714))

## @noetic-tools/acp-v1.3.0 (2026-10-27)

* feat(core): resolve graceful stops with a drain report that carries each call's cost ([1250357](https://github.com/mattapperson/noetic/commit/1250357)), closes [#148](https://github.com/mattapperson/noetic/issues/148)

## @noetic-tools/acp-v1.2.0 (2026-10-24)

* feat(core): release fixes for issues #110–#117 (#118) ([529c45d](https://github.com/mattapperson/noetic/commit/529c45d)), closes [#117](https://github.com/mattapperson/noetic/issues/117) [#118](https://github.com/mattapperson/noetic/issues/118) [#110](https://github.com/mattapperson/noetic/issues/110) [#112](https://github.com/mattapperson/noetic/issues/112) [#115](https://github.com/mattapperson/noetic/issues/115) [#110](https://github.com/mattapperson/noetic/issues/110) [#115](https://github.com/mattapperson/noetic/issues/115) [#114](https://github.com/mattapperson/noetic/issues/114) [#111](https://github.com/mattapperson/noetic/issues/111) [#111](https://github.com/mattapperson/noetic/issues/111) [#112](https://github.com/mattapperson/noetic/issues/112) [#113](https://github.com/mattapperson/noetic/issues/113) [#116](https://github.com/mattapperson/noetic/issues/116) [#110](https://github.com/mattapperson/noetic/issues/110) [#114](https://github.com/mattapperson/noetic/issues/114) [#115](https://github.com/mattapperson/noetic/issues/115) [#117](https://github.com/mattapperson/noetic/issues/117) [#110](https://github.com/mattapperson/noetic/issues/110)

## @noetic-tools/acp-v1.1.1 (2026-08-19)

* fix(acp): green CI on main — kiira subpath mapping and complexity refactors ([dd3c4e1](https://github.com/mattapperson/noetic/commit/dd3c4e1))

## @noetic-tools/acp-v1.1.0 (2026-08-19)

* feat(acp): serve a harness as an ACP agent ([68bdc20](https://github.com/mattapperson/noetic/commit/68bdc20))

## @noetic-tools/acp-v1.0.0 (2026-08-14)

* feat!: replace the sub-harness system with an Agent Client Protocol client (#89) ([eb4710d](https://github.com/mattapperson/noetic/commit/eb4710d)), closes [#89](https://github.com/mattapperson/noetic/issues/89)
