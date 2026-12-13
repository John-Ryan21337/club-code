# Provider journal pressure benchmark

Run this opt-in benchmark from a disposable Club Code checkout with its usual dependencies installed. It uses synthetic events, a fresh database under the checkout's `.task-tmp` directory, and a loopback HTTP endpoint in the same process as the server persistence layer. The benchmark lowers its process priority and deletes the fixture database after SQLite closes.

```powershell
node scripts/benchmark-provider-journal.ts --label checkout
```

Use one benchmark process at a time. The default requests 120,000 publishes with a journal capacity of 50,000 rows and an aggregate 20-second replay budget from cursor 1. The caller finishes any in-progress page before checking the deadline again. Use `--events 128 --capacity 32 --replay-ms 500` for a smoke run. The benchmark sets its own journal capacity and SQLite contention deadline independently of release settings.

The producer attempts the full workload with the fixture consumer disconnected. When a revision exposes retention statistics and reports a pending publish, the runner pauses the producer and spends its replay budget through the current snapshot. It writes the cursor actually delivered in a fixture receipt and the production ingestion checkpoint in one SQLite transaction, then resumes submitting the same inputs. The runner shares the original replay budget across these pressure episodes and the final catch-up. The result includes admitted event count, each observed pressure snapshot, and remaining lag. Publish timing includes the brief wait to observe pressure and excludes replay and its checkpoint writes.

The default command-output fixture carries a Codex provider instance and matching native notification. The matched release comparison uses this default. Use `--legacy-events` only for the two older exploratory measurements, which used command-output fragments without that envelope.

## Compare revisions

Extract the same files at each exact commit into distinct directories within the benchmark checkout. Link each archive's workspace packages to that archive so Node resolves its contracts and shared code from the same revision. The archive uses the benchmark checkout's installed third-party dependencies. Compare lockfiles first and use matching dependencies if they differ.

```powershell
$revision = git rev-parse --verify '16246138^{commit}'
$short = $revision.Substring(0, 12)
$source = Join-Path (Get-Location).Path ".task-tmp/benchmark-source-$short"
$archive = "$source.tar"
New-Item -ItemType Directory -Path $source -ErrorAction Stop | Out-Null
git archive --format=tar "--output=$archive" $revision package.json apps/server/package.json apps/server/src packages/contracts packages/shared
if ($LASTEXITCODE -ne 0) { throw "git archive failed" }
tar -xf $archive -C $source
if ($LASTEXITCODE -ne 0) { throw "archive extraction failed" }
$scopedPackages = Join-Path $source 'node_modules/@cafecode'
New-Item -ItemType Directory -Path $scopedPackages -Force | Out-Null
foreach ($package in @('contracts', 'shared')) {
  New-Item -ItemType Junction -Path (Join-Path $scopedPackages $package) -Target (Join-Path $source "packages/$package") -ErrorAction Stop | Out-Null
}
node scripts/benchmark-provider-journal.ts --source-root $source --label $revision
```

On macOS and Linux, create symlinks for the same two workspace packages inside the extracted source directory. Run the same Node script with the same arguments.

## Read the result

- **Publish** measures sequential calls to the production persistent journal, including encoding and the revision's normal write and prune operations. The runner yields every 32 writes so both SQLite implementations have the same explicit opportunity to serve timers.
- **Replay** tracks the oldest retained row, initial and remaining lag, measured pages, cursor jumps, and three records for one exact thread and turn. The expected records are an early assistant delta, an assistant item completion, and a genuine turn completion. At the default size the latter two arrive at cursors 59,994 and 59,995. It verifies the type, source IDs, and payload values when those records are delivered. Reaching the boundary can coexist with explicitly counted disposable records or earlier unreported gaps.
- **Responsiveness** samples timer overshoot, loopback HTTP round-trip time, and process RSS at 50 ms intervals. It includes the database worker where the revision owns one. HTTP round-trip timing starts when the heartbeat callback runs, so read it alongside timer overshoot.
- **Contention** takes a second SQLite connection's write lock for a scheduled 60 ms, then runs one production journal publish with a 150 ms SQLite busy timeout. A blocked main event loop can delay the timer that releases the lock. This measures contention separately from the steady-state publish sample.
- **Index probe** times the historical oversized-row query for 12 cursors using a bound threshold, adds a matching partial index to the same disposable database, then repeats the bound and literal threshold variants. Revisions with journal metadata also report their production oversized lookup and the same lookup with metadata indexes disabled for the sample. It reports the query plans and one index build time. The synthetic payloads fit within the canonical size ceiling, so these samples measure searching a retained journal without a matching oversized row.

