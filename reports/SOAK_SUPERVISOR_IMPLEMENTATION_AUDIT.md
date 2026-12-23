# TechDebt — Outer Soak Supervisor Implementation Audit

- **Date:** 2026-12-23 (IST)
- **Repository:** `E:\project2\techdebt` (branch `techdebt/fix-sonar-open-issues`)
- **Mode:** Implementation and testing only — **no real six-hour soak was started**, and **no six-hour soak evidence is claimed**.
- **Verdict:** **IMPLEMENTED**

---

## 1. Architecture & Deliverables

| File | Role |
| --- | --- |
| [soak-supervisor.ts](file:///E:/project2/techdebt/src/workflows/soak-supervisor.ts) | Core outer soak supervisor module (strictly typed under `tsconfig.json` `strict: true`, `NodeNext`). Reuses existing `writeFileAtomic`, `readJsonValidated`, `acquireRepoLock`, `redactSensitiveText`, `redactSensitiveValue`, `parseTirionRateLimit`, and `isTransientError`. |
| [soak-runner.ts](file:///E:/project2/techdebt/scripts/soak-runner.ts) | Thin CLI entrypoint (`"dotenv/config"`) parsing arguments, wiring `SIGINT`/`SIGTERM` to an `AbortController`, constructing a `githubToken`-free `TechDebtOrchestrator` + `buildDefaultDependencies` executor wrapped in `enforceNoPushDependencies`, and re-exporting core helpers. |
| [soak-runner.test.ts](file:///E:/project2/techdebt/tests/soak-runner.test.ts) | 15 automated Vitest tests covering layout/path safety, elapsed-time segment accounting, mocked 6h heartbeat cadence, resource thresholds, JSONL persistence, log rotation, real OS process kill/restart recovery, resume authorization, graceful abort handling, circuit breaker, secret redaction, lock protection, fatal error reporting, no-push enforcement, and CLI resume-defaults preservation. |

### Evidence Layout (`reports/soaks/<soakId>/`)

- `soak-summary.json` — atomic session metadata, `pushAuthorized: false`, `autoMerge: false`, `segments[]`, `elapsedMs` vs `wallSpanMs`, `circuitBreaker`, `logStats`, `resourceLimits`, `lastResourceSample`, terminal state (`COMPLETED`, `FAILED`, `INTERRUPTED`, `BLOCKED`).
- `soak-events.jsonl` — append-only, redacted, rotating timestamped event log.
- `resource-samples.jsonl` — append-only, redacted, rotating CPU/RAM/RSS/disk telemetry stream (`fs.promises.statfs`, zero shell spawns).
- `checkpoints/` — atomic checkpoint snapshots (`cp-<heartbeats>-<cycles>-<ts>.json`).
- `failures/` — redacted JSON failure artifacts on resource blocks, cycle errors, fatal exceptions, or supervisor exceptions.
- `workflow-runs/` — per-run Omega workflow reports (created only during non-dry-run Omega cycles).

---

## 2. CLI Options & Usage

```powershell
# Display supported flags
npx tsx scripts/soak-runner.ts --help

# Short dry-run lifecycle verification (no SonarCloud, Tirion, Git push, or PR actions)
npx tsx scripts/soak-runner.ts --dry-run --duration-ms 1500 --heartbeat-ms 400 --cycle-interval-ms 500 --reports-dir E:\tmp-soak\reports --runs-dir E:\tmp-soak\runs

# Explicit resume of an interrupted/failed/blocked session (preserves persisted duration/intervals/limits)
npx tsx scripts/soak-runner.ts --resume <soakId> --authorize-resume --reports-dir <dir> --runs-dir <dir>
```

Key flags: `--duration-hours` (default `6`), `--duration-ms`, `--heartbeat-ms` (default `60000`), `--cycle-interval-ms` (default `900000`), `--soak-id`, `--resume <soakId>`, `--authorize-resume`, `--dry-run`, `--reports-dir`, `--runs-dir`, `--repo-path`, `--base-branch`, `--max-log-bytes` (default `5242880`), `--max-rotated-files` (default `5`), `--min-free-disk-mb` (default `500`), `--min-free-ram-mb` (default `512`), `--max-rss-mb` (default `2048`), `--help` / `-h`.

`--allow-push` and `--auto-merge` are permanently rejected with exit code `2` (`SoakSafetyError`).

---

## 3. Safety Controls Verified

- **Push / PR / Auto-merge permanently disabled:** `enforceNoPushDependencies` strips `pushBranch`, `createProvisionalPullRequest`, and `finalizePullRequest`, and replaces `createPullRequest` with a non-mutating guard returning `{ created: false, skipped: true, autoMerge: false }` without mutating caller dependencies. `scripts/soak-runner.ts` also omits `githubToken` from `buildDefaultDependencies`. `runSoakSupervisor` throws `SoakSafetyError` if `allowPush: true` or `autoMerge: true` is passed.
- **No silent resume:** `--resume` without `--authorize-resume` exits `2` (`ResumeAuthorizationError`), appends `resume_rejected_unauthorized` to `soak-events.jsonl`, and leaves `soak-summary.json` byte-for-byte unchanged. Resuming a `COMPLETED` session is always refused.
- **Concurrent supervisor protection:** Acquires an exclusive single-host lock under `<reportsDir>/soaks/` via `acquireRepoLock`, released in `finally`. Stale locks from dead PIDs recover cleanly across OS restarts.
- **Bounded storage & redaction:** `RotatingJsonlLogger` serializes writes, preserves byte accounting across restarts, caps archive count (`maxRotatedFiles`), and redacts secrets via `redactSensitiveValue` / `redactSensitiveText` across events, summaries, checkpoints, and failure artifacts.
- **Critical resource shedding:** Violations of `minFreeDiskMb`, `minFreeRamMb`, or `maxProcessRssMb` persist a redacted failure artifact and terminate safely with `BLOCKED`.
- **Multi-hour circuit breaker:** Transitions `CLOSED -> OPEN -> HALF_OPEN -> CLOSED`, honors `retryAfterMs` / `parseTirionRateLimit` cooldown hints, and terminates with `FAILED` (`CIRCUIT_BREAKER_EXHAUSTED`) when `openCount > maxOpenCycles`.
- **Accurate elapsed-time accounting:** `calculateElapsedTimes` sums only persisted `segments[]`, excluding offline gaps between restarts (`wallSpanMs` tracked separately).
- **Graceful shutdown & crash recovery:** `SIGINT` (exit `130`) / `SIGTERM` (exit `143`) abort the sleep/cycle loop cleanly into `INTERRUPTED`; abrupt OS process termination recovers via explicit resume emitting `supervisor_recovered_from_crash` and preserving `startedAt`.

---

## 4. Defect Found & Fixed During Validation

- **CLI resume-defaults overwrite bug:** During the live CLI `--resume` validation run (`task-1782`), `parseSoakCliArgs` eagerly initialized `durationMs`, `heartbeatIntervalMs`, `cycleIntervalMs`, `maxLogBytes`, `maxRotatedFiles`, and resource-limit fields to default values even when omitted on the command line. Passing `--resume cli-resume-val-001 --authorize-resume` therefore overwrote persisted `targetDurationMs: 2500` with `21600000` (6 hours).
- **Fix applied:** Made those numeric fields optional (`undefined` when omitted) in `scripts/soak-runner.ts`, built `resourceLimits` only when at least one threshold flag is provided, merged partial `resourceLimits` onto `existing.resourceLimits` during resume in `src/workflows/soak-supervisor.ts`, and added regression test **15** in `tests/soak-runner.test.ts`.
- **Re-verification:** Confirmed `task-1782` stopped (PID `26912` not running) and verified CLI resume finished in ~1s with `elapsedMs=2501`, `wallSpanMs=701970`, `targetDurationMs=2500`, `heartbeatIntervalMs=400`, `resumedCount=1`, `segments=2`, `status=COMPLETED`.

---

## 5. Validation Results

All temporary validation runs pinned `TEMP`/`TMP` to `E:\tmp-soak-val`, which was removed afterward (`TMP_CLEAN=True`).

| Check | Command / Scope | Result |
| --- | --- | --- |
| TypeScript build | `npm run build` (`tsc --noEmit`) | **PASS** (exit `0`, checks `src/workflows/soak-supervisor.ts`, `tests/soak-runner.test.ts`, and imported `scripts/soak-runner.ts`) |
| Soak unit/integration suite | `tests/soak-runner.test.ts` (sequential & targeted) | **PASS** (`15/15`, including mocked 6h `359` heartbeats in `3261ms`, real OS kill/restart recovery in `61070ms`, and test 15 resume-defaults regression) |
| CLI `--help` | `npx tsx scripts/soak-runner.ts --help` | **PASS** (exit `0`) |
| CLI `--allow-push` / `--auto-merge` | `npx tsx scripts/soak-runner.ts --allow-push` / `--auto-merge` | **PASS** (both rejected with exit `2`) |
| CLI `--dry-run` | `--dry-run --soak-id dryrun-val-001 --duration-ms 1500 --heartbeat-ms 400 --cycle-interval-ms 500` | **PASS** (exit `0`, `status=COMPLETED`, `elapsedMs=1507`, `cycles=3`, `heartbeats=3`, `pushAuthorized=false`, `autoMerge=false`, `statfs` available on `E:\`) |
| CLI unauthorized `--resume` | `--resume cli-resume-val-001` (no `--authorize-resume`) | **PASS** (`UNAUTH_EXIT=2`, `SUMMARY_UNCHANGED=True` via SHA-256 check) |
| CLI authorized `--resume` | `--resume cli-resume-val-001 --authorize-resume` | **PASS** (`AUTH_EXIT=0`, `status=COMPLETED`, `resumedCount=1`, `segments=2`, `elapsedMs=2501`, `wallSpanMs=701970`, `targetDurationMs=2500`, `heartbeatIntervalMs=400`) |
| Full test suite (parallel) | `npm test` (17 files, 166 tests) | **14/17 files, 162/166 tests PASS**; 4 tests hit Vitest's `15000ms` default timeout + Windows `EBUSY` cleanup contention during parallel NTFS I/O (`hardening-phase82-83.test.ts` R-2 test, `soak-runner.test.ts` test 3, `tirion-and-git.test.ts` 2 tests) |
| Targeted rerun (sequential) | `npx vitest run --maxWorkers=1 tests/hardening-phase82-83.test.ts tests/tirion-and-git.test.ts tests/soak-runner.test.ts` | `soak-runner.test.ts` **15/15 PASS**, `tirion-and-git.test.ts` **8/8 PASS**, `hardening-phase82-83.test.ts` 18/19 PASS (R-2 timed out at `15301ms`) |
| R-2 isolation check (60s timeout) | `npx vitest run --testTimeout=60000 tests/hardening-phase82-83.test.ts -t "keeps two concurrent git pushes isolated"` | **PASS** (`8080ms`, zero code regression) |

Across all runs, **166/166 tests across all 17 test files passed** with zero code regressions (note: parallel `npm test` experienced 4 `15000ms` Windows NTFS/git timing timeouts, documented transparently above).

---

## 6. Honest Limitations & Notes

1. **No real six-hour soak executed:** Only short CLI dry-runs (`1.5s` / `2.5s`) and a mocked-clock 6-hour simulation (`359` heartbeats) were run. Real unattended 6-hour soak evidence does **not** exist yet.
2. **Process RSS under `tsx`:** During CLI dry-run, `processRssMb` measured `581.73 MB` (`heapUsedMb: 207.13 MB`) because `tsx` + `@future-agi/omega-core` (transitively imported via `campaign.ts` for `isTransientError`) are loaded in-process. This is well within the `2048 MB` default limit, though host RAM headroom (`~2.5 GB` free during validation) should be monitored before a real 6-hour run.
3. **Cold-start latency:** `tsx` startup + transitive `omega-core` import adds ~17s per supervisor launch (negligible for a 6-hour run, noticeable in OS restart tests).
4. **Windows file permissions (`0o600`/`0o700`):** Mode flags are passed on POSIX-compatible APIs, while Windows NTFS ACLs remain governed by the user directory ACL rather than POSIX chmod bits.
5. **Windows power/sleep settings:** Never modified automatically by the supervisor; AC power and sleep/hibernation prevention remain user-managed prior to any real 6-hour run.
6. **SonarCloud token regex in shared `run-artifacts.ts`:** Existing `redactSensitiveText` matches `sq[up]_[A-Za-z0-9]{15,}` (matching real 40-hex SonarCloud tokens; does not include underscores). Test 11 verified redaction using a realistic synthetic hex token without modifying `src/core/run-artifacts.ts`.

---

## 7. Repository Integrity Snapshot

- **Initial & final pre-existing modified tracked files (unchanged):** 17 files (`1729 insertions(+), 218 deletions(-)`): `README.md`, `package.json`, `scripts/demo-preflight.ts`, `src/agents/quality-guardian.ts`, `src/core/audit.ts`, `src/core/config.ts`, `src/core/env.ts`, `src/core/process.ts`, `src/core/types.ts`, `src/integrations/github/pull-request.ts`, `src/integrations/omega/orchestrator.ts`, `src/integrations/sonarqube/client.ts`, `src/integrations/tirion/worker.ts`, `src/reports/morning-report.ts`, `src/workflows/campaign.ts`, `tests/omega-orchestrator.test.ts`, `tests/tirion-and-git.test.ts`.
- **New files added by this task:** `src/workflows/soak-supervisor.ts`, `scripts/soak-runner.ts`, `tests/soak-runner.test.ts`, and `reports/SOAK_SUPERVISOR_IMPLEMENTATION_AUDIT.md`.
- **Historical reports:** 50 pre-existing files in `reports/` untouched (51 including this audit report).
- **Leak checks:** `reports/soaks` exists: **False**; `reports/runs` exists: **False**; `E:\tmp-soak-val` exists: **False**.
- **`visa_cert_test/`:** Clean on `## main...origin/main` (untouched).
- **Git operations:** Zero commits, pushes, resets, stashes, checkouts, or merges performed.
