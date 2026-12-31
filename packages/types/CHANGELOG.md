## @noetic-tools/types-v3.19.0-next.43 (2026-12-31)

* feat: let an app choose how a harness's model requests are sent (#232) ([26f1893](https://github.com/mattapperson/noetic/commit/26f1893)), closes [#232](https://github.com/mattapperson/noetic/issues/232)

## @noetic-tools/types-v3.19.0-next.42 (2026-12-30)

* feat(core): add open graph compaction and O(live paths) storage (#229) ([4e576d4](https://github.com/mattapperson/noetic/commit/4e576d4)), closes [#229](https://github.com/mattapperson/noetic/issues/229)

## @noetic-tools/types-v3.19.0-next.41 (2026-12-29)

* feat: fix 7 upstream types, mcp, acp, and core gaps for noetic-spec (#228) ([6031694](https://github.com/mattapperson/noetic/commit/6031694)), closes [#228](https://github.com/mattapperson/noetic/issues/228)

## @noetic-tools/types-v3.19.0-next.40 (2026-12-27)

* fix(core): tell each sender once what became of a message that hosts share (#227) ([a2b6dfa](https://github.com/mattapperson/noetic/commit/a2b6dfa)), closes [#227](https://github.com/mattapperson/noetic/issues/227)

## @noetic-tools/types-v3.19.0-next.39 (2026-12-27)

* feat: persist ACP keeper handles before launch and guard interrupted connection calls (#226) ([8aecc1c](https://github.com/mattapperson/noetic/commit/8aecc1c)), closes [#226](https://github.com/mattapperson/noetic/issues/226) [#223](https://github.com/mattapperson/noetic/issues/223) [#225](https://github.com/mattapperson/noetic/issues/225) [#224](https://github.com/mattapperson/noetic/issues/224)

## @noetic-tools/types-v3.19.0-next.38 (2026-12-26)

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

## @noetic-tools/types-v3.19.0-next.37 (2026-12-23)

* feat(core): add paths to an open graph while it runs (#219) ([fe414c4](https://github.com/mattapperson/noetic/commit/fe414c4)), closes [#219](https://github.com/mattapperson/noetic/issues/219)

## @noetic-tools/types-v3.19.0-next.36 (2026-12-23)

* fix: keep ACP agents with the right host and turn, and stop abandoned ones (#216) ([6a4a216](https://github.com/mattapperson/noetic/commit/6a4a216)), closes [#216](https://github.com/mattapperson/noetic/issues/216) [#215](https://github.com/mattapperson/noetic/issues/215) [#211](https://github.com/mattapperson/noetic/issues/211)

## @noetic-tools/types-v3.19.0-next.35 (2026-12-22)

* feat: send a message into a running ACP step (#213) ([ec2e2d6](https://github.com/mattapperson/noetic/commit/ec2e2d6)), closes [#213](https://github.com/mattapperson/noetic/issues/213) [#211](https://github.com/mattapperson/noetic/issues/211)
* feat: steer a running ACP turn (#211) ([31db9d7](https://github.com/mattapperson/noetic/commit/31db9d7)), closes [#211](https://github.com/mattapperson/noetic/issues/211)

## @noetic-tools/types-v3.19.0-next.34 (2026-12-22)

* fix: keep kept ACP sessions, redelivered messages and left-behind agents right after an abort or cra ([ab907f7](https://github.com/mattapperson/noetic/commit/ab907f7)), closes [#215](https://github.com/mattapperson/noetic/issues/215) [#211](https://github.com/mattapperson/noetic/issues/211) [#213](https://github.com/mattapperson/noetic/issues/213) [#211](https://github.com/mattapperson/noetic/issues/211) [#213](https://github.com/mattapperson/noetic/issues/213)

## @noetic-tools/types-v3.19.0-next.33 (2026-12-22)

* feat(core): keep a parallel task graph open while its failed paths wait for a decision (#212) ([612f90b](https://github.com/mattapperson/noetic/commit/612f90b)), closes [#212](https://github.com/mattapperson/noetic/issues/212) [#197](https://github.com/mattapperson/noetic/issues/197)

### BREAKING CHANGE

* what an inParallel without dependsOn records beneath
its paths is keyed by the path's id instead of its index. A durable run
in flight during the upgrade does not find what it had recorded there,
so finished steps run again, side effects included, and waits, approvals
and decisions start over. Let such runs finish before upgrading. No code
has to change.

## @noetic-tools/types-v3.19.0-next.32 (2026-12-22)

* feat(core): let a call step run a plain server's tool by its own name (#210) ([ff07f54](https://github.com/mattapperson/noetic/commit/ff07f54)), closes [#210](https://github.com/mattapperson/noetic/issues/210)
* feat(mcp): support hosts that render MCP Apps (#209) ([a578214](https://github.com/mattapperson/noetic/commit/a578214)), closes [#209](https://github.com/mattapperson/noetic/issues/209)

## @noetic-tools/types-v3.19.0-next.31 (2026-12-22)

* feat(core): name the completed ACP session before the agent starts (#208) ([7f2afbe](https://github.com/mattapperson/noetic/commit/7f2afbe)), closes [#208](https://github.com/mattapperson/noetic/issues/208)

## @noetic-tools/types-v3.19.0-next.30 (2026-12-22)

* feat(core): report reasoning tokens in usage (#206) ([e98c663](https://github.com/mattapperson/noetic/commit/e98c663)), closes [#206](https://github.com/mattapperson/noetic/issues/206)

## @noetic-tools/types-v3.19.0-next.29 (2026-12-22)

* feat: audio input parts (#205) ([b08b89c](https://github.com/mattapperson/noetic/commit/b08b89c)), closes [#205](https://github.com/mattapperson/noetic/issues/205)

## @noetic-tools/types-v3.19.0-next.28 (2026-12-22)

* refactor: clean up the code the structural gate flags (#198) ([40b2b4c](https://github.com/mattapperson/noetic/commit/40b2b4c)), closes [#198](https://github.com/mattapperson/noetic/issues/198) [#197](https://github.com/mattapperson/noetic/issues/197)
* feat: let inParallel paths depend on each other (#197) ([8f364d9](https://github.com/mattapperson/noetic/commit/8f364d9)), closes [#197](https://github.com/mattapperson/noetic/issues/197)

## @noetic-tools/types-v3.19.0-next.27 (2026-12-14)

* feat(core): start turns from connections that report no events (#196) ([0ff330b](https://github.com/mattapperson/noetic/commit/0ff330b)), closes [#196](https://github.com/mattapperson/noetic/issues/196)

## @noetic-tools/types-v3.19.0-next.26 (2026-12-12)

* feat(core): track job-owned activity through harness subprocess adapters (#195) ([6b4e14d](https://github.com/mattapperson/noetic/commit/6b4e14d)), closes [#195](https://github.com/mattapperson/noetic/issues/195) [hi#fan-out](https://github.com/hi/issues/fan-out)

## @noetic-tools/types-v3.19.0-next.25 (2026-12-04)

* feat(core): add Clairic extraction workflow step (#194) ([57acb03](https://github.com/mattapperson/noetic/commit/57acb03)), closes [#194](https://github.com/mattapperson/noetic/issues/194)

## @noetic-tools/types-v3.19.0-next.24 (2026-12-04)

* feat: support native scored decisions and workflow observations (#193) ([cd73480](https://github.com/mattapperson/noetic/commit/cd73480)), closes [#193](https://github.com/mattapperson/noetic/issues/193)

## @noetic-tools/types-v3.19.0-next.23 (2026-12-04)

* feat: add cassette replay mode (#192) ([b303d6f](https://github.com/mattapperson/noetic/commit/b303d6f)), closes [#192](https://github.com/mattapperson/noetic/issues/192)

## @noetic-tools/types-v3.19.0-next.22 (2026-12-02)

* feat: add durable named contexts and channel routes (#191) ([66a17a8](https://github.com/mattapperson/noetic/commit/66a17a8)), closes [#191](https://github.com/mattapperson/noetic/issues/191)

## @noetic-tools/types-v3.19.0-next.21 (2026-12-01)

* feat(acp): add initial Antigravity (agy acp) preset (#189) ([5c1255d](https://github.com/mattapperson/noetic/commit/5c1255d)), closes [#189](https://github.com/mattapperson/noetic/issues/189)

## @noetic-tools/types-v3.19.0-next.20 (2026-11-27)

* fix(core): recheck resumed waits and scope ACP tool replay (#188) ([c94c577](https://github.com/mattapperson/noetic/commit/c94c577)), closes [#188](https://github.com/mattapperson/noetic/issues/188) [hi#fan-out](https://github.com/hi/issues/fan-out)

## @noetic-tools/types-v3.19.0-next.19 (2026-11-27)

* feat: MCP Events extension, trigger outcomes and replay, checked triggers (#187) ([9c6a91c](https://github.com/mattapperson/noetic/commit/9c6a91c)), closes [#187](https://github.com/mattapperson/noetic/issues/187)

## @noetic-tools/types-v3.19.0-next.18 (2026-11-27)

* Recover interrupted durable workflows (#186) ([5aba218](https://github.com/mattapperson/noetic/commit/5aba218)), closes [#186](https://github.com/mattapperson/noetic/issues/186)

## @noetic-tools/types-v3.19.0-next.17 (2026-11-27)

* feat: say in a JSON workflow document everything a TypeScript workflow can (#185) ([d448249](https://github.com/mattapperson/noetic/commit/d448249)), closes [#185](https://github.com/mattapperson/noetic/issues/185) [#184](https://github.com/mattapperson/noetic/issues/184) [#182](https://github.com/mattapperson/noetic/issues/182) [#184](https://github.com/mattapperson/noetic/issues/184) [#184](https://github.com/mattapperson/noetic/issues/184)

## @noetic-tools/types-v3.19.0-next.16 (2026-11-26)

* feat(core): store a JSON workflow with each turn and resume on it (#184) ([3a8b17a](https://github.com/mattapperson/noetic/commit/3a8b17a)), closes [#184](https://github.com/mattapperson/noetic/issues/184)

## @noetic-tools/types-v3.19.0-next.15 (2026-11-26)

* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)

## @noetic-tools/types-v3.19.0-next.14 (2026-11-26)

* feat(core): stream context windows from the harness (#181) ([1695950](https://github.com/mattapperson/noetic/commit/1695950)), closes [#181](https://github.com/mattapperson/noetic/issues/181)

## @noetic-tools/types-v3.19.0-next.13 (2026-11-26)

* feat(core): retry held answers, report what still fails, take typed answers (#178) ([20f4a4b](https://github.com/mattapperson/noetic/commit/20f4a4b)), closes [#178](https://github.com/mattapperson/noetic/issues/178)

## @noetic-tools/types-v3.19.0-next.12 (2026-11-26)

* Refactor harness turns and model execution (#177) ([0f0ea34](https://github.com/mattapperson/noetic/commit/0f0ea34)), closes [#177](https://github.com/mattapperson/noetic/issues/177)

## @noetic-tools/types-v3.19.0-next.11 (2026-11-26)

* feat(acp): what a host that starts its own agents reads from noetic (#174) ([e21dfed](https://github.com/mattapperson/noetic/commit/e21dfed)), closes [#174](https://github.com/mattapperson/noetic/issues/174) [#171](https://github.com/mattapperson/noetic/issues/171)

## @noetic-tools/types-v3.19.0-next.10 (2026-11-26)

* feat: an agent's tool calls, plans and settings reach the host in one vocabulary (#172) ([cf712bf](https://github.com/mattapperson/noetic/commit/cf712bf)), closes [#172](https://github.com/mattapperson/noetic/issues/172) [#170](https://github.com/mattapperson/noetic/issues/170)

## @noetic-tools/types-v3.19.0-next.9 (2026-11-25)

* feat: support video input in user messages (#173) ([9cd2683](https://github.com/mattapperson/noetic/commit/9cd2683)), closes [#173](https://github.com/mattapperson/noetic/issues/173)

## @noetic-tools/types-v3.19.0-next.8 (2026-11-25)

* feat: an agent step's turn reaches the host as a model call's does (#171) ([196b1e1](https://github.com/mattapperson/noetic/commit/196b1e1)), closes [#171](https://github.com/mattapperson/noetic/issues/171) [#169](https://github.com/mattapperson/noetic/issues/169)

## @noetic-tools/types-v3.19.0-next.7 (2026-11-25)

* feat: an agent step's subagents are nested agents on the ordinary event stream (#170) ([31dd1b9](https://github.com/mattapperson/noetic/commit/31dd1b9)), closes [#170](https://github.com/mattapperson/noetic/issues/170) [#169](https://github.com/mattapperson/noetic/issues/169)

## @noetic-tools/types-v3.19.0-next.6 (2026-11-25)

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

## @noetic-tools/types-v3.19.0-next.5 (2026-11-25)

* feat(core): resume a stored turn without its kept steers; harness.getStoredThread (#168) ([1ea3a24](https://github.com/mattapperson/noetic/commit/1ea3a24)), closes [#168](https://github.com/mattapperson/noetic/issues/168)

## @noetic-tools/types-v3.19.0-next.4 (2026-11-25)

* feat(acp): native host support for #96–#100, agents that outlive their host, and reattach (#167) ([3953c32](https://github.com/mattapperson/noetic/commit/3953c32)), closes [#100](https://github.com/mattapperson/noetic/issues/100) [#167](https://github.com/mattapperson/noetic/issues/167) [#156](https://github.com/mattapperson/noetic/issues/156)

## @noetic-tools/types-v3.19.0-next.3 (2026-11-25)

* feat: Durable Object hosting — cut turns, turnOptions, per-turn tools, shared alarm (#166) ([2a3a0cd](https://github.com/mattapperson/noetic/commit/2a3a0cd)), closes [#166](https://github.com/mattapperson/noetic/issues/166)
* feat(core): forget a thread or an execution, and list what is stored (#163) ([b025b02](https://github.com/mattapperson/noetic/commit/b025b02)), closes [#163](https://github.com/mattapperson/noetic/issues/163)
* feat(core): onHeld, steerWhileHeld and tool_call_settled for held tool calls (#164) ([13fa817](https://github.com/mattapperson/noetic/commit/13fa817)), closes [#164](https://github.com/mattapperson/noetic/issues/164)
* fix(core): native support for spec-workspace host workarounds (#140, #142, #143, #95) (#165) ([b1f58ca](https://github.com/mattapperson/noetic/commit/b1f58ca)), closes [#140](https://github.com/mattapperson/noetic/issues/140) [#142](https://github.com/mattapperson/noetic/issues/142) [#143](https://github.com/mattapperson/noetic/issues/143) [#95](https://github.com/mattapperson/noetic/issues/95) [#165](https://github.com/mattapperson/noetic/issues/165) [#161](https://github.com/mattapperson/noetic/issues/161)

## @noetic-tools/types-v3.19.0-next.2 (2026-11-25)

* feat(core): land the spec-workspace patch: decide headers and base URL, Tool.toModelOutput, interact ([7b21be0](https://github.com/mattapperson/noetic/commit/7b21be0)), closes [#161](https://github.com/mattapperson/noetic/issues/161) [#159](https://github.com/mattapperson/noetic/issues/159) [#159](https://github.com/mattapperson/noetic/issues/159) [#159](https://github.com/mattapperson/noetic/issues/159) [#120](https://github.com/mattapperson/noetic/issues/120) [#160](https://github.com/mattapperson/noetic/issues/160)

## @noetic-tools/types-v3.19.0-next.1 (2026-11-25)

* fix(core): a decision that cannot be taken is refused, not half applied ([7d07818](https://github.com/mattapperson/noetic/commit/7d07818))
* fix(core): a held call's result is given by a decision item only ([6be6795](https://github.com/mattapperson/noetic/commit/6be6795))
* fix(core): close the holes a review found in leases, parking and held calls ([1790461](https://github.com/mattapperson/noetic/commit/1790461))
* fix(core): events are not acknowledged unstored, and a dropped one is named ([a29284b](https://github.com/mattapperson/noetic/commit/a29284b))
* feat: one approval seam for every path that asks a person ([f2979cc](https://github.com/mattapperson/noetic/commit/f2979cc))
* feat(core): cron() works on a host with no process between events ([f79a72f](https://github.com/mattapperson/noetic/commit/f79a72f))
* feat(core): decision_refused, for a decision that does not fit the thread ([4cfadbe](https://github.com/mattapperson/noetic/commit/4cfadbe))
* feat(core): decisions go through execute; one way in for hosts ([2a45239](https://github.com/mattapperson/noetic/commit/2a45239))
* feat(core): durable emit, triggers as data, a dead list, and message dedupe ([03cd64c](https://github.com/mattapperson/noetic/commit/03cd64c))
* feat(core): durable on tools, and a harness that wakes the turns it parked ([159d48e](https://github.com/mattapperson/noetic/commit/159d48e))
* feat(core): flow versions, stuck turns and a trail that outlives the ledger ([111210d](https://github.com/mattapperson/noetic/commit/111210d))
* feat(core): hold a tool call for a person and answer it with harness.resolve() ([30189d5](https://github.com/mattapperson/noetic/commit/30189d5))
* feat(core): one writer per turn with a storage-backed lease ([31bfa04](https://github.com/mattapperson/noetic/commit/31bfa04))
* feat(core): park a waiting turn and wake it later ([7234b88](https://github.com/mattapperson/noetic/commit/7234b88))
* feat(core): record each tool call so a cut round resumes at the one that was running ([7b59fea](https://github.com/mattapperson/noetic/commit/7b59fea))

### BREAKING CHANGE

* a call that needs approval on a harness with no
approveToolCall is now held until harness.resolve() answers it. It used
to run unapproved with a warning, and a model's call to a connection
operation that needs approval used to be denied.

Specs 02, 08 and 09, the invoke-tool, errors and API docs, and the
agent-builder skill are updated.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
* a step's call to a connection operation that needs
approval, on a harness with no approveToolCall, is held instead of
denied. A coding agent's permission request that nothing settles, on a
step whose policy names no default, is held instead of denied; name
`default: 'deny'` to keep the old behavior.

Specs 08, 12, 23, 27, 29, 31 and 35, the matching docs, and the
agent-builder skill are updated.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
* an event whose turn failed five times is no longer
delivered again at the next start; call harness.replayTrigger(). A
message passed to execute() with a messageId whose turn already finished
is answered from the record instead of starting a new turn.

Specs 08, 23a and 35, the connections, durability and runtime docs, and
the agent-builder skill are updated.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>

## @noetic-tools/types-v3.18.0 (2026-11-04)

* feat: one way to attach MCP servers, served to every agent (#156) ([2195f69](https://github.com/mattapperson/noetic/commit/2195f69)), closes [#156](https://github.com/mattapperson/noetic/issues/156)

## @noetic-tools/types-v3.17.2 (2026-11-03)

* fix(core): hold a document's acp-agent nodes and MCP servers to host grants (#155) ([89ed3e6](https://github.com/mattapperson/noetic/commit/89ed3e6)), closes [#155](https://github.com/mattapperson/noetic/issues/155)

## @noetic-tools/types-v3.17.1 (2026-10-30)

* ci: publish prereleases from next to the next dist-tag (#152) ([0b247bc](https://github.com/mattapperson/noetic/commit/0b247bc)), closes [#152](https://github.com/mattapperson/noetic/issues/152)

## @noetic-tools/types-v3.18.0-next.1 (2026-10-30)

* fix: close the harness review gaps and pass the structural gate ([a8d710b](https://github.com/mattapperson/noetic/commit/a8d710b))
* feat: implement connections, profiles and verification ([7237309](https://github.com/mattapperson/noetic/commit/7237309))
* feat(core): tighten the harness API for connections and step arrays ([a417a35](https://github.com/mattapperson/noetic/commit/a417a35))

## @noetic-tools/types-v3.17.1-next.1 (2026-10-29)

* ci: publish prereleases from next to the next dist-tag ([5c9f714](https://github.com/mattapperson/noetic/commit/5c9f714))

## @noetic-tools/types-v3.17.0 (2026-10-27)

* fix(core): bound held spend by request bytes and save decide() generation ids from headers ([976a075](https://github.com/mattapperson/noetic/commit/976a075)), closes [#149](https://github.com/mattapperson/noetic/issues/149)
* fix(core): charge a failed model call's recorded rounds and keep rounds[0] honest ([b8eca4c](https://github.com/mattapperson/noetic/commit/b8eca4c))
* fix(core): count the bill of model rounds rejected by recovery ([e0f2270](https://github.com/mattapperson/noetic/commit/e0f2270)), closes [#146](https://github.com/mattapperson/noetic/issues/146)
* fix(core): keep harness mirrors and docs in step with the drain report ([3fd203f](https://github.com/mattapperson/noetic/commit/3fd203f))
* fix(core): keep unreadable spend records pending instead of skipping them ([fc1931f](https://github.com/mattapperson/noetic/commit/fc1931f)), closes [#147](https://github.com/mattapperson/noetic/issues/147)
* fix(core): report a drained call's cost exactly as it was charged ([8daf8df](https://github.com/mattapperson/noetic/commit/8daf8df))
* fix(types): list unreadable spend records in PendingSpend's own shape ([d340956](https://github.com/mattapperson/noetic/commit/d340956))
* feat(core): resolve graceful stops with a drain report that carries each call's cost ([1250357](https://github.com/mattapperson/noetic/commit/1250357)), closes [#148](https://github.com/mattapperson/noetic/issues/148)

## @noetic-tools/types-v3.16.0 (2026-10-26)

* feat(core): record paid model dispatches and settle cut-off bills ([b64bf61](https://github.com/mattapperson/noetic/commit/b64bf61)), closes [#144](https://github.com/mattapperson/noetic/issues/144)
* feat(types): add CancelOptions and a draining harness status ([e96ea1d](https://github.com/mattapperson/noetic/commit/e96ea1d)), closes [#145](https://github.com/mattapperson/noetic/issues/145)

## @noetic-tools/types-v3.15.0 (2026-10-26)

* feat(core): durable steers and steer-triggered recall (#141) ([0c7b185](https://github.com/mattapperson/noetic/commit/0c7b185)), closes [#141](https://github.com/mattapperson/noetic/issues/141)

## @noetic-tools/types-v3.14.0 (2026-10-26)

* feat(core): typed custom items that stream events and a final item ([ce8b253](https://github.com/mattapperson/noetic/commit/ce8b253))

## @noetic-tools/types-v3.13.0 (2026-10-26)

* feat(core): steer a running turn with next-item delivery and onSteer layers (#139) ([bb468d8](https://github.com/mattapperson/noetic/commit/bb468d8)), closes [#139](https://github.com/mattapperson/noetic/issues/139)

## @noetic-tools/types-v3.12.0 (2026-10-26)

* chore(core): keep core on 5.x and types on 3.x ([3b1212f](https://github.com/mattapperson/noetic/commit/3b1212f))
* chore(types): release 4.0.0 [skip ci] ([19ab20b](https://github.com/mattapperson/noetic/commit/19ab20b))
* chore(types): release 4.1.0 [skip ci] ([ef4c26c](https://github.com/mattapperson/noetic/commit/ef4c26c))
* feat(core): let any step emit items before a workflow ends ([28352e5](https://github.com/mattapperson/noetic/commit/28352e5))
* feat(core): read durability from storage only, add durability: false and billedCost ([12e081f](https://github.com/mattapperson/noetic/commit/12e081f))

### BREAKING CHANGE

* `environment.storage.checkpointStore: false` is replaced by
the top-level harness option `durability: false`. Context gains a required
`billedCost` field. While durability is on, sessions keep no in-memory
history.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Signed-off-by: Matt <me@mattapperson.com>

## @noetic-tools/types-v3.11.0 (2026-10-26)

* feat(core): settle subprocess handles the moment they finish ([40f6741](https://github.com/mattapperson/noetic/commit/40f6741))

## @noetic-tools/types-v3.10.0 (2026-10-26)

* fix: finish the expr rename and show compute and expr in the inspector ([42af900](https://github.com/mattapperson/noetic/commit/42af900))
* feat(core): add infinite loops, recursive subflows, and decide-driven loop exits to JSON workflows ([c9c201a](https://github.com/mattapperson/noetic/commit/c9c201a))
* feat(core): add the expr until predicate to JSON workflows ([da9a553](https://github.com/mattapperson/noetic/commit/da9a553))
* feat(core): finish the JSON workflow compute node ([df5f857](https://github.com/mattapperson/noetic/commit/df5f857))
* feat(core): route conditional nodes on JSONata expr tests ([d2afcee](https://github.com/mattapperson/noetic/commit/d2afcee))
* wip(core): merge partial JSONata expression work onto loop/recursion/decide branch ([7c4a718](https://github.com/mattapperson/noetic/commit/7c4a718))

## @noetic-tools/types-v3.9.1 (2026-10-25)

* refactor(types): keep the tool approver with the harness judgment calls (#129) ([caef046](https://github.com/mattapperson/noetic/commit/caef046)), closes [#129](https://github.com/mattapperson/noetic/issues/129) [#128](https://github.com/mattapperson/noetic/issues/128)

## @noetic-tools/types-v3.9.0 (2026-10-25)

* feat(core): toolChoice, needsApproval enforcement, onParentUpdate and layer hook spans (#128) ([f0db6cd](https://github.com/mattapperson/noetic/commit/f0db6cd)), closes [#128](https://github.com/mattapperson/noetic/issues/128) [#124](https://github.com/mattapperson/noetic/issues/124) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123)

## @noetic-tools/types-v3.8.0 (2026-10-25)

* feat(core): fix spec mismatches in step variants, spawn and observability (#124) ([ab46b6a](https://github.com/mattapperson/noetic/commit/ab46b6a)), closes [#124](https://github.com/mattapperson/noetic/issues/124) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123)

## @noetic-tools/types-v3.7.0 (2026-10-24)

* feat(core): error model fixes and replay follow-ups for #111 and #115 (#119) ([d85827e](https://github.com/mattapperson/noetic/commit/d85827e)), closes [#111](https://github.com/mattapperson/noetic/issues/111) [#115](https://github.com/mattapperson/noetic/issues/115) [#119](https://github.com/mattapperson/noetic/issues/119) [#117](https://github.com/mattapperson/noetic/issues/117) [#115](https://github.com/mattapperson/noetic/issues/115) [#115](https://github.com/mattapperson/noetic/issues/115) [#111](https://github.com/mattapperson/noetic/issues/111) [#115](https://github.com/mattapperson/noetic/issues/115) [#111](https://github.com/mattapperson/noetic/issues/111) [#101](https://github.com/mattapperson/noetic/issues/101)

## @noetic-tools/types-v3.6.0 (2026-10-24)

* feat(core): release fixes for issues #110–#117 (#118) ([529c45d](https://github.com/mattapperson/noetic/commit/529c45d)), closes [#117](https://github.com/mattapperson/noetic/issues/117) [#118](https://github.com/mattapperson/noetic/issues/118) [#110](https://github.com/mattapperson/noetic/issues/110) [#112](https://github.com/mattapperson/noetic/issues/112) [#115](https://github.com/mattapperson/noetic/issues/115) [#110](https://github.com/mattapperson/noetic/issues/110) [#115](https://github.com/mattapperson/noetic/issues/115) [#114](https://github.com/mattapperson/noetic/issues/114) [#111](https://github.com/mattapperson/noetic/issues/111) [#111](https://github.com/mattapperson/noetic/issues/111) [#112](https://github.com/mattapperson/noetic/issues/112) [#113](https://github.com/mattapperson/noetic/issues/113) [#116](https://github.com/mattapperson/noetic/issues/116) [#110](https://github.com/mattapperson/noetic/issues/110) [#114](https://github.com/mattapperson/noetic/issues/114) [#115](https://github.com/mattapperson/noetic/issues/115) [#117](https://github.com/mattapperson/noetic/issues/117) [#110](https://github.com/mattapperson/noetic/issues/110)

## @noetic-tools/types-v3.5.0 (2026-10-21)

* feat(core): roll child-context usage up to every ancestor at spend time ([c5f760f](https://github.com/mattapperson/noetic/commit/c5f760f)), closes [#109](https://github.com/mattapperson/noetic/issues/109)

## @noetic-tools/types-v3.4.1 (2026-10-21)

* ci: release every public workspace on main ([74b0f95](https://github.com/mattapperson/noetic/commit/74b0f95))

## @noetic-tools/types-v3.4.0 (2026-10-21)

* feat(core): add decide step, routeSwitch, and decisionsHistoryLayer (#108) ([ad0215c](https://github.com/mattapperson/noetic/commit/ad0215c)), closes [#108](https://github.com/mattapperson/noetic/issues/108)

## @noetic-tools/types-v3.3.0 (2026-08-19)

* feat(acp): serve a harness as an ACP agent ([68bdc20](https://github.com/mattapperson/noetic/commit/68bdc20))

## @noetic-tools/types-v3.2.2 (2026-08-14)

* feat!: replace the sub-harness system with an Agent Client Protocol client (#89) ([eb4710d](https://github.com/mattapperson/noetic/commit/eb4710d)), closes [#89](https://github.com/mattapperson/noetic/issues/89)

## @noetic-tools/types-v3.2.1 (2026-08-12)

* feat!: unify Noetic public API naming (#68) ([38cb18f](https://github.com/mattapperson/noetic/commit/38cb18f)), closes [#68](https://github.com/mattapperson/noetic/issues/68)

## @noetic-tools/types-v3.2.0 (2026-08-12)

* feat(core): support Standard Schema validators (#67) ([1751b6a](https://github.com/mattapperson/noetic/commit/1751b6a)), closes [#67](https://github.com/mattapperson/noetic/issues/67)

## @noetic-tools/types-v3.1.0 (2026-08-03)

* feat(types): add context-layer placement, renderDelta, and cache-anchoring types ([c7f53b4](https://github.com/mattapperson/noetic/commit/c7f53b4))

## @noetic-tools/types-v3.0.0 (2026-08-02)

* feat(core): add chat-sdk.dev integration and external channel read surface (#66) ([793f441](https://github.com/mattapperson/noetic/commit/793f441)), closes [#66](https://github.com/mattapperson/noetic/issues/66)

### BREAKING CHANGE

* AgentHarnessContract and the context-side harness
interface gain getChannelStream, and completed executions now close
their external channels — ChannelHandle.send after the root execution
finishes throws channel_closed where it previously silently succeeded.

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01HkrR1XYrDR5fo7tsYQW4be

## @noetic-tools/types-v2.3.0 (2026-08-02)

* feat: rename the memory layer system to context layers ([123810f](https://github.com/mattapperson/noetic/commit/123810f))

## @noetic-tools/types-v2.2.0 (2026-08-02)

* feat(core): add subflow workflow node with named sub-workflow registry ([82c2529](https://github.com/mattapperson/noetic/commit/82c2529))
* feat(types): host the JSON workflow schema (moved from @noetic-tools/core) ([7f37ad6](https://github.com/mattapperson/noetic/commit/7f37ad6))

## @noetic-tools/types-v2.1.1 (2026-07-26)

* fix(core): cascade abort to child contexts and implement harness.cancel ([6d36c97](https://github.com/mattapperson/noetic/commit/6d36c97))

## @noetic-tools/types-v2.1.0 (2026-07-26)

* feat(core): let restore() take the caller's context wiring ([2f28912](https://github.com/mattapperson/noetic/commit/2f28912)), closes [#59](https://github.com/mattapperson/noetic/issues/59)

## @noetic-tools/types-v2.0.0 (2026-07-26)

* feat(core): batch read on StorageAdapter, so ledger restore is not an N+1 ([6bb7b87](https://github.com/mattapperson/noetic/commit/6bb7b87)), closes [#58](https://github.com/mattapperson/noetic/issues/58)

### BREAKING CHANGE

* `ScopedStorage` gains a required `getMany` method. Code
that implements the interface directly — in practice only test doubles, as
the framework constructs the real one via `createScopedStorage` — must add
it. `StorageAdapter.getMany` is optional and breaks nothing.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Bp3JE94xvmxr4WWZ2bYjJJ

## @noetic-tools/types-v1.4.0 (2026-07-24)

* feat(memory): give durable-task-state a write API and a fan-out-safe merge ([f09d5b0](https://github.com/mattapperson/noetic/commit/f09d5b0))

## @noetic-tools/types-v1.3.0 (2026-07-07)

* feat(core): generative UI via OpenUI (codec, surface layer, tool UI, transport) ([3a922d8](https://github.com/mattapperson/noetic/commit/3a922d8))

## @noetic-tools/types-v1.2.0 (2026-06-30)

* feat(core): run node, dynamic fork, and server tools in the JSON workflow runtime (#53) ([50416d1](https://github.com/mattapperson/noetic/commit/50416d1)), closes [#53](https://github.com/mattapperson/noetic/issues/53)

## @noetic-tools/types-v1.1.0 (2026-06-27)

* feat(types): add 'noetic' LLM provider option and baseUrl override ([75e8c97](https://github.com/mattapperson/noetic/commit/75e8c97))

## @noetic-tools/types-v1.0.3 (2026-06-24)

* fix(core): link llm.call/tool.call spans to their workflow node (NoeticAttr.NODE_ID) (#51) ([a8bcfd2](https://github.com/mattapperson/noetic/commit/a8bcfd2)), closes [#51](https://github.com/mattapperson/noetic/issues/51)

## @noetic-tools/types-v1.0.2 (2026-06-23)

* fix(core): wire traceExporter into model-call and workflow run path ([7af5890](https://github.com/mattapperson/noetic/commit/7af5890)), closes [#50](https://github.com/mattapperson/noetic/issues/50)

## @noetic-tools/types-v1.0.1 (2026-06-14)

* Combine sub-harness steps for external coding agents ([314cb54](https://github.com/mattapperson/noetic/commit/314cb54))

## @noetic-tools/types-v1.0.0 (2026-06-10)

* ci: combine package releases into one sequential workflow ([cf54aef](https://github.com/mattapperson/noetic/commit/cf54aef))
* chore(types): release 1.0.0 [skip ci] ([940508c](https://github.com/mattapperson/noetic/commit/940508c))
* fix: tighten item schema and shell command gates ([6d58546](https://github.com/mattapperson/noetic/commit/6d58546))
* feat(core)!: add async channel send back-pressure ([dcbdafa](https://github.com/mattapperson/noetic/commit/dcbdafa))
* build: resolve workspace deps to src via bun export condition ([b774d38](https://github.com/mattapperson/noetic/commit/b774d38))

### BREAKING CHANGE

* Context.send, AgentHarnessContract.send, and
ContextHarness.send return Promise<void> instead of void. Full
queue channels park internal senders (back-pressure) rather than
dropping the new value; callers must await or explicitly handle
the returned promise.

## @noetic-tools/types-v0.1.1 (2026-06-08)

* refactor(core): extract memory layer system into @noetic-tools/memory + @noetic-tools/types (#39) ([4a4adc5](https://github.com/mattapperson/noetic/commit/4a4adc5)), closes [#39](https://github.com/mattapperson/noetic/issues/39) [#36](https://github.com/mattapperson/noetic/issues/36)