The workload exercises the persistent journal and SQLite client in one process. Provider history availability, projection correctness, and renderer behavior need separate end-to-end checks. The bounded replay reports the events delivered within its fixed budget.

The runner writes its measurement JSON after the workload and before the SQLite scope closes. Use Node for production-runtime measurements. Deno 2.9.9 can run the isolated workload but fails to close the worker's parent message port after native SQLite close. Its worker runs exit with an error after printing the JSON and provide no evidence of a successful production shutdown. The output identifies the host runtime through the `deno` field.

## Matched comparison on Node 24.18.0

On December 12, 2026, the same Windows host ran the installed revision's source and the upgraded journal in separate fixtures, one at a time. Both used the harness from `7807867b`, the default event envelope and the same 120,000 inputs. Each run used its own SQLite database. The benchmark measures the journal directly. It excludes renderer work, provider calls and HTTP replay sampling. Other host workloads were not controlled.

| Measure                       |            Release `16246138` |  Candidate `6153d957` |
| ----------------------------- | ----------------------------: | --------------------: |
| Watched records verified      |                           0/3 |                   3/3 |
| Remaining cursor lag          |                        44,920 |                     0 |
| Replay                        | 5,080 in 20.021 s, incomplete |    113,333 in 8.658 s |
| Writes/s                      |                        236.68 |                206.92 |
| Sampled write p95             |                      15.35 ms |              10.97 ms |
| Contended write               |           failed at 155.50 ms | succeeded in 84.90 ms |
| Peak process RSS              |                    232.82 MiB |            318.85 MiB |
| HTTP heartbeat p95 / failures |                962.24 ms / 10 |           3.43 ms / 0 |
| Timer drift p95               |                     292.41 ms |               1.09 ms |

Release replay jumped from cursor 1 to 70,001. None of the three records at 2, 59,994 and 59,995 survived. In the candidate, admission paused at 53,334 and 106,667 publishes to let the reader commit protected work. Replay verified all three records and the durable checkpoint reached 120,000. Every skipped cursor matched the count of disposable command-output records. The initial lag at the first read was 119,999 on the release and 53,333 on the candidate. The workload is identical, but admission control changes when the reader must run. The single-run measurements show a throughput and memory cost for the reliability and responsiveness gains.

The release's oversized search measured 36.894 ms at p95. An experimental partial index in that disposable database brought it to 0.040 ms. The candidate's indexed metadata lookup measured 0.0177 ms versus 4.594 ms with its metadata indexes disabled. Normal replay inspects only the next bounded page.

### Repeat measurement

The same harness and Node version ran again on `820c24b6`. It admitted 120,000 events at 243.72 writes per second with a write p95 of 10.36 ms. The two pauses occurred at the same points. Replay read 113,333 retained events in 7.057 seconds, verified all three watched records, accounted for 6,666 disposable skips, and durably acknowledged 120,000 with zero remaining lag. Replay page p95 was 14.63 ms. The contended write succeeded in 81.75 ms. The indexed metadata lookup took 0.0193 ms at p95. HTTP heartbeat p95 was 3.37 ms with no failures, timer drift p95 was 1.09 ms, and peak RSS reached 364.08 MiB.

A third run on `8415aec4` with the updated accounting and draft-plan schema admitted 347.27 events per second. Write p95 was 5.53 ms and page p95 was 5.49 ms. Replay took 4.235 seconds with the same two pauses, 113,333 records delivered, all three verified, 6,666 disposable skips and zero remaining lag. The contended write succeeded in 83.66 ms. The indexed lookup took 0.013 ms at p95, HTTP heartbeat p95 was 3.36 ms with no failures, and timer drift p95 was 1.08 ms. Peak RSS was 343.63 MiB.

