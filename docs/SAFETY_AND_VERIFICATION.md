# TechDebt Safety & Verification Architecture

## Core Invariant: Verified Fix Chain — *No Evidence, No Success*

`evaluateVerifiedFixChain` in `src/agents/quality-guardian.ts` enforces that a repair can receive `VERIFIED_FIXED` **only** when every mandatory evidence gate passes:

1. **Eligible risk assessment** (`CODE_SMELL`, `INFO`/`MINOR`, confidence ≥ `0.90`, no restricted security/destructive keywords or tags, no human approval required).
2. **Fix plan** with explicit `allowedFiles`.
3. **Passing pre-fix baseline** (`branch`, `commit`, `clean: true`, passing baseline tests, and passing baseline build when recorded).
4. **Successful Tirion execution** (`exitCode === 0`, `timedOut: false`).
5. **Valid Git diff** (non-empty, non-protected branch, zero unexpected files, no secret-like assignments, no destructive commands, SHA-256 `diffHash`).
6. **Passing independent post-fix tests** (Tirion's self-reported test text is never trusted).
7. **Passing independent TypeScript/build check**.
8. **Race-free SonarCloud verification**:
   - `triggered: true` and `resolved: true`.
   - `ceTaskStatus === "SUCCESS"` and non-empty `analysisId`.
   - Matching `projectKey` and repair `branch`.
   - Baseline `sonarEvidence.beforeIssueIds` and post-fix `sonarReanalysis.afterIssueIds` snapshots both present; introduced issues are **recomputed** deterministically from `beforeIssueIds` vs `afterIssueIds` (unioned with any reported arrays, never trusting caller-supplied empty arrays alone).
   - Non-empty `failureReason` always blocks `VERIFIED_FIXED`.
   - For PR-scoped analysis (`analysisScope === "pull_request"`): valid `repository`, `pullRequestKey`, matching `pullRequestBranch` & `pullRequestBase`, and non-empty `analyzedFiles` covering every changed file (prevents empty HTTP `200` issue lists from faking success).

Missing, failed, or ambiguous evidence produces `UNVERIFIED` (or `REJECTED` / `PENDING_APPROVAL` for ineligible issues).

## Safety Controls

| Risk | Mitigation |
| --- | --- |
| Direct edits or pushes to `main` | `isProtectedBranch` blocks `main`, `master`, `production`, and `prod` in branch creation, commit, push, and PR helpers. |
| Auto-merging unreviewed AI changes | `PullRequestResult.autoMerge` is typed as literal `false`; GitHub PR payloads never enable auto-merge. |
| Unverified PRs or draft leaks | `validateChainForPullRequest` rejects `FAILED`, `UNVERIFIED`, `PENDING_APPROVAL`, `REJECTED`, and `INTERRUPTED` chains (and re-checks all underlying evidence) before calling GitHub. |
| Sweeping unrelated user edits into commits | `commitBranchChanges` checks `allowedFiles`, rejects path traversal, and uses `git commit --only -m <msg> -- <files>` to leave pre-staged/unstaged/untracked unrelated files untouched. |
| Force-pushing | `pushIsolatedBranch` never passes `--force` or `--force-with-lease`. |
| Shell injection & Windows `.bat` `EINVAL` | `runCommand` enforces `shell: false`, validates arguments against null bytes, and resolves `npm` → `npm-cli.js` and `sonar-scanner` → bundled `java.exe` + CLI JAR directly. |
| Secret exposure & subprocess leaks | Tokens loaded strictly from env/`.env` (gitignored); `src/core/env.ts` applies least-privilege allowlists per subprocess (`Tirion`, tests/build, SonarScanner, Git); `pushIsolatedBranch` uses per-subprocess `GIT_CONFIG_*` env via `buildGitPushEnv` with zero global `process.env` mutation; `inspectGitDiff` and `commitBranchChanges` scan untracked/staged/modified file contents for `gh*_`, `github_pat_`, `sq*_`, `sk-`, private key headers, and secret-bearing paths (`.env`, `.pem`, `.key`, etc.) without printing matched values; errors redact token values; evidence JSON persisted atomically with mode `0o600`. |
| Prompt injection via issue text | `buildTirionPrompt` strips control characters, clamps field lengths, and separates authoritative `SYSTEM RULES` from a JSON-encoded `BEGIN_UNTRUSTED_ISSUE_DATA` / `END_UNTRUSTED_ISSUE_DATA` block. *(Mitigation only — deterministic safety gates enforce all final invariants.)* |
| Orphaned subprocesses on timeout | `terminateProcessTree` kills Windows process trees (`taskkill /PID <pid> /T /F`, shell-free, bounded 5s timeout) and POSIX detached process groups (`-pid`), with grace + hard-close settlement timers and `truncated` capture flag. |
| False-success GraphQL draft promotion | `finalizeProvisionalPullRequest` requires a valid `node_id`, verifies PR remains `open`, unmerged, and without `auto_merge`, checks GraphQL returns `isDraft === false`, and retries only transient `502`/`503`/`504`/network/timeout errors within `maxPromotionRetries`. |
| Concurrent local run corruption | `writeFileAtomic` + `readJsonValidated` + `withRepoLock` (`src/core/persistence.ts`) and per-run v2 storage (`src/core/run-store.ts`) prevent torn writes and overlapping local runs on the same repository. |
| Overwriting production SonarCloud data | `loadSonarE2ETestConfig` fails closed if `SONAR_E2E_TEST_PROJECT_KEY` is missing or matches `SONARQUBE_PROJECT_KEY` (case-insensitive). |
| False-positive empty SonarCloud responses | Every HTTP call checks `response.ok` (throws on `403`/`500`), polls CE to terminal state, checks PR metadata, and requires `analyzedFiles` proof. |
| Infinite retries / hangs | Bounded `ceMaxTransientRetries`, hard `cePollTimeoutMs`, `AbortSignal.timeout` on fetches, SIGTERM/SIGKILL timeouts on subprocesses; `401`/`403`/policy errors never retry. |

## Retroactive Integrity Example (Phase 6.1 → 6.2 → 6.3)

During Phase 6.2 live testing, our hardened `SonarQubeClient` caught an HTTP `403` (`"Organization is not allowed to access data from non main branches."`) that Phase 6.1's temporary script had silently swallowed because it didn't check `response.ok`. Rather than ignoring it, we documented the correction in `reports/PHASE_6_2_SONARCLOUD_RACE_FREE_REPORT.md`, hardened `SonarQubeClient` to fail closed, added PR-scoped verification with `analyzedFiles` proof in Phase 6.3, and re-verified PR #1 live (`CE SUCCESS`, `analysisId: aa7ff9f1-579c-41cc-986d-d33104dfedb8`, `analyzedFiles: ["math.mjs"]`).
