# Provider update for 2026-12-11

The compatibility matrix pins Codex CLI `0.177.3`, Claude Code `2.1.341`, and Claude Agent SDK `0.3.341`. The Codex schema comes from the release commit `58a34cdec07973026e933ce8ee6d436df11d22b9`. [Compatibility matrix](../packages/shared/src/providerCompatibility.ts), [Codex release](https://github.com/openai/codex/releases/tag/rust-v0.177.3), [Claude Code release](https://github.com/anthropics/claude-code/releases/tag/v2.1.341), [Claude Agent SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)

## Codex

The regenerated bindings include `modelProvider/default/set`, `thread/sample/textDelta`, and `thread/search/partial`. The new provider-default request uses the shared `ConfigWriteResponse` schema. The generated bindings describe the wire protocol. Club Code still owns its provider settings and routes work through its existing thread and approval controls. [Pinned app-server request definitions](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server-protocol/src/protocol/common.rs), [Codex app-server docs](https://developers.openai.com/codex/app-server)

The release bundles GPT-6.3 Astra as the catalog default. It also reports different Persistent reasoning and Fast support for Bedrock and Vertex AI. Live model discovery provides the runtime catalog and its model options. Codex 0.176.0 changed the native approval reviewer default, and 0.177.0 improved handling of steers during automatic compaction. These upstream changes apply to Codex runtime behavior. [Codex 0.176.0 release](https://github.com/openai/codex/releases/tag/rust-v0.176.0), [Codex 0.177.0 release](https://github.com/openai/codex/releases/tag/rust-v0.177.0), [Codex 0.177.3 release](https://github.com/openai/codex/releases/tag/rust-v0.177.3)


### Model controls

On the Windows x64 0.177.3 app-server, the hosted catalog reported GPT-6.3 Astra as its default and offered Low, Medium, High, XHigh, Max, Ultra and Persistent reasoning. Fast was its only paid speed. Club Code defaults to High, 200K context and Standard speed. Astra also offers 272K and 872K context. Paid speed requires the provider instance's Allow paid usage switch.

Vertex AI and the Bedrock routes returned their own model IDs and six reasoning efforts through Ultra. Those Astra entries offered no paid speed and no Persistent reasoning. These checks exercised native model discovery without submitting cloud inference.

## Claude

The server, scripts, and desktop runtime share the same exact Agent SDK pin and Yarn lockfile. Agent SDK 0.3.333 changed the default transport for subprocess MCP server configuration to initialization over stdin. Club Code explicitly selects that transport for its browser MCP connection and retains its Claude Code 2.1.327 minimum for that connection. The newer SDK also reports managed plugin loading failures and Linux sandbox startup warnings. [Claude Agent SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md), [Claude Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)

Claude Code 2.1.341 and SDK 0.3.341 were the newest pair with all eight native npm packages available during this update. The npm metadata and tarball endpoints for both Windows ARM64 packages returned HTTP 404 for the newer 2.1.345/0.3.345 and 2.1.346/0.3.346 pairs. Yarn could not resolve the optional Windows ARM64 SDK package. The 342–344 pairs appeared in the SDK changelog, and the exact top-level npm versions returned HTTP 404. The compatibility matrix requires installable artifacts for every supported target. [Claude Code Windows ARM64 registry metadata](https://registry.npmjs.org/@anthropic-ai%2fclaude-code-win32-arm64), [Agent SDK Windows ARM64 registry metadata](https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk-win32-arm64)

The official standalone 2.1.346 release includes a Windows ARM64 archive. Its changes include stale-message handling after Stop, MCP tool-list refresh, and additional telemetry fields. The 0.3.345 and 0.3.346 SDK changelog also describes initialization-time delivery of inline settings and stricter prompt-stream validation. These versions and features sit beyond the bundled compatibility matrix for this update. [Claude Code 2.1.346 release](https://github.com/anthropics/claude-code/releases/tag/v2.1.346), [Claude Agent SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)

### Existing approvals and session usage

When Claude reports a permission-mode change, Club Code uses the applied mode for later input. Club Code tells Claude to use its normal permission flow when the operator has already authorized the operation, so the model can proceed without repeating the question in chat. Human-only SDK callbacks still ask for a decision. An eligible “Always allow this session” choice returns scoped rules to that session. One-time approvals, explicit asks and managed restrictions retain their scope.

Claude's more precise usage value drives the displayed percentage. Its limit indicator continues to follow the provider's exhaustion signal. A background task that Claude closes on resume is recorded separately from live work.

The public first-party Claude model IDs did not change in this release range. Claude Code 2.1.339 expanded availability of the existing Haiku 5.5 model on cloud providers. [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
