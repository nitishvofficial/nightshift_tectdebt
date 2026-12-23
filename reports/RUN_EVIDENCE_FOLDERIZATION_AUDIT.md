# TechDebt — Per-Run Evidence Folderization Audit

- **Date:** `2026-12-23`
- **Repository:** `E:\project2\techdebt` (branch `techdebt/fix-sonar-open-issues`)
- **Status:** **`PASS`** (all active artifact writers routed to `reports/runs/<run-id>/`, UI hydration supports both per-run folders with precedence and legacy flat historical files read-only, 16/16 test files & 151/151 tests passing, `npm run build` passing)
- **Safety Scope:** Zero commits, pushes, branches, PRs, merges, or workflow executions; zero edits to `visa_cert_test/`; zero modifications/moves/deletions to historical reports; no claim of six-hour soak or production readiness.

---

## 1. Initial vs Final Git Status Comparison

### Initial Git Status (captured before edits)
- Branch: `techdebt/fix-sonar-open-issues`
- Modified (14): `README.md`, `package.json`, `scripts/demo-preflight.ts`, `src/core/audit.ts`, `src/core/config.ts`, `src/core/env.ts`, `src/core/process.ts`, `src/core/types.ts`, `src/integrations/github/pull-request.ts`, `src/integrations/omega/orchestrator.ts`, `src/integrations/sonarqube/client.ts`, `src/integrations/tirion/worker.ts`, `src/reports/morning-report.ts`, `tests/tirion-and-git.test.ts`
- Untracked (11 entries): `.qa-reports/`, `LICENSE`, `reports/` (49 files), `src/core/run-artifacts.ts` (25-line incomplete draft), `src/ui/`, `tests/github-pr-lifecycle.test.ts`, `tests/path-sanitization.test.ts`, `tests/process-restart-recovery.test.ts`, `tests/stabilization.test.ts`, `tests/ui-server.test.ts`, `visa_cert_test/`, `viteconfig` *(12 untracked entries total including `src/core/run-artifacts.ts`)*

### Final Git Status (after implementation & verification)
- Branch: `techdebt/fix-sonar-open-issues`
- Additional modified tracked files (3): `src/agents/quality-guardian.ts`, `src/workflows/campaign.ts`, `tests/omega-orchestrator.test.ts` (plus updates to already-modified `src/core/audit.ts`, `src/integrations/omega/orchestrator.ts`, `src/reports/morning-report.ts`)
- Additional untracked file (1): `tests/run-evidence-folderization.test.ts` (plus completed `src/core/run-artifacts.ts`, updated `src/ui/`, and this audit report `reports/RUN_EVIDENCE_FOLDERIZATION_AUDIT.md`)
- `reports/runs/` leak check: **`False`** (no test runs polluted `E:\project2\techdebt\reports/runs/`)
- `reports/` historical file count before adding this audit: **`49`** (all preserved untouched)
- `visa_cert_test/` status: **`## main...origin/main`** (clean, untouched)
- All pre-existing modified and untracked files were preserved without `git reset`, `git clean`, `git checkout`, or `stash`.

---

## 2. Files Changed and Why

