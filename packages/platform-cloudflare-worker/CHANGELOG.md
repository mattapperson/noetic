## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.6 (2026-12-30)

* feat(core): add open graph compaction and O(live paths) storage (#229) ([4e576d4](https://github.com/mattapperson/noetic/commit/4e576d4)), closes [#229](https://github.com/mattapperson/noetic/issues/229)

## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.5 (2026-12-27)

* fix(core): tell each sender once what became of a message that hosts share (#227) ([a2b6dfa](https://github.com/mattapperson/noetic/commit/a2b6dfa)), closes [#227](https://github.com/mattapperson/noetic/issues/227)

## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.4 (2026-12-27)

* fix: remove raw error console warnings from library packages (#222) ([d59e738](https://github.com/mattapperson/noetic/commit/d59e738)), closes [#222](https://github.com/mattapperson/noetic/issues/222)

## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.3 (2026-12-27)

* feat(core)!: keep messages in order and make each action once (#220) ([9b3c901](https://github.com/mattapperson/noetic/commit/9b3c901)), closes [#220](https://github.com/mattapperson/noetic/issues/220)
* feat: add durable named contexts and channel routes (#191) ([66a17a8](https://github.com/mattapperson/noetic/commit/66a17a8)), closes [#191](https://github.com/mattapperson/noetic/issues/191)
* feat: let inParallel paths depend on each other (#197) ([8f364d9](https://github.com/mattapperson/noetic/commit/8f364d9)), closes [#197](https://github.com/mattapperson/noetic/issues/197)
* feat: MCP Events extension, trigger outcomes and replay, checked triggers (#187) ([9c6a91c](https://github.com/mattapperson/noetic/commit/9c6a91c)), closes [#187](https://github.com/mattapperson/noetic/issues/187)
* feat(core): add paths to an open graph while it runs (#219) ([fe414c4](https://github.com/mattapperson/noetic/commit/fe414c4)), closes [#219](https://github.com/mattapperson/noetic/issues/219)
* feat(core): keep a parallel task graph open while its failed paths wait for a decision (#212) ([612f90b](https://github.com/mattapperson/noetic/commit/612f90b)), closes [#212](https://github.com/mattapperson/noetic/issues/212) [#197](https://github.com/mattapperson/noetic/issues/197)
* refactor: clean up the code the structural gate flags (#198) ([40b2b4c](https://github.com/mattapperson/noetic/commit/40b2b4c)), closes [#198](https://github.com/mattapperson/noetic/issues/198) [#197](https://github.com/mattapperson/noetic/issues/197)
* fix: resolve TLA-ts verified concurrency and budget bugs and add TLA-ts CI gate ([92da4a1](https://github.com/mattapperson/noetic/commit/92da4a1))

### BREAKING CHANGE

* `interrupt` stops only the turn that was there when it was sent. An action that may
have taken place before a crash asks a person (`outcome` question, or `turn_stuck`) instead of being
sent again. Hold ids and step names in storage changed: let open turns finish before you upgrade,
update all hosts together, and send `questionId` with each decision. `execute('')` rejects. chat-sdk's
`ApprovalRequest.requestId` names the question. `runTurn` on Cloudflare needs a harness with durable
storage.

Signed-off-by: Matt Apperson <mattapperson@Matts-iMac.local>
Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
* Layer budgets with negative values, NaN, non-finite min, or min > max, and projection configs where totalBudget - responseReserve - systemPromptTokens evaluates to NaN (Infinity - Infinity), now throw NoeticConfigError (INVALID_BUDGET_INPUT) instead of being clamped or producing NaN.

Signed-off-by: Matt Apperson <mattapperson@Matts-iMac.local>
* what an inParallel without dependsOn records beneath
its paths is keyed by the path's id instead of its index. A durable run
in flight during the upgrade does not find what it had recorded there,
so finished steps run again, side effects included, and waits, approvals
and decisions start over. Let such runs finish before upgrading. No code
has to change.

## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.2 (2026-11-26)

* feat: Durable Object hosting — cut turns, turnOptions, per-turn tools, shared alarm (#166) ([2a3a0cd](https://github.com/mattapperson/noetic/commit/2a3a0cd)), closes [#166](https://github.com/mattapperson/noetic/issues/166)
* feat(core): forget a thread or an execution, and list what is stored (#163) ([b025b02](https://github.com/mattapperson/noetic/commit/b025b02)), closes [#163](https://github.com/mattapperson/noetic/issues/163)
* feat(core): store a JSON workflow with each turn and resume on it (#184) ([3a8b17a](https://github.com/mattapperson/noetic/commit/3a8b17a)), closes [#184](https://github.com/mattapperson/noetic/issues/184)
* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)
* Run Cloudflare cron work on durable Noetic harnesses (#183) ([0e97b35](https://github.com/mattapperson/noetic/commit/0e97b35)), closes [#183](https://github.com/mattapperson/noetic/issues/183)
* fix: preserve queued events and clean up displaced spills ([f72b5f4](https://github.com/mattapperson/noetic/commit/f72b5f4))
* fix(platform-cloudflare-worker): handle deeply nested D1 rows ([e7e6785](https://github.com/mattapperson/noetic/commit/e7e6785))

## @noetic-tools/platform-cloudflare-worker-v1.0.0-next.1 (2026-11-25)

* feat(core): cron() works on a host with no process between events ([f79a72f](https://github.com/mattapperson/noetic/commit/f79a72f))
* feat(core): decisions go through execute; one way in for hosts ([2a45239](https://github.com/mattapperson/noetic/commit/2a45239))
* feat(platform-cloudflare-worker): storage scopes and spill for large values; unblock the release cha ([63d0a30](https://github.com/mattapperson/noetic/commit/63d0a30)), closes [#162](https://github.com/mattapperson/noetic/issues/162)
* feat(platform-cloudflare-worker): storage, an event endpoint and wake presets for Workers ([414a46e](https://github.com/mattapperson/noetic/commit/414a46e))
* fix(core): a cut-off turn on a Worker is woken, not dropped or looped on ([abf2594](https://github.com/mattapperson/noetic/commit/abf2594))
* fix(core): a held call's result is given by a decision item only ([6be6795](https://github.com/mattapperson/noetic/commit/6be6795))
* fix(core): a turn lease cannot reset its term, share a key, or be waited on forever ([b387004](https://github.com/mattapperson/noetic/commit/b387004))
* fix(core): schedules, sources and watchers stop losing or repeating work ([c855220](https://github.com/mattapperson/noetic/commit/c855220))
