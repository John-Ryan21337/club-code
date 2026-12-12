# Provider journal pressure benchmark

Run this opt-in benchmark from a disposable Club Code checkout with its usual dependencies installed. It uses synthetic events, a fresh database under the checkout's `.task-tmp` directory, and a loopback HTTP endpoint in the same process as the server persistence layer. The benchmark lowers its process priority and deletes the fixture database after SQLite closes.

```powershell
node scripts/benchmark-provider-journal.ts --label checkout
```

Use one benchmark process at a time. The default requests 120,000 publishes with a journal capacity of 50,000 rows and an aggregate 20-second replay budget from cursor 1. The caller finishes any in-progress page before checking the deadline again. Use `--events 128 --capacity 32 --replay-ms 500` for a smoke run. The benchmark sets its own journal capacity and SQLite contention deadline independently of release settings.

The producer attempts the full workload with the fixture consumer disconnected. When a revision exposes retention statistics and reports a pending publish, the runner pauses the producer and spends its replay budget through the current snapshot. It writes the cursor actually delivered in a fixture receipt and the production ingestion checkpoint in one SQLite transaction, then resumes submitting the same inputs. The runner shares the original replay budget across these pressure episodes and the final catch-up. The result includes admitted event count, each observed pressure snapshot, and remaining lag. Publish timing includes the brief wait to observe pressure and excludes replay and its checkpoint writes.

The default command-output fixture carries a Codex provider instance and matching native notification. Use `--legacy-events` with each revision to reproduce the measurements below, which used command-output fragments without that envelope.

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

## Baseline measurement

The `a00e5ae5` run used Windows and Node 24.18.0. It published 120,000 events at 332.5 events per second, with a sampled write p95 of 14.33 ms. The snapshot retained 50,000 records starting at cursor 70,001.

Replay from cursor 1 jumped silently to 70,001, skipping 69,999 events. Within the 20-second window it read 4,392 records and stopped 45,608 cursors behind the snapshot. Page p95 was 43.10 ms. The three selected records had already been pruned, including the genuine turn completion at cursor 59,995.

The contended write succeeded in 84.69 ms. Timer overshoot p95 was 1.20 ms, loopback HTTP p95 was 6.63 ms, and all heartbeat requests succeeded. Peak sampled process RSS was 245.1 MiB. These responsiveness samples span the run, including startup, replay, contention, and the native index probe.

The oversized-row lookup selected the owner/cursor index and took 38.502 ms at p95. Adding the partial index took 37.39 ms. SQLite then selected it for the same bound query and the literal-threshold variant, at p95 values of 0.040 ms and 0.014 ms respectively. These are single-run samples from a synthetic retained journal.

## Retention candidate measurement

The `cd548f01` journal candidate ran on the same Windows host under Deno 2.9.9. It admitted all 120,000 events at 263.4 events per second, with a sampled write p95 of 5.39 ms. It reached the 50,000-row cap twice, at 53,334 and 106,667 admitted events. Each episode kept all 50,000 protected records eligible for replay while waiting for the durable checkpoint.

The fixture recovered 113,333 records in 5.178 seconds of aggregate replay time, with a page p95 of 7.56 ms. Replay reached cursor 120,000 and verified the early delta, assistant item completion and genuine turn completion. The 6,666 skipped cursors matched the count of disposable records pruned. The fixture's persisted acknowledgment reached 120,000.

The contended write succeeded in 83.70 ms. Timer overshoot p95 was 2.29 ms, loopback HTTP p95 was 2.73 ms, and all heartbeat requests succeeded. Peak sampled process RSS was 216.3 MiB. The production metadata query used the partial index at 0.0144 ms p95, compared with 6.328 ms for the same metadata query with its indexes disabled. The benchmark printed these results before Deno's worker shutdown error.
