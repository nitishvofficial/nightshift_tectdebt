# TechDebt Features & Verification Status

Every capability is labeled honestly according to its actual verification level.

| Feature | Status | Evidence / Notes |
| --- | --- | --- |
| Live SonarCloud issue retrieval & pagination | **VERIFIED LIVE** | Production scan (`6` issues retrieved, `reports/sonar-scan-2026-12-22T10-15-01-178Z.json`) and dedicated test project (`AaKdndA5Pz3OZibH8xXj`). |
| Dedicated disposable E2E SonarCloud config | **VERIFIED LIVE** | `loadSonarE2ETestConfig` fails closed when missing or matching `SONARQUBE_PROJECT_KEY`. |
| Deterministic risk engine & auditability | **VERIFIED LIVE** | Rejected all 6 production issues (`CRITICAL BUG` + 5 `MAJOR CODE_SMELL`); naturally selected `javascript:S7773` (`MINOR CODE_SMELL`, confidence `0.94`, score `20`). |
| Omega Core 1.9.0 11-stage workflow | **VERIFIED LIVE** | Live run `phase6-1-live-2026-12-22T11-58-58-080Z` succeeded across all stages. |
| Omega checkpoint crash recovery | **TESTED WITH MOCKS** | Tested via fresh `TechDebtOrchestrator` instance resuming from disk-persisted Omega checkpoint (`tests/omega-orchestrator.test.ts`). |
| Tirion CLI autonomous repair (`gpt-4.1`) | **VERIFIED LIVE** | Repaired `math.mjs` in isolated branch `techdebt/aakdnda5pz3ozibh8xxj` (`exitCode: 0`, `16.2s`, 3 tool calls, valid JSON). |
| Shell-free Windows Node 24 `npm` & `sonar-scanner` | **VERIFIED LIVE** + **LOCAL TEST** | Uses bundled `npm-cli.js` and `jre/bin/java.exe` + `sonar-scanner-cli-*.jar` with `shell: false`, least-privilege env allowlists, and process-tree timeout termination (`taskkill /T /F` on Windows). |
| Independent pre-fix & post-fix tests and build | **VERIFIED LIVE** | Captured real exit codes, durations, and pass/fail flags separately from Tirion's self-reported text. |
| Git branch isolation, scoped commits & isolated push env | **VERIFIED LIVE** + **LOCAL TEMP REPO** | Never modifies `main`; `git commit --only` excludes unrelated files and scans file contents for secrets; `buildGitPushEnv` passes per-subprocess `GIT_CONFIG_*` without mutating `process.env`; never force-pushes. |
| Diff inspection (empty, untracked/staged secrets, destructive, hash) | **VERIFIED LIVE** + **LOCAL TEMP REPO** | Computes SHA-256 `diffHash`; inspects untracked/staged/modified contents for raw token prefixes and private keys; rejects `.env`/`.pem`/`.key`, truncated diffs, binary contents (skips NUL-byte binaries), destructive commands, and unexpected files. |
| SonarCloud CE-task polling & `analysisId` capture | **VERIFIED LIVE** | Polled `AaKdncwxqgBbS30DbZf7` (`main`) and `AaKduKyQmAPKbdyxu-jL` (PR #1) to `SUCCESS` with `analysisId`. |
| PR-scoped SonarCloud verification (`analyzedFiles` proof) | **VERIFIED LIVE** | Verified PR #1 (`nitishvofficial/techdebt-sonar-e2e`) with matching metadata, `analyzedFiles: ["math.mjs"]`, and `0` open/introduced issues. |
| Verified Fix Chain persistence (`0o600` JSON) | **VERIFIED LIVE** | Persisted at `reports/AaKdndA5Pz3OZibH8xXj-verified-fix-chain.json`. |
| Real GitHub PR creation (`VERIFIED_FIXED`-only) | **VERIFIED LIVE** | `nightshift-devtrack#1` (Phase 5) and `techdebt-sonar-e2e#1` (Phase 6.1/6.3), both non-draft, open, unmerged, `autoMerge: false`. |
| Multi-issue isolated campaign & duplicate prevention | **TESTED WITH MOCKS** | `tests/campaign-e2e.test.ts` covers multi-issue isolation, partial failure, transient-only retries, and duplicate skipping. |
| Morning Report (MD + JSON + Mermaid + risk breakdown) | **VERIFIED LIVE** | `reports/phase6-1-live-2026-12-22T11-58-58-080Z-morning-report.{md,json}`. |
| Provisional draft PR lifecycle & fail-closed GraphQL promotion | **VERIFIED LIVE** + **TESTED WITH MOCKS** | Live verified on `techdebt-sonar-e2e#2` (Phase 7.2); hardened in Phase 8.2 (`G-1`) to fail closed on missing/invalid `node_id`, closed/merged/still-draft states, and GraphQL errors with bounded transient retry. |
| Per-run v2 workflow store & legacy migration (`P-1`) | **TESTED LOCALLY** | `PerRunWorkflowStore` (`src/core/run-store.ts`) with atomic writes, non-destructive idempotent migration from `workflow-runs.json`, terminal `streamEvents` trimming, corrupt-record safety, and conservative `succeeded`-only archival. |
| Prompt-injection delimiting (`S-3`) | **TESTED WITH MOCKS** | JSON-delimited `BEGIN_UNTRUSTED_ISSUE_DATA` / `END_UNTRUSTED_ISSUE_DATA` with control-char stripping and length clamping (reduces risk; does not claim complete LLM immunity). |
| Safe-failure demo script (`scripts/demo-failures.ts`) | **LOCAL SCRIPT** | Exercises 6 safe-failure modes locally with zero network/API cost. |

## Known Limitations

- **SonarCloud free-tier non-`main` branch reads:** Return HTTP `403` (`"Organization is not allowed to access data from non main branches."`). TechDebt fails closed on branch mode and uses PR-scoped verification (`pullRequest=<key>`) on this tier.
- **PR-scoped vs post-merge `main` check:** SonarCloud PR analysis evaluates changed PR code rather than re-emitting baseline `main` issues. A post-merge `main` scan provides final confirmation after a human merges the PR.
- **Unattended 6-hour scheduled execution:** Not yet started / out of scope for Phase 8.2/8.3.
- **Distributed multi-host locking:** `withRepoLock` guarantees local OS/filesystem exclusivity only, not distributed locking across machines.
- **LLM prompt-injection immunity:** Prompt delimiting reduces exposure, but complete immunity cannot be guaranteed; deterministic gates remain the security boundary.
- **CLI verification mode:** Explicit `SONAR_VERIFICATION_MODE=branch|pull_request` is wired into CLI and campaign workflows (Phase 7.1). On the current SonarCloud free tier, `pull_request` is required because non-`main` branch issue reads return HTTP `403`.
