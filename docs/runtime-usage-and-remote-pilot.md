# Runtime, usage and remote pilot

## Check work in progress

Open **Task Atrium** in the sidebar. Choose the environment and project, then select a thread to see recent activity or open it. The environment overview includes usage for today when collection is on. The project filter and meeting privacy hide environment-wide totals.

When Codex or Claude delegates work, the parent conversation groups the native agents in the sidebar. Open an agent to inspect the available activity and give it a local display name. Older conversations can lack reply links. The group grants no execution rights. Its entries refer to native work under the parent. They do not start separate Club Code sessions.

## Select Persistent reasoning

1. In the main composer, select a Codex model that offers Persistent reasoning, such as hosted GPT-6.3 Astra.
2. Select **Persistent** beside the reasoning effort menu. The menu shows **Persistent** when the option is on.
3. Send your prompt. To change the effort for a later turn, select a different effort in the menu.

The button and the menu use the same saved effort. High remains the default when available. Persistent does not enable paid speed or change approval settings. It does not restart stopped work.

## Read cache and generation measurements

Open **Settings > Usage > Detailed token usage**. Choose a role and period, then select a day to inspect the counts. Older usage totals stay intact. Detailed records start with supported reports received after the upgrade.

- Cache reuse is cached input divided by total input. Total input includes fresh tokens, cache writes and cache reads. Reasoning tokens are part of output. Missing input data leaves the ratio unavailable.
- The **API rate calculator** uses the USD rates per million tokens you enter for one provider and model. Net savings compare charging all input at the fresh rate with charging reads and writes at their own rates. A negative result means the cache cost more. The estimate excludes unpriced records and cannot determine subscription charges, quota or actual billing.
- Codex reports primary and child counters separately when it can attribute them. A first cumulative reading after resume, rewind or child discovery can establish a baseline. Claude can include delegated work in primary usage. Compare models within the same coverage period. Detailed counts can differ from headline totals.
- The **tokens/s** indicator appears during a running Codex or Claude turn when Club can match reported output to its measured generation interval. It updates on provider observations. It can be absent during a short reply, before the first sample, or when timing is ambiguous. It excludes unrelated tool time where the provider exposes the boundary.
- Turning collection off pauses the totals. The server keeps replay checkpoints to avoid counting paused observations when collection resumes. If a database failure prevents a checkpoint and you change collection settings before a backend restart, replay uses the setting in effect at recovery.

Providers control prompt reuse. Club does not replay generated answers or reuse a previous tool result to answer a new request.

## Add an optional chat provider

### Gemini and Axiom

1. Install a trusted native CLI and sign in through that CLI. Use Antigravity CLI for Gemini or AxiomCLI for Axiom.
2. In **Settings > Providers**, add an instance. Enter the absolute path to the CLI executable. The status check verifies the file. Starting a chat verifies the protocol and access.
3. Select the instance, **Supervised** mode and ordinary chat in one project. Start with the CLI default model. Explicit model IDs require support from the CLI.

These instances use the Agent Client Protocol over standard input and output. They support streamed text and cancellation. Club denies client tool and permission requests. Review each CLI's own permissions and account costs before using it. Club does not manage billing, install tools, start these providers on discovery, or give them automatic title and commit generation work.

### Grok

In **Settings > Providers**, add the Grok API instance. Choose a model ID that your xAI account can access. Enter the API key in the instance's key field. Club stores it as a sensitive **XAI_API_KEY**. Explicitly allow paid API requests before sending a message. Use **Supervised** text chat.

This option sends messages to the xAI Responses API. It uses the completed turns in the current chat session for context. A session supports up to 12 exchanges, with a 32 KiB message limit and a 128 KiB request limit including history. Start a new chat when a limit is reached. It cannot use a Grok Build sign-in or resume an earlier CLI session. Stopping a turn closes Club's connection and ends that session. The provider can charge for a request even if you stop the turn or the connection fails. Check your usage before trying again. Club never retries an uncertain request automatically.

## Connect a phone or a second browser

