# TechDebt — Six-Hour Soak Supervisor Accelerated Validation Report

> **Important Limitation:** This validates the six-hour supervisor configuration and selected lifecycle behaviors over an actual **30-minute 15-second** controlled run (`--dry-run`, push disabled). **It does not establish six hours of continuous unattended execution. No six-hour soak completion is claimed.**

---

## 1. Validation Summary

| Parameter | Value |
| --- | --- |
| Primary Soak ID | `soak-accel-30m-20261223` |
| Circuit-Breaker Soak ID | `soak-accel-cb-20261223` |
| Validation Mode | Accelerated / controlled (`--dry-run`, no live SonarCloud or Tirion calls) |
| Configured Target Duration | **6 hours** (`21,600,000 ms`) |
| Actual Active Test Duration | **30m 15.004s** (`1,815,004 ms` across 2 segments) |
| Wall-Clock Span (incl. crash/resume gap) | **31m 25.382s** (`1,885,382 ms`; excluded gap: `70,378 ms`) |
| Heartbeat Interval / Count | `60,000 ms` / **30** real heartbeats (`15` + `15`) |
| Cycle Interval / Count | `120,000 ms` / **16** dry-run cycles (`16` succeeded, `0` failed, `0` blocked) |
| Terminal Status | `INTERRUPTED` (`CONTROLLED_SESSION_LIMIT`, never falsely marked `COMPLETED`) |
| Push Authorization / Auto-Merge | **Disabled** (`pushAuthorized: false`, `autoMerge: false`) |
| Evidence Root | [soak-accel-30m-20261223](file:///E:/project2/techdebt/reports/soaks/soak-accel-30m-20261223/soak-summary.json) |
| Circuit-Breaker Evidence | [soak-accel-cb-20261223](file:///E:/project2/techdebt/reports/soaks/soak-accel-cb-20261223/soak-summary.json) |

### Validation Matrix

| Capability | Status | Evidence |
| --- | --- | --- |
| Six-hour configuration & controlled stop | **Verified** | `targetDurationMs: 21600000`; stopped cleanly via `--max-session-ms 914880` as `INTERRUPTED` (did not falsely report `COMPLETED`). |
| Heartbeat and resource monitoring | **Tested** | 30 heartbeats emitted every ~60s; 46 resource samples logged (39 retained across rotated files) via `fs.promises.statfs`, zero threshold violations. |
| Checkpoint persistence | **Verified** | `49` atomic checkpoint JSON files persisted under `checkpoints/` (`lastCheckpointId: cp-0030-0016-2026-12-23T11-44-34-191Z`). |
| Restart and resume recovery | **Verified** | Real kill of Segment 1 PID `12024` (left `status: RUNNING`); unauthorized `--resume` rejected (exit `2`, SHA-256 unchanged, event logged); authorized `--resume` recovered stale lock via PID `17748`, preserved `startedAt`, `21600000`, `60000`, `120000`, excluded the `70,378 ms` offline gap, and ran Segment 2 to `1,815,004 ms`. |
| Log rotation & bounded storage | **Verified** | `--max-log-bytes 4096 --max-rotated-files 5`: `soak-events*.jsonl` rotated `4` times (5 files on disk, `66` lines / `19,145` bytes total); `resource-samples*.jsonl` rotated `6` times and pruned cleanly to 6 files (active + `.1`..`.5`, `46` lines / `26,158` bytes total). |
| Circuit breaker | **Tested** | Isolated real-clock session `soak-accel-cb-20261223` tripped `OPEN` with `openCount: 2`, honored `retry after 1s` (`lastRetryAfterMs: 1000`), wrote `3` failure artifacts, and terminated `FAILED` (`CIRCUIT_BREAKER_EXHAUSTED`). |
| Push authorization disabled | **Verified** | `--allow-push` and `--auto-merge` both exited `2`; `pushAuthorized: false`, `autoMerge: false` persisted in both sessions; `E:\project2\techdebt-soak\repo` untouched. |

---

## 2. Pre-Soak Build, Test & Safety Verification

- **`npm run build` (`tsc --noEmit`):** PASS (exit `0`) after adding optional `maxSessionMs` / `--max-session-ms` controlled-stop support to [soak-supervisor.ts](file:///E:/project2/techdebt/src/workflows/soak-supervisor.ts) and [soak-runner.ts](file:///E:/project2/techdebt/scripts/soak-runner.ts).
- **`npx vitest run tests/soak-runner.test.ts`:** **16/16 PASS** (`42.30s`), including mocked 6h `359` heartbeats (`1632ms`), real OS kill/restart recovery (`39934ms`), resume-defaults regression test 15, and `maxSessionMs` controlled-stop regression test 16.
- **CLI rejection checks:** `--allow-push` exit `2`, `--auto-merge` exit `2`.

---

## 3. Observed Timeline (`soak-accel-30m-20261223`)

| Timestamp (UTC) | Event | PID | Active `elapsedMs` | Notes |
| --- | --- | ---: | ---: | --- |
| `2026-12-23T11:13:08.809Z` | `soak_started` | `12024` | `0` | Segment 1 started (`targetDurationMs=21600000`, `dryRun=true`, `pushAuthorized=false`) |
| `2026-12-23T11:28:08.929Z` | Last Segment 1 heartbeat | `12024` | `900,120` | 15 heartbeats, 8 cycles, `events` rotations=2, `resourceSamples` rotations=3 |
| ~`11:28:33Z` | Controlled task kill | `12024` | `900,120` | Simulated abrupt crash; `soak-summary.json` remained `status: RUNNING` |
| `2026-12-23T11:28:56.825Z` | `resume_rejected_unauthorized` | `11188` | `900,120` | Exit `2`; `SUMMARY_UNCHANGED=True` (SHA-256 verified) |
| `2026-12-23T11:29:19.307Z` | `supervisor_recovered_from_crash` & `soak_resumed` | `17748` | `900,120` | Omitted duration/heartbeat/cycle flags; persisted `21600000` / `60000` / `120000` preserved |
| `2026-12-23T11:44:19.442Z` | Final heartbeat (#30) | `17748` | `1,800,255` | 30th real 60s heartbeat (`processRssMb=241.94`, `systemFreeRamMb=3006.29`) |
| `2026-12-23T11:44:34.191Z` | `soak_interrupted` | `17748` | `1,815,004` | `CONTROLLED_SESSION_LIMIT` (`maxSessionMs=914880`); exit `1` |

---

## 4. Artifact Inventory & Host Telemetry

### `soak-accel-30m-20261223` Files

- `soak-summary.json`: `2,544` bytes
- `soak-events.jsonl` (`3,796` B) + `.1` (`3,825` B), `.2` (`3,959` B), `.3` (`3,855` B), `.4` (`4,035` B) — `66` lines / `19,145` bytes written (`4` rotations)
- `resource-samples.jsonl` (`2,240` B) + `.1` (`3,902` B), `.2` (`3,908` B), `.3` (`3,931` B), `.4` (`4,059` B), `.5` (`4,068` B) — `46` lines / `26,158` bytes written (`6` rotations, bounded at 6 files total)
- `checkpoints/`: `49` files
- `failures/`: `0` files

### Resource Telemetry Observed (39 Retained Samples)

- **Process RSS:** `91.11 MB` min – `588.46 MB` max (final `241.94 MB`, cap `2,048 MB`)
- **System Free RAM:** `3,006.29 MB` min – `5,779.80 MB` max (cap `512 MB`)
- **E:\ Free Disk:** `129,376.88 MB` (cap `500 MB`)
- **Steady-State CPU:** `0.03%`
- **Host Battery (AC connected):** `12%` at start → `37%` at T+15m → `61%` at completion (`BatteryStatus=2`)

### `soak-accel-cb-20261223` Circuit-Breaker Session

- **Status:** `FAILED` (`CIRCUIT_BREAKER_EXHAUSTED: HTTP 429 Too Many Requests; retry after 1s`)
- **Config:** `targetDurationMs: 21600000`, `failureThreshold: 2`, `cooldownMs: 500`, `maxOpenCycles: 1`
- **Outcome:** `elapsedMs: 1162`, `cyclesAttempted: 3`, `cyclesFailed: 3`, `openCount: 2`, `lastRetryAfterMs: 1000`, `state: OPEN`, `failures/: 3`, `checkpoints/: 4`, `pushAuthorized: false`, `autoMerge: false`.

---

## 5. Minor Observation & Honest Limitations

1. **Not a six-hour soak:** Actual active runtime was `30m 15s` (`1,815,004 ms`). True 6-hour continuous unattended execution with live SonarCloud/Tirion workloads remains unexecuted and unclaimed.
2. **Dry-run execution only:** Live SonarCloud scans, Tirion code edits, and provider HTTP 429 backoffs were not executed during the 30-minute run (circuit breaker was tested in an isolated real-clock session using controlled failing cycles).
3. **Minor resume `diskTargets` polish item:** When `--repo-path` was omitted on Segment 2 `--resume`, `soak-summary.json` correctly preserved `repoPath: "E:\\project2\\techdebt-soak\\repo"`, while the second `diskTargets` sample checked `config.targetRepoPath` (`E:\project2\techdebt`, same `E:\` volume). Passing `--repo-path` on resume or defaulting `diskTargets` from `summary.repoPath` is a harmless follow-up improvement.
4. **Windows power/sleep settings:** Never modified automatically (`STANDBYIDLE`: AC `300s`, DC `180s`). AC power remained plugged in and no sleep gap occurred during the 30-minute run.
5. **CLI exit code on `maxSessionMs`:** Exits `1` because terminal status is `INTERRUPTED` (non-`COMPLETED`) without a `SIGINT`/`SIGTERM` signal.

---

## 6. Repository Integrity & Cleanup

- `E:\tmp-soak-accel`: removed (`TMP_CLEAN=True`).
- `E:\project2\techdebt`: exact same 17 pre-existing modified tracked files (`1729 insertions(+), 218 deletions(-)`). Only `src/workflows/soak-supervisor.ts`, `scripts/soak-runner.ts`, `tests/soak-runner.test.ts`, `reports/soaks/{soak-accel-30m-20261223,soak-accel-cb-20261223}/`, and this report were added/updated.
- `E:\project2\techdebt\visa_cert_test`: clean on `## main...origin/main`.
- `E:\project2\techdebt-soak\repo`: clean on `## main...origin/main`.
- Zero commits, pushes, PRs, merges, resets, or stashes performed.