| File | Change Summary |
| --- | --- |
| `src/core/run-artifacts.ts` | Replaced incomplete draft with canonical shared path resolver (`resolveRunArtifactPaths`, `resolveCategoryArtifactPath`, `resolveLegacyRunArtifactPaths`), strict `runId`/filename containment, lazy root-only directory creation (`ensureRunRootDirectory`), comprehensive secret redaction (`redactSensitiveText`, `redactSensitiveValue` with DFS cycle-safe `WeakSet`), atomic category/summary/chain writers, `inspectRunArtifacts` (per-run precedence + legacy fallback), and `renderRunSummaryMarkdown` (with explicit warning banners for `UNVERIFIED`/`FAILED`/`CANCELLED`). |
| `src/core/audit.ts` | Routed `AuditLogger` to `<reportsRoot>/runs/<run-id>/audit.jsonl`; removed unawaited constructor directory creation; applied `redactSensitiveValue` before append; writes with `mode: 0o600` (`mkdir` `0o700`); propagates write errors. |
| `src/reports/morning-report.ts` | Updated `writeMorningReport` to redact payloads & Markdown, write `morning-report.md`, `morning-report.json`, and `run-summary.md` atomically inside `<reportsDir>/runs/<run-id>/`, and return `{ runDir, summaryPath, markdownPath, jsonPath }`. |
| `src/agents/quality-guardian.ts` | Extended `persistVerifiedFixChain` with optional `{ runId, extraSecrets, renameImpl }` to write `<reportsDir>/runs/<run-id>/verified-fix-chain.json` when `runId` is given, while preserving redacted atomic 2-arg backward compatibility for legacy callers. |
| `src/integrations/omega/orchestrator.ts` | Switched `AuditLogger` to `ctx.reportsDir` (putting `audit.jsonl` inside the run folder), passed `{ runId: ctx.runId }` to all 4 `persistEvidence` / `persistVerifiedFixChain` call sites, persisted real category artifacts lazily (`sonarcloud/baseline-scan.json`, `sonarcloud/reanalysis.json`, `execution/run-metadata.json`, `execution/risk-analysis.json`, `execution/fix-plan.json`, `execution/baseline.json`, `execution/checkpoint-summary.json`, `tirion/execution.json`, `verification/{tests,build,diff}.json`, `github/{provisional-pr,pull-request}.json`) in both `executeRun` and `executeResume`. |
| `src/workflows/campaign.ts` | Switched campaign `AuditLogger` to `options.reportsDir`; updated `hasVerifiedEvidenceFile` to check `reports/runs/*/verified-fix-chain.json` first and legacy flat `<issueId>-verified-fix-chain.json` second; persisted `execution/campaign-outcomes.json` into the campaign's run folder on both error and completion paths. |
| `src/ui/run-manager.ts` | Separated `reportsDir` (read) and `writeReportsDir` (writes to `<reportsDir>/runs/<run-id>/` in production and `<workspaceRoot>/reports/runs/<run-id>/` in temp-workspace unit tests); persisted `execution/failure.json` + `run-summary.md` on run errors; rewrote `hydratePersistedRuns()` for per-run precedence + read-only legacy fallback without rewriting old files; preserved `FAILED` and `UNVERIFIED` statuses; added allowlisted `readRunArtifact(runId, key)`. |
| `src/ui/server.ts` | Added `GET /api/runs/:runId/artifacts` (availability + paths metadata) and `GET /api/runs/:runId/artifacts/:key` (redacted content or `404` when unavailable). |
| `src/ui/public/index.html`, `app.js`, `styles.css` | Added Run Evidence Folder panel inside Section 6 showing storage format badge (`PER-RUN` / `LEGACY`), folder path, and interactive per-artifact buttons explicitly labeled `Available` / `Unavailable` (disabled when unavailable). |
| `tests/omega-orchestrator.test.ts` | Updated line 175 assertion from legacy flat `SMELL-E2E-1-verified-fix-chain.json` to `resolveRunArtifactPaths(reportsDir, "e2e-full-001").verifiedFixChain`. |
| `tests/run-evidence-folderization.test.ts` | Added 12 comprehensive regression tests covering every required folderization, isolation, atomicity, redaction, recovery, API, status, legacy hydration, and precedence behavior. |

---

## 3. Old-to-New Persistence Path Mapping