The [Android pilot](../apps/android/README.md) opens the authenticated mobile WebUI over trusted HTTPS. A paired client has the rights of its Club session. Revoke the client from **Settings > WebUI > Authorized clients** to end server access. Clearing the device alone leaves the server session valid until it expires or is revoked.

The optional **Settings > WebUI > Remote pilot** uses a separate WebRTC data channel. Both browsers need separate valid sessions on the same Club server. The server checks that the viewer and owner are still authorized. The desktop or loopback owner chooses one conversation. Exchange the offer and answer through a trusted channel. Compare and confirm the verification code on both devices. Keep pairing text private because it can contain network addresses. Invitations expire after five minutes.

The channel carries activity status and Stop requests. A Stop request opens the conversation for review on the host. The owner must use the existing Stop control. Close the pilot on either side to end sharing. Pair again to reconnect. Direct mode needs a private network path. If the devices cannot connect directly, both operators can select TURN over TLS and supply their own trusted relay address, port and temporary credentials. The relay sees network metadata. Pairing text includes the relay address allocated to the peer. Club does not provide a hosted relay or switch connection modes automatically.

## Runtime and recovery

File-backed SQLite clients use dedicated workers. Keep the server bundle, its shared modules and the SQLite worker together. Eligible assistant deltas append inside the projector transaction. The daemon waits for frame completion during catch-up. Idle detail views release large transcripts while retaining sidebar state and drafts. Reopening requests a fresh snapshot. Syntax highlighting and desktop bootstrap reads have bounded reuse or explicit invalidation.

### What happens when delivery stalls

The supervisor and the daemon each keep a bounded SQLite journal. Each owner has a 50,000-row and 256 MiB budget for event payloads. SQLite files, indexes, receipts, checkpoints and write-ahead logs consume additional space. The consumer acknowledges only the portion it has stored. When protection fills a journal, producers wait for a durable checkpoint. An extended storage outage can therefore slow a provider. The runtime can sample identified Codex command output under pressure. It keeps approval, input, safety and lifecycle records separate from those fragments.

If a provider cannot acknowledge Stop promptly, look for **Stop confirmation pending** in the work log. The request may still reach the provider. A timeout does not prove that work ended. An unconfirmed stop keeps queued input from being released automatically. Claude waits for the original control reply and any unresolved queued inputs before accepting new input on that session. A session can stay blocked if the provider never confirms what happened. Club does not replay those inputs.

If Codex is still acknowledging a new turn, Stop waits for its exact identifier. Codex can keep waiting for confirmation after the caller's 25-second deadline. Until that operation settles, the session blocks new turns, steers and goal changes. A late receipt cannot retire a replacement session. If Codex reports that the active turn changed, Club logs the mismatch and leaves the new turn alone. It never redirects a rejected Stop or Steer to that turn.

The backend can reconnect and read committed events without submitting a prompt. It verifies retained native completion evidence against the thread, provider instance, turn, current projection and provider inventory. It leaves ambiguous sessions alone. Automatic text repair needs a trustworthy complete answer. A legacy gap without surviving evidence, an unsupported provider format or a payload over the supported size cannot be reconstructed safely. A pending manual handoff with unknown delivery stays pending until the operator resolves it. Recovery never accepts an approval or issues a tool call.

Health counters distinguish queued work, storage retries, skipped command fragments and suspected gaps. A cursor jump alone does not establish loss because the two journals can share one sequence. If a write fails, request displays retry in thread order. Rejected projections retain a bounded recovery history of up to 128 events or 16 MiB. An extended accounting outage can leave a gap in totals. Collection resumes from a conservative baseline so disabled usage stays excluded. See the [journal benchmark](provider-journal-pressure-benchmark.md) for reproducible measurements and limits.

### Upgrade and rollback

Migration 071 adds separate daily accounting, checkpoint and capacity tables. Migrations 072 through 074 record recovered terminal turns, unfinished plans, applied assistant cursors, pending request displays and failed projections. Before an authorized upgrade, verify a complete release restore point in a separate directory. Test upgrades on a disposable copy. If recovery is necessary, keep the original state and restore a verified matching application and state snapshot only during an authorized offline window. A database copy alone omits client preferences, browser storage, attachments and other release data. Browser storage copied from a running app may span different points in time.
