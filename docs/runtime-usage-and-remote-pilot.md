# Runtime, usage and remote pilot

## Check work in progress

Open **Task Atrium** in the sidebar. Choose the environment and project, then select a thread to see recent activity or open it. The environment overview includes usage for today when collection is on. The project filter and meeting privacy hide environment-wide totals.

When Codex or Claude delegates work, the parent conversation groups the native agents in the sidebar. Open an agent to inspect the available activity and give it a local display name. Older conversations can lack reply links. The group grants no execution rights. Its entries refer to native work under the parent. They do not start separate Club Code sessions.

## Read cache and generation measurements

Open **Settings > Usage > Detailed token usage**. Choose a role and period, then select a day to inspect the counts. Older usage totals stay intact. Detailed records start with supported reports received after the upgrade.

- Cache reuse is cached input divided by total input. Total input includes fresh tokens, cache writes and cache reads. Reasoning tokens are part of output. Missing input data leaves the ratio unavailable.
- The **API rate calculator** uses the USD rates per million tokens you enter for one provider and model. Net savings compare charging all input at the fresh rate with charging reads and writes at their own rates. A negative result means the cache cost more. The estimate excludes unpriced records and cannot determine subscription charges, quota or actual billing.
- Codex reports primary and child counters separately when it can attribute them. A first cumulative reading after resume, rewind or child discovery can establish a baseline. Claude can include delegated work in primary usage. Compare models within the same coverage period. Detailed counts can differ from headline totals.
- The **tokens/s** indicator appears during a running Codex or Claude turn when Club can match reported output to its measured generation interval. It updates on provider observations. It can be absent during a short reply, before the first sample, or when timing is ambiguous. It excludes unrelated tool time where the provider exposes the boundary.
- Turning collection off pauses the totals. The server keeps replay checkpoints to avoid counting paused observations when collection resumes.

Providers control prompt reuse. Club does not replay generated answers or reuse a previous tool result to answer a new request.

## Add an optional chat provider

1. Install a trusted native CLI and sign in through that CLI. Use Antigravity CLI for Gemini, Grok Build for Grok, or AxiomCLI for Axiom.
2. In **Settings > Providers**, add an instance. Enter the absolute path to the CLI executable. The status check verifies the file. Starting a chat verifies the protocol and access.
3. Select the instance, **Supervised** mode and ordinary chat in one project. Start with the CLI default model. Explicit model IDs require support from the CLI.

These instances use the Agent Client Protocol over standard input and output. They support streamed text and cancellation. Club denies client tool and permission requests. Grok requires its native read-only sandbox. Gemini and Axiom use native approval modes. Review each CLI's own permissions and account costs before using it. Club does not manage billing, install tools, start these providers on discovery, or give them automatic title and commit generation work.

## Connect a phone or a second browser

The [Android pilot](../apps/android/README.md) opens the authenticated mobile WebUI over trusted HTTPS. A paired client has the rights of its Club session. Revoke the client from **Settings > WebUI > Authorized clients** to end server access. Clearing the device alone leaves the server session valid until it expires or is revoked.

The optional **Settings > WebUI > Remote pilot** uses a separate direct WebRTC data channel. Both browsers need a valid Club session and a private network path. The desktop or loopback owner chooses one conversation. Exchange the offer and answer through a trusted channel. Compare and confirm the verification code on both devices. Keep pairing text private because it can contain network addresses. Invitations expire after five minutes.

The channel carries activity status and Stop requests. A Stop request opens the conversation for review on the host. The owner must use the existing Stop control. Close the pilot on either side to end sharing. Pair again to reconnect. There is no hosted signaling service, public relay or TURN fallback.

## Runtime and recovery

File-backed SQLite clients use dedicated workers. Keep the server bundle, its shared modules and the SQLite worker together. Eligible assistant deltas append inside the projector transaction. The daemon waits for frame completion during catch-up. Idle detail views release large transcripts while retaining sidebar state and drafts. Reopening requests a fresh snapshot. Syntax highlighting and desktop bootstrap reads have bounded reuse or explicit invalidation.

Migration 071 adds separate daily accounting, checkpoint and capacity tables. Before an authorized upgrade, verify a complete release restore point in a separate directory. Test upgrades on a disposable copy. If recovery is necessary, keep the original state and restore a verified matching application and state snapshot only during an authorized offline window. A database copy alone omits client preferences, browser storage, attachments and other release data. Browser storage copied from a running app may span different points in time.