The three candidate runs bracketed the release's write rate. All used more memory than the release and kept the HTTP heartbeat responsive. These runs do not establish a sustained write throughput improvement or a memory saving.

## Application recovery

From `apps/server`, set `CAFE_CODE_RUN_PROVIDER_FLOOD_E2E=1` for the test process and run the following command with an isolated temporary directory. To extend the flood from 100,000 to 500,000 command records, also set `CAFE_CODE_PROVIDER_FLOOD_SOAK=1`. This keeps the same retention window and deadlines.

```sh
node ../../node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts --maxWorkers 1 integration/providerFloodRecovery.e2e.test.ts --disableConsoleIntercept
```

At `72d3cd4a`, the fixture disconnected the authenticated event stream, interleaved 100,000 command deltas with lifecycle events from five conversations and a child agent, and delayed SQLite during reconnect. The reader fell 100,014 cursors behind with 49,838 retained rows. It bypassed 47,484 retained disposable output fragments while replaying protected events. The projected model recovered in 2.305 seconds. Peak sampled snapshot time was 201 ms and sampled RSS grew by 294 MiB. This fixture groups 100 writes per transaction, so its 3,739 output records per second cannot be compared with the single-write journal rate.

A repeat on `5ac65157` again fell 100,014 cursors behind and recovered in 2.621 seconds. The fixture admitted 3,738 command fragments per second, retained 49,838 records and bypassed 47,484 disposable fragments during replay. The slowest sampled snapshot took 202 ms and RSS grew by 277 MiB.

The test checks exact main, interrupted and child text, a single final projection per answer, the child detail view, still-running work, queued instructions, an approval and a user-input request. It rejects any outbound provider action. This is a synthetic service integration test. It uses neither production data nor an actual provider account.

## Exploratory baseline measurement

The `a00e5ae5` run used Windows and Node 24.18.0. It published 120,000 events at 332.5 events per second, with a sampled write p95 of 14.33 ms. The snapshot retained 50,000 records starting at cursor 70,001.

Replay from cursor 1 jumped silently to 70,001, skipping 69,999 events. Within the 20-second window it read 4,392 records and stopped 45,608 cursors behind the snapshot. Page p95 was 43.10 ms. The three selected records had already been pruned, including the genuine turn completion at cursor 59,995.

The contended write succeeded in 84.69 ms. Timer overshoot p95 was 1.20 ms, loopback HTTP p95 was 6.63 ms, and all heartbeat requests succeeded. Peak sampled process RSS was 245.1 MiB. These responsiveness samples span the run, including startup, replay, contention, and the native index probe.

The oversized-row lookup selected the owner/cursor index and took 38.502 ms at p95. Adding the partial index took 37.39 ms. SQLite then selected it for the same bound query and the literal-threshold variant, at p95 values of 0.040 ms and 0.014 ms respectively. These are single-run samples from a synthetic retained journal.

## Exploratory retention candidate measurement

The `cd548f01` journal candidate ran on the same Windows host under Deno 2.9.9. It admitted all 120,000 events at 263.4 events per second, with a sampled write p95 of 5.39 ms. It reached the 50,000-row cap twice, at 53,334 and 106,667 admitted events. Each episode kept all 50,000 protected records eligible for replay while waiting for the durable checkpoint.

The fixture recovered 113,333 records in 5.178 seconds of aggregate replay time, with a page p95 of 7.56 ms. Replay reached cursor 120,000 and verified the early delta, assistant item completion and genuine turn completion. The 6,666 skipped cursors matched the count of disposable records pruned. The fixture's persisted acknowledgment reached 120,000.

The contended write succeeded in 83.70 ms. Timer overshoot p95 was 2.29 ms, loopback HTTP p95 was 2.73 ms, and all heartbeat requests succeeded. Peak sampled process RSS was 216.3 MiB. The production metadata query used the partial index at 0.0144 ms p95, compared with 6.328 ms for the same metadata query with its indexes disabled. The benchmark printed these results before Deno's worker shutdown error.
