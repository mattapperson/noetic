## @noetic-tools/openui-v3.0.0-next.1 (2026-12-26)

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

## @noetic-tools/openui-v2.2.2-next.2 (2026-12-22)

* refactor: clean up the code the structural gate flags (#198) ([40b2b4c](https://github.com/mattapperson/noetic/commit/40b2b4c)), closes [#198](https://github.com/mattapperson/noetic/issues/198) [#197](https://github.com/mattapperson/noetic/issues/197)

## @noetic-tools/openui-v2.2.2-next.1 (2026-11-26)

* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)

## @noetic-tools/openui-v2.2.1 (2026-10-30)

* ci: publish prereleases from next to the next dist-tag (#152) ([0b247bc](https://github.com/mattapperson/noetic/commit/0b247bc)), closes [#152](https://github.com/mattapperson/noetic/issues/152)

## @noetic-tools/openui-v2.2.1-next.1 (2026-10-29)

* ci: publish prereleases from next to the next dist-tag ([5c9f714](https://github.com/mattapperson/noetic/commit/5c9f714))

## @noetic-tools/openui-v2.2.0 (2026-10-24)

* feat(core): release fixes for issues #110–#117 (#118) ([529c45d](https://github.com/mattapperson/noetic/commit/529c45d)), closes [#117](https://github.com/mattapperson/noetic/issues/117) [#118](https://github.com/mattapperson/noetic/issues/118) [#110](https://github.com/mattapperson/noetic/issues/110) [#112](https://github.com/mattapperson/noetic/issues/112) [#115](https://github.com/mattapperson/noetic/issues/115) [#110](https://github.com/mattapperson/noetic/issues/110) [#115](https://github.com/mattapperson/noetic/issues/115) [#114](https://github.com/mattapperson/noetic/issues/114) [#111](https://github.com/mattapperson/noetic/issues/111) [#111](https://github.com/mattapperson/noetic/issues/111) [#112](https://github.com/mattapperson/noetic/issues/112) [#113](https://github.com/mattapperson/noetic/issues/113) [#116](https://github.com/mattapperson/noetic/issues/116) [#110](https://github.com/mattapperson/noetic/issues/110) [#114](https://github.com/mattapperson/noetic/issues/114) [#115](https://github.com/mattapperson/noetic/issues/115) [#117](https://github.com/mattapperson/noetic/issues/117) [#110](https://github.com/mattapperson/noetic/issues/110)

## @noetic-tools/openui-v2.1.1 (2026-08-12)

* feat!: unify Noetic public API naming (#68) ([38cb18f](https://github.com/mattapperson/noetic/commit/38cb18f)), closes [#68](https://github.com/mattapperson/noetic/issues/68)

## @noetic-tools/openui-v2.1.0 (2026-08-02)

* feat: rename the memory layer system to context layers ([123810f](https://github.com/mattapperson/noetic/commit/123810f))

## @noetic-tools/openui-v2.0.0 (2026-07-26)

* feat(core): batch read on StorageAdapter, so ledger restore is not an N+1 ([6bb7b87](https://github.com/mattapperson/noetic/commit/6bb7b87)), closes [#58](https://github.com/mattapperson/noetic/issues/58)

### BREAKING CHANGE

* `ScopedStorage` gains a required `getMany` method. Code
that implements the interface directly — in practice only test doubles, as
the framework constructs the real one via `createScopedStorage` — must add
it. `StorageAdapter.getMany` is optional and breaks nothing.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Bp3JE94xvmxr4WWZ2bYjJJ

## @noetic-tools/openui-v1.1.1 (2026-07-24)

* fix(web): make the generative-UI docs typecheck ([211dea9](https://github.com/mattapperson/noetic/commit/211dea9))

## @noetic-tools/openui-v1.1.0 (2026-07-24)

* feat(memory): give durable-task-state a write API and a fan-out-safe merge ([f09d5b0](https://github.com/mattapperson/noetic/commit/f09d5b0))

## @noetic-tools/openui-v1.0.0 (2026-07-08)

* ci(release): publish @noetic-tools/openui to npm ([f2a1fd7](https://github.com/mattapperson/noetic/commit/f2a1fd7))
* fix(core): make serveOpenUi stream the rendered UI end-to-end ([c579315](https://github.com/mattapperson/noetic/commit/c579315))
* feat(core): generative UI via OpenUI (codec, surface layer, tool UI, transport) ([3a922d8](https://github.com/mattapperson/noetic/commit/3a922d8))
