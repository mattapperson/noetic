## @noetic-tools/context-v2.0.0-next.12 (2026-12-27)

* fix: remove raw error console warnings from library packages (#222) ([d59e738](https://github.com/mattapperson/noetic/commit/d59e738)), closes [#222](https://github.com/mattapperson/noetic/issues/222)

## @noetic-tools/context-v2.0.0-next.11 (2026-12-26)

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

## @noetic-tools/context-v2.0.0-next.10 (2026-12-22)

* feat: audio input parts (#205) ([b08b89c](https://github.com/mattapperson/noetic/commit/b08b89c)), closes [#205](https://github.com/mattapperson/noetic/issues/205)

## @noetic-tools/context-v2.0.0-next.9 (2026-12-22)

* refactor: clean up the code the structural gate flags (#198) ([40b2b4c](https://github.com/mattapperson/noetic/commit/40b2b4c)), closes [#198](https://github.com/mattapperson/noetic/issues/198) [#197](https://github.com/mattapperson/noetic/issues/197)
* feat: let inParallel paths depend on each other (#197) ([8f364d9](https://github.com/mattapperson/noetic/commit/8f364d9)), closes [#197](https://github.com/mattapperson/noetic/issues/197)

## @noetic-tools/context-v2.0.0-next.8 (2026-12-18)

* fix: resolve TLA-ts verified concurrency and budget bugs and add TLA-ts CI gate ([92da4a1](https://github.com/mattapperson/noetic/commit/92da4a1))

### BREAKING CHANGE

* Layer budgets with negative values, NaN, non-finite min, or min > max, and projection configs where totalBudget - responseReserve - systemPromptTokens evaluates to NaN (Infinity - Infinity), now throw NoeticConfigError (INVALID_BUDGET_INPUT) instead of being clamped or producing NaN.

Signed-off-by: Matt Apperson <mattapperson@Matts-iMac.local>

## @noetic-tools/context-v2.0.0-next.7 (2026-12-04)

* feat: support native scored decisions and workflow observations (#193) ([cd73480](https://github.com/mattapperson/noetic/commit/cd73480)), closes [#193](https://github.com/mattapperson/noetic/issues/193)

## @noetic-tools/context-v2.0.0-next.6 (2026-12-04)

* feat: add cassette replay mode (#192) ([b303d6f](https://github.com/mattapperson/noetic/commit/b303d6f)), closes [#192](https://github.com/mattapperson/noetic/issues/192)

## @noetic-tools/context-v2.0.0-next.5 (2026-12-02)

* feat: add durable named contexts and channel routes (#191) ([66a17a8](https://github.com/mattapperson/noetic/commit/66a17a8)), closes [#191](https://github.com/mattapperson/noetic/issues/191)

## @noetic-tools/context-v2.0.0-next.4 (2026-11-26)

* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)

## @noetic-tools/context-v2.0.0-next.3 (2026-11-26)

* feat(core): stream context windows from the harness (#181) ([1695950](https://github.com/mattapperson/noetic/commit/1695950)), closes [#181](https://github.com/mattapperson/noetic/issues/181)

## @noetic-tools/context-v2.0.0-next.2 (2026-11-26)

* feat: an agent's tool calls, plans and settings reach the host in one vocabulary (#172) ([cf712bf](https://github.com/mattapperson/noetic/commit/cf712bf)), closes [#172](https://github.com/mattapperson/noetic/issues/172) [#170](https://github.com/mattapperson/noetic/issues/170)

## @noetic-tools/context-v2.0.0-next.1 (2026-11-25)

* feat: one approval seam for every path that asks a person ([f2979cc](https://github.com/mattapperson/noetic/commit/f2979cc))
* feat(core): decisions go through execute; one way in for hosts ([2a45239](https://github.com/mattapperson/noetic/commit/2a45239))

### BREAKING CHANGE

* a step's call to a connection operation that needs
approval, on a harness with no approveToolCall, is held instead of
denied. A coding agent's permission request that nothing settles, on a
step whose policy names no default, is held instead of denied; name
`default: 'deny'` to keep the old behavior.

Specs 08, 12, 23, 27, 29, 31 and 35, the matching docs, and the
agent-builder skill are updated.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>

## @noetic-tools/context-v1.11.1 (2026-10-30)

* ci: publish prereleases from next to the next dist-tag (#152) ([0b247bc](https://github.com/mattapperson/noetic/commit/0b247bc)), closes [#152](https://github.com/mattapperson/noetic/issues/152)

## @noetic-tools/context-v1.11.1-next.1 (2026-10-29)

* ci: publish prereleases from next to the next dist-tag ([5c9f714](https://github.com/mattapperson/noetic/commit/5c9f714))

## @noetic-tools/context-v1.11.0 (2026-10-26)

* feat(core): durable steers and steer-triggered recall (#141) ([0c7b185](https://github.com/mattapperson/noetic/commit/0c7b185)), closes [#141](https://github.com/mattapperson/noetic/issues/141)

## @noetic-tools/context-v1.10.0 (2026-10-26)

* feat(core): steer a running turn with next-item delivery and onSteer layers (#139) ([bb468d8](https://github.com/mattapperson/noetic/commit/bb468d8)), closes [#139](https://github.com/mattapperson/noetic/issues/139)

## @noetic-tools/context-v1.9.0 (2026-10-26)

* feat(core): add infinite loops, recursive subflows, and decide-driven loop exits to JSON workflows ([c9c201a](https://github.com/mattapperson/noetic/commit/c9c201a))

## @noetic-tools/context-v1.8.0 (2026-10-25)

* feat(core): toolChoice, needsApproval enforcement, onParentUpdate and layer hook spans (#128) ([f0db6cd](https://github.com/mattapperson/noetic/commit/f0db6cd)), closes [#128](https://github.com/mattapperson/noetic/issues/128) [#124](https://github.com/mattapperson/noetic/issues/124) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123)

## @noetic-tools/context-v1.7.0 (2026-10-25)

* feat(core): fix spec mismatches in step variants, spawn and observability (#124) ([ab46b6a](https://github.com/mattapperson/noetic/commit/ab46b6a)), closes [#124](https://github.com/mattapperson/noetic/issues/124) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123) [#121](https://github.com/mattapperson/noetic/issues/121) [#122](https://github.com/mattapperson/noetic/issues/122) [#123](https://github.com/mattapperson/noetic/issues/123)

## @noetic-tools/context-v1.6.0 (2026-10-24)

* feat(core): error model fixes and replay follow-ups for #111 and #115 (#119) ([d85827e](https://github.com/mattapperson/noetic/commit/d85827e)), closes [#111](https://github.com/mattapperson/noetic/issues/111) [#115](https://github.com/mattapperson/noetic/issues/115) [#119](https://github.com/mattapperson/noetic/issues/119) [#117](https://github.com/mattapperson/noetic/issues/117) [#115](https://github.com/mattapperson/noetic/issues/115) [#115](https://github.com/mattapperson/noetic/issues/115) [#111](https://github.com/mattapperson/noetic/issues/111) [#115](https://github.com/mattapperson/noetic/issues/115) [#111](https://github.com/mattapperson/noetic/issues/111) [#101](https://github.com/mattapperson/noetic/issues/101)

## @noetic-tools/context-v1.5.0 (2026-10-24)

* feat(core): release fixes for issues #110–#117 (#118) ([529c45d](https://github.com/mattapperson/noetic/commit/529c45d)), closes [#117](https://github.com/mattapperson/noetic/issues/117) [#118](https://github.com/mattapperson/noetic/issues/118) [#110](https://github.com/mattapperson/noetic/issues/110) [#112](https://github.com/mattapperson/noetic/issues/112) [#115](https://github.com/mattapperson/noetic/issues/115) [#110](https://github.com/mattapperson/noetic/issues/110) [#115](https://github.com/mattapperson/noetic/issues/115) [#114](https://github.com/mattapperson/noetic/issues/114) [#111](https://github.com/mattapperson/noetic/issues/111) [#111](https://github.com/mattapperson/noetic/issues/111) [#112](https://github.com/mattapperson/noetic/issues/112) [#113](https://github.com/mattapperson/noetic/issues/113) [#116](https://github.com/mattapperson/noetic/issues/116) [#110](https://github.com/mattapperson/noetic/issues/110) [#114](https://github.com/mattapperson/noetic/issues/114) [#115](https://github.com/mattapperson/noetic/issues/115) [#117](https://github.com/mattapperson/noetic/issues/117) [#110](https://github.com/mattapperson/noetic/issues/110)

## @noetic-tools/context-v1.4.0 (2026-10-21)

* feat(core): add decide step, routeSwitch, and decisionsHistoryLayer (#108) ([ad0215c](https://github.com/mattapperson/noetic/commit/ad0215c)), closes [#108](https://github.com/mattapperson/noetic/issues/108)

## @noetic-tools/context-v1.3.0 (2026-08-19)

* feat(acp): serve a harness as an ACP agent ([68bdc20](https://github.com/mattapperson/noetic/commit/68bdc20))

## @noetic-tools/context-v1.2.2 (2026-08-14)

* feat!: replace the sub-harness system with an Agent Client Protocol client (#89) ([eb4710d](https://github.com/mattapperson/noetic/commit/eb4710d)), closes [#89](https://github.com/mattapperson/noetic/issues/89)

## @noetic-tools/context-v1.2.1 (2026-08-12)

* feat!: unify Noetic public API naming (#68) ([38cb18f](https://github.com/mattapperson/noetic/commit/38cb18f)), closes [#68](https://github.com/mattapperson/noetic/issues/68)

## @noetic-tools/context-v1.2.0 (2026-08-03)

* feat(context): band the assembled view and pin anchored layers ([9fa94f4](https://github.com/mattapperson/noetic/commit/9fa94f4))

## @noetic-tools/context-v1.1.0 (2026-08-03)

* feat(context): rebuild the plan-mode briefing and hold recall to its budget ([4ea86e1](https://github.com/mattapperson/noetic/commit/4ea86e1))

## @noetic-tools/context-v1.0.0 (2026-08-02)

* chore(context): start the version line at 1.0.0 ([636a245](https://github.com/mattapperson/noetic/commit/636a245))
* fix: apply the rename to work that landed on main during the rebase ([aee8f21](https://github.com/mattapperson/noetic/commit/aee8f21))
* feat: rename the memory layer system to context layers ([123810f](https://github.com/mattapperson/noetic/commit/123810f))

# @noetic-tools/context

This package starts its version line at `1.0.0`. It is the continuation of
`@noetic-tools/memory`, renamed when the memory layer system became the context
layer system, but it publishes under a new npm name and so starts a new version
line rather than continuing from `@noetic-tools/memory@3.0.0`.

Every release up to and including `3.0.0` was published as
`@noetic-tools/memory`. That history is preserved verbatim in
[`packages/memory/CHANGELOG.md`](../memory/CHANGELOG.md), next to the
deprecation shim that still carries the old package name.

Entries below are generated by semantic-release.