| Artifact | Legacy Flat Path (Read-Only Fallback) | New Canonical Per-Run Path |
| --- | --- | --- |
| Run summary | *(did not exist)* | `reports/runs/<run-id>/run-summary.md` |
| Morning Report (Markdown) | `reports/<run-id>-morning-report.md` | `reports/runs/<run-id>/morning-report.md` |
| Morning Report (JSON) | `reports/<run-id>-morning-report.json` | `reports/runs/<run-id>/morning-report.json` |
| Audit log (JSONL) | `<runsDir>/<run-id>.audit.jsonl` (or `reports/<run-id>.audit.jsonl` for copied UI runs) | `reports/runs/<run-id>/audit.jsonl` |
| Verified Fix Chain | `reports/<issue-id>-verified-fix-chain.json` | `reports/runs/<run-id>/verified-fix-chain.json` |
| Execution metadata | *(not persisted separately)* | `reports/runs/<run-id>/execution/{run-metadata,risk-analysis,fix-plan,baseline,checkpoint-summary,campaign-outcomes,failure}.json` |
| SonarCloud evidence | *(embedded in chain/report only)* | `reports/runs/<run-id>/sonarcloud/{baseline-scan,reanalysis}.json` |
| Tirion evidence | *(embedded in chain only)* | `reports/runs/<run-id>/tirion/execution.json` |
| Verification evidence | *(embedded in chain only)* | `reports/runs/<run-id>/verification/{tests,build,diff}.json` |
| GitHub PR evidence | *(embedded in chain only)* | `reports/runs/<run-id>/github/{provisional-pr,pull-request}.json` |

Category subdirectories are created **lazily only when an actual artifact is written**; unexecuted stages never produce empty folders or fabricated artifacts.

---

## 4. UI Hydration Compatibility & Optional Legacy Migration Plan

- **Pass 1 (highest precedence):** Scans `<writeReportsDir>/runs/` and `<reportsDir>/runs/` for `<run-id>` directories containing `morning-report.json` or `execution/failure.json`. Hydrates with `evidence.format = "per-run"`.
- **Pass 2 (backward-compatible read-only):** Scans `<reportsDir>` for legacy `ui-*-morning-report.json` files. Skips any `runId` already hydrated in Pass 1 (ensuring strict new-format precedence when both formats exist). Hydrates with `evidence.format = "legacy"` without modifying, moving, or rewriting any file.
- **API endpoints:**
  - `GET /api/runs/:runId/artifacts` returns actual availability (`available: boolean`, `path`, `files`) for every artifact slot.
  - `GET /api/runs/:runId/artifacts/:key` returns redacted contents for allowlisted keys (`summary`, `morning-md`, `morning-json`, `audit`, `verified-fix-chain`, `execution`, `sonarcloud`, `tirion`, `verification`, `github`) or `404` when unavailable.
- **Optional, separately reviewed migration plan for old flat reports (NOT executed):**
  1. Take a checksummed backup copy of `reports/` before any reorganization.
  2. For each legacy `ui-*-morning-report.json` (and paired `.md`, `.audit.jsonl`, and matching issue `verified-fix-chain.json`), copy—never move initially—into `reports/runs/<run-id>/` using the canonical filenames above.
  3. Verify byte-for-byte SHA-256 parity and confirm `hydratePersistedRuns()` reports `format: "per-run"` with identical status, PR links, and diffs.
  4. Only after manual sign-off, archive legacy flat files into a dated `reports/legacy-archive/` folder rather than deleting them.

---

## 5. Build & Test Verification Results

