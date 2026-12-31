## @noetic-tools/mcp-v2.0.0-next.5 (2026-12-31)

* test(mcp): reach the ACP tool bridge over MCP 2026-07-28 (#234) ([e71f31d](https://github.com/mattapperson/noetic/commit/e71f31d)), closes [#234](https://github.com/mattapperson/noetic/issues/234) [#233](https://github.com/mattapperson/noetic/issues/233) [#233](https://github.com/mattapperson/noetic/issues/233)

## @noetic-tools/mcp-v2.0.0-next.4 (2026-12-31)

* feat(mcp)!: support the full Model Context Protocol (#230) ([56fdaf4](https://github.com/mattapperson/noetic/commit/56fdaf4)), closes [#230](https://github.com/mattapperson/noetic/issues/230)

## @noetic-tools/mcp-v2.0.0-next.3 (2026-12-30)

* feat: fix 7 upstream types, mcp, acp, and core gaps for noetic-spec (#228) ([6031694](https://github.com/mattapperson/noetic/commit/6031694)), closes [#228](https://github.com/mattapperson/noetic/issues/228)

## @noetic-tools/mcp-v2.0.0-next.2 (2026-12-27)

* feat: persist ACP keeper handles before launch and guard interrupted connection calls (#226) ([8aecc1c](https://github.com/mattapperson/noetic/commit/8aecc1c)), closes [#226](https://github.com/mattapperson/noetic/issues/226) [#223](https://github.com/mattapperson/noetic/issues/223) [#225](https://github.com/mattapperson/noetic/issues/225) [#224](https://github.com/mattapperson/noetic/issues/224)

## @noetic-tools/mcp-v2.0.0-next.1 (2026-12-26)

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

## @noetic-tools/mcp-v1.2.0-next.3 (2026-12-22)

* feat(mcp): support hosts that render MCP Apps (#209) ([a578214](https://github.com/mattapperson/noetic/commit/a578214)), closes [#209](https://github.com/mattapperson/noetic/issues/209)

## @noetic-tools/mcp-v1.2.0-next.2 (2026-12-14)

* feat(core): start turns from connections that report no events (#196) ([0ff330b](https://github.com/mattapperson/noetic/commit/0ff330b)), closes [#196](https://github.com/mattapperson/noetic/issues/196)

## @noetic-tools/mcp-v1.2.0-next.1 (2026-11-27)

* feat: MCP Events extension, trigger outcomes and replay, checked triggers (#187) ([9c6a91c](https://github.com/mattapperson/noetic/commit/9c6a91c)), closes [#187](https://github.com/mattapperson/noetic/issues/187)

## @noetic-tools/mcp-v1.1.1-next.1 (2026-11-27)

* feat!: one subprocess adapter concept, and named fs, shell and subprocess adapters (#182) ([096c64d](https://github.com/mattapperson/noetic/commit/096c64d)), closes [#182](https://github.com/mattapperson/noetic/issues/182)
* Recover interrupted durable workflows (#186) ([5aba218](https://github.com/mattapperson/noetic/commit/5aba218)), closes [#186](https://github.com/mattapperson/noetic/issues/186)

## @noetic-tools/mcp-v1.1.0 (2026-11-04)

* feat: one way to attach MCP servers, served to every agent (#156) ([2195f69](https://github.com/mattapperson/noetic/commit/2195f69)), closes [#156](https://github.com/mattapperson/noetic/issues/156)

## @noetic-tools/mcp-v1.0.0 (2026-11-03)

* ci: publish prereleases from next to the next dist-tag (#152) ([0b247bc](https://github.com/mattapperson/noetic/commit/0b247bc)), closes [#152](https://github.com/mattapperson/noetic/issues/152)