- **Environment note:** Because `C:` had only `0.01 GB` free during verification, `npm test` ran with `TEMP` and `TMP` pinned to `E:\tmp-vitest-td` (removed cleanly afterward).
- **Initial run caught & fixed 1 defect:** `redactSensitiveValue` kept visited objects in a `WeakSet` permanently instead of removing them in `finally`, causing shared DAG array references (e.g., `analysis.selected[0].reasons` shared with `analysis.assessments[0].reasons`) to serialize as `"[CIRCULAR]"`. Fixed in `src/core/run-artifacts.ts` by calling `seen.delete(value)` in `finally`.
- **TypeScript Build (`npm run build` / `tsc --noEmit`):** **PASS** (exit `0`, 0 errors)
- **Full Vitest Suite (`npm test`):** **PASS — `16/16` test files, `151/151` tests passed, `0` failed, `76.63s`** (exit `0`):
  - `tests/run-evidence-folderization.test.ts`: **12/12 PASS** (`5.26s`) — unique dirs + traversal guard, concurrent isolation, `AuditLogger` routing + redaction, Morning Report + summary persistence, 5-category lazy creation, atomic-write failure propagation, full secret redaction, crash + checkpoint resume continuity, API missing-evidence `404` handling, `FAILED`/`UNVERIFIED` status fidelity, legacy flat-file read-only hydration, and per-run precedence.
  - `tests/omega-orchestrator.test.ts`: **4/4 PASS** (`13.16s`)
  - `tests/ui-server.test.ts`: **10/10 PASS** (`8.62s`, including live hydration of historical `ui-2026-12-23T05-12-49-298Z-47cd5d5b`)
  - `tests/campaign-e2e.test.ts`: **7/7 PASS** (`13.47s`)
  - `tests/process-restart-recovery.test.ts`: **2/2 PASS** (`75.29s`, single & double OS crash recovery)
  - `tests/hardening-phase82-83.test.ts`: **19/19 PASS** (`18.59s`)
  - `tests/tirion-and-git.test.ts`: **8/8 PASS** (`33.19s`)
  - `tests/github-pr-lifecycle.test.ts`: **20/20 PASS** (`0.57s`)
  - `tests/sonarqube-client.test.ts`: **19/19 PASS** (`1.31s`)
  - `tests/quality-guardian.test.ts`: **10/10 PASS** (`2.63s`)
  - `tests/github-pr.test.ts`: **9/9 PASS** (`6.52s`)
  - `tests/risk-engine.test.ts`: **11/11 PASS** (`0.14s`)
  - `tests/security-reliability.test.ts`: **7/7 PASS** (`3.53s`)
  - `tests/path-sanitization.test.ts`: **5/5 PASS** (`0.06s`)
  - `tests/config.test.ts`: **5/5 PASS** (`0.06s`)
  - `tests/stabilization.test.ts`: **3/3 PASS** (`1.18s`)

---

## 6. Secret-Redaction & Concurrency Validation

- **Secret Redaction:** Verified in tests #3 and #7 across `AuditLogger`, `writeRunArtifact`, `writeRunVerifiedFixChain`, and `writeMorningReport` (`.md`, `.json`, and `run-summary.md`). Masks `ghp_*`, `github_pat_*`, `sqp_*`, `sk-*`, `AKIA*`, `Bearer`/`Basic` auth headers, DB/broker connection strings, PEM private keys, inline secret/password assignments, sensitive object keys, and explicit `extraSecrets` values. Raw secret strings never appeared in persisted outputs.
- **Concurrency Isolation:** Test #2 ran two full Omega workflows simultaneously via `Promise.all` sharing the same `reportsDir`; each wrote solely into its own `reports/runs/<run-id>/` directory with zero cross-overwrite, verified by independent `verified-fix-chain.json` issue IDs and `audit.jsonl` contents.
- **Atomicity:** Test #6 verified `renameImpl` failures propagate to the caller, leave zero `.tmp` files behind, and preserve the prior valid file intact.

---

## 7. Remaining Limitations

1. **Windows file permissions:** `mode: 0o700` / `0o600` are passed on directory/file writes, which enforce strict permissions on POSIX filesystems; on Windows NTFS, effective ACLs are governed by parent directory inheritance.
2. **Legacy non-UI sample reports:** Pre-existing flat reports remain untouched in `reports/`; `getSampleRun()` continues to read the historical Phase 7.2 sample files and labels them `format: "legacy"`.
3. **Host `C:` disk space:** `C:` had `0.01 GB` free during test execution; this is an unrelated host-level blocker previously documented in `reports/SIX_HOUR_SOAK_PREFLIGHT.md`.
4. **No live workflow / soak / production claims:** No live TechDebt workflow, GitHub remote mutation, six-hour unattended soak, or production deployment was executed as part of this task.

---

## 8. Explicit Preservation Confirmation

- All **49** pre-existing files in `reports/` were preserved untouched (zero renames, moves, edits, or deletions).
- All pre-existing modified and untracked workspace files remain intact.
- `visa_cert_test/` remains clean and untouched on `main`.
- Risk thresholds, approval policies, and Verified Fix Chain verification gates were not modified.
- No commits, pushes, branches, PRs, merges, or TechDebt workflow runs were executed.
