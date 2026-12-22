# TechDebt — Autonomous Codebase Maintenance Crew

> **Your codebase gets healthier while your team sleeps.**

Most AI coding tools stop at *generating a patch*. **TechDebt** treats every autonomous repair like a disciplined engineering crew governed by one non-negotiable invariant:

> ### **Verified Fix Chain — *No evidence, no success.***
> A generated code change alone never counts as a verified fix, never gets pushed, and never opens a ready-for-review pull request.

Built with **Node.js 24**, **TypeScript**, **`@future-agi/omega-core` 1.9.0**, **Tirion**, **SonarQube Cloud**, **Git/GitHub REST + GraphQL**, and **Vitest**.

---

## Why TechDebt Is Different

- **One LLM, deterministic guardrails:** Only **Tirion** calls an LLM to write code. Risk scoring, Git isolation, test/build execution, secret scanning, SonarCloud Compute Engine (CE) polling, and GitHub PR gates are **100% deterministic TypeScript** the model cannot override.
- **Zero-trust verification:** Tirion's self-reported test results are never trusted. TechDebt independently captures a clean pre-fix baseline, re-runs tests and build, inspects the real diff (SHA-256 hash + secret content scan), waits for SonarCloud CE `SUCCESS` with `analysisId`, and proves changed files were actually analyzed.
- **Provisional draft PR lifecycle:** On SonarCloud plans that restrict non-`main` branch reads, TechDebt opens an explicit `[PROVISIONAL - UNVERIFIED]` **draft** PR first, runs PR-scoped SonarCloud analysis against that exact PR, and promotes via GraphQL `markPullRequestReadyForReview` **only** if the chain reaches `VERIFIED_FIXED`.
- **Fail-closed safety:** Refuses to touch `main`/`master`/`production`/`prod`, never force-pushes, never auto-merges (`autoMerge: false`), never treats HTTP `403` or empty PR issue lists as proof of repair, and never fabricates success on missing evidence.

---

## Verified Live Proof

| Artifact | What It Proves |
| --- | --- |
| [techdebt-sonar-e2e#1](https://github.com/nitishvofficial/techdebt-sonar-e2e/pull/1) | End-to-end live repair on a dedicated disposable SonarCloud project (`javascript:S7773`, `MINOR CODE_SMELL`): Tirion fix on isolated branch → independent tests/build → PR-scoped SonarCloud CE `SUCCESS` + `analysisId` + `analyzedFiles` proof → non-auto-merging PR. |
| [techdebt-sonar-e2e#2](https://github.com/nitishvofficial/techdebt-sonar-e2e/pull/2) | Complete live **provisional draft → PR-scoped SonarCloud verification → GraphQL `markPullRequestReadyForReview` promotion** lifecycle (open, non-draft, unmerged, `autoMerge: false`). |
| [nightshift-devtrack#1](https://github.com/nitishvofficial/nightshift-devtrack/pull/1) | Live GitHub branch push & PR creation integration check (open, unmerged, `autoMerge: false`). |
| Production SonarCloud scan | Retrieved 6 real open issues (`1` `CRITICAL BUG`, `5` `MAJOR CODE_SMELL`) and **rejected all 6** under deterministic risk policy without modifying production. |

*Latest local verification:* `npm run build` (**PASS**), `npm test` (**98/98 passed across 10 files**), `demo-preflight.ts` (**10/10 PASS**), `demo-failures.ts` (**6/6 negative scenarios + valid control PASS**).

---

## Architecture — 11-Stage Durable Omega Workflow

```mermaid
flowchart TD
  input(["Input"])
  scan[["1. Scan Repository (SonarCloud)"]]
  analyze[["2. Analyze Technical Debt (Risk Engine)"]]
  select[["3. Select Eligible Issues"]]
  plan[["4. Plan Fix (allowedFiles)"]]
  gate{{"5. Approval Gate (human approval if required)"}}
  tirion[["6. Baseline Check + Execute Tirion Worker"]]
  tests[["7. Independent Post-Fix Tests & Build"]]
  diff[["8. Inspect Git Diff, Secrets & SHA-256"]]
  sonar[["9. SonarCloud Reanalysis (CE Polling)"]]
  verify[["10. Evaluate Verified Fix Chain, Commit, Push & PR"]]
  report[["11. Generate Morning Report"]]
  output(["Output"])

  input --> scan --> analyze --> select --> plan
  plan -->|"requiresApproval = true"| gate -->|"approved"| tirion
  plan -->|"requiresApproval = false"| tirion
  plan -.->|"no eligible issue"| report
  tirion --> tests --> diff --> sonar --> verify --> report --> output
```

### Core Components

| Responsibility | Module | Execution Model |
| --- | --- | --- |
| **Omega Orchestrator** | `src/integrations/omega/orchestrator.ts` | Deterministic (`@future-agi/omega-core` 1.9.0) |
| **Multi-Issue Campaign** | `src/workflows/campaign.ts` | Deterministic (isolated run/branch/PR per issue) |
| **SonarCloud Scanner** | `src/integrations/sonarqube/client.ts` | Deterministic REST + shell-free CLI + CE polling |
| **Risk Analyzer** | `src/core/risk-engine.ts` | Deterministic (`CODE_SMELL`, `INFO`/`MINOR`, confidence ≥ `0.90`) |
| **Fix Planner** | `src/agents/planner.ts` | Deterministic minimal `allowedFiles` plan |
| **Tirion Coding Worker** | `src/integrations/tirion/worker.ts` | **LLM coding CLI wrapper** (isolated branch, delimited prompt) |
| **Quality Guardian** | `src/agents/quality-guardian.ts` | Deterministic verifier & `evaluateVerifiedFixChain` |
| **Git & GitHub PR Agent** | `src/integrations/github/git.ts`, `pull-request.ts` | Deterministic branch/commit/push/PR/GraphQL promotion |
| **Morning Report** | `src/reports/morning-report.ts` | Deterministic Markdown + JSON + Mermaid reporter |
| **Runtime Hardening** | `src/core/env.ts`, `process.ts`, `persistence.ts`, `run-store.ts` | Env allowlists, tree kill, repo lock, v2 per-run store |

---

## Verified Fix Chain

A repair receives `VERIFIED_FIXED` **only** when every check passes:

1. Eligible risk assessment (`CODE_SMELL`, `INFO`/`MINOR`, confidence ≥ `0.90`, no restricted security/destructive keywords or tags, no approval required).
2. Explicit file-scoped `FixPlan` (`allowedFiles`).
3. Clean pre-fix Git baseline (`branch`, `commit`, `clean: true`) with passing baseline tests and build.
4. Successful Tirion worker execution (`exitCode === 0`, `timedOut: false`, valid structured JSON output).
5. Valid Git diff (non-empty, non-protected branch, zero unexpected files, secret-content scan clean, no destructive commands, SHA-256 `diffHash`).
6. Independent post-fix tests pass.
7. Independent post-fix build passes.
8. SonarCloud reanalysis reaches CE `SUCCESS` with `analysisId`, matching `projectKey`/branch/PR identity, and `analyzedFiles` covering every changed file (in `pull_request` mode).
9. Baseline `beforeIssueIds` and post-fix `afterIssueIds` snapshots confirm target resolution and **zero** newly introduced issues (recomputed deterministically — caller-supplied empty arrays are never trusted alone).
10. Zero unresolved `failureReason` values.

Missing, contradictory, or unavailable evidence always results in `UNVERIFIED` (or `REJECTED` / `PENDING_APPROVAL`).

---

## Quickstart

### Prerequisites

- **Node.js 24+** and npm
- **Git**
- **Java 17+** and **SonarScanner CLI** on `PATH` (for live scans/reanalysis)
- **Tirion CLI** installed and configured (for live autonomous repairs)

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

Copy `.env.example` to `.env` (never commit `.env`):

```powershell
# PowerShell
Copy-Item .env.example .env
```

```bash
# macOS / Linux
cp .env.example .env
```

Fill in the required variables (see [Configuration Reference](#configuration-reference) below).

### 3. Verify readiness & run tests

```bash
npm run build
npm test
npm run check:env
```

Run the zero-API-cost safe-failure demonstration (exercises all 6 guardrails locally):

```bash
npx tsx scripts/demo-failures.ts
```

Run the read-only demo preflight (prints **no** secrets):

```powershell
# PowerShell
$env:SONAR_VERIFICATION_MODE = "pull_request"
npx tsx scripts/demo-preflight.ts
```

```bash
# macOS / Linux
SONAR_VERIFICATION_MODE=pull_request npx tsx scripts/demo-preflight.ts
```

---

## CLI Commands

| Command | Description |
| --- | --- |
| `npm run build` | Strict TypeScript type-check (`tsc --noEmit`). |
| `npm test` | Run the full Vitest test suite (`98/98` tests across 10 files). |
| `npm run test:watch` | Run Vitest in watch mode. |
| `npm run check:env` | Check environment/CLI readiness and print the Omega Mermaid workflow graph. |
| `npm run dev -- scan` | Read-only SonarCloud issue scan + deterministic risk classification report. |
| `npm run dev -- run` | Execute the 11-stage durable Omega maintenance workflow (respects `SONAR_VERIFICATION_MODE`). |
| `npm run dev -- campaign` | Run a multi-issue isolated autonomous maintenance campaign with duplicate skipping. |
| `npm run dev -- resume <runId>` | Resume an interrupted workflow run from its last saved checkpoint. |
| `npx tsx scripts/demo-preflight.ts` | Read-only verification of mode, test project, GitHub access, Node, Git, Java, SonarScanner, and Tirion. |
| `npx tsx scripts/demo-failures.ts` | Local zero-cost demo of 6 fail-closed safety gates + 1 valid control. |

---

## Configuration Reference

| Variable | Purpose | Default |
| --- | --- | --- |
| `SONARQUBE_URL` | SonarQube / SonarCloud base URL | `https://sonarcloud.io` |
| `SONARQUBE_TOKEN` | SonarCloud API / scanner token | *(required for scan/analysis)* |
| `SONARQUBE_PROJECT_KEY` | Target production SonarCloud project key | — |
| `SONARQUBE_ORGANIZATION` | SonarCloud organization slug | — |
| `SONAR_VERIFICATION_MODE` | Explicit verification mode: `branch` or `pull_request` (never silently switches) | `branch` |
| `SONAR_E2E_TEST_PROJECT_KEY` | Dedicated disposable E2E project key (must differ from `SONARQUBE_PROJECT_KEY`) | — |
| `SONAR_E2E_TEST_ORGANIZATION` | Organization for dedicated E2E project | — |
| `SONAR_E2E_TEST_REPOSITORY` | `owner/repo` for dedicated E2E project | — |
| `TECHDEBT_SONAR_SCANNER_COMMAND` | SonarScanner CLI binary name or path | `sonar-scanner` |
| `TARGET_REPO_PATH` | Target Git repository path | `.` |
| `TARGET_BASE_BRANCH` | Protected base branch for PRs | `main` |
| `TIRION_COMMAND` | Tirion worker CLI binary | `tirion` |
| `TIRION_TIMEOUT_MS` | Tirion worker timeout in ms | `180000` |
| `GITHUB_TOKEN` | GitHub PAT with `Contents` & `Pull requests` read/write | *(required for push/PR)* |
| `GITHUB_OWNER` | GitHub repository owner | — |
| `GITHUB_REPO` | GitHub repository name | — |
| `GITHUB_API_URL` | GitHub REST API base URL | `https://api.github.com` |
| `TECHDEBT_RUNS_DIR` | Workflow persistence, lock, and audit log directory | `runs` |
| `TECHDEBT_REPORTS_DIR` | Generated reports and Verified Fix Chain JSON directory | `reports` |
| `TECHDEBT_TEST_COMMAND` | Independent test command | `npm test` |
| `TECHDEBT_TEST_TIMEOUT_MS` | Test command timeout in ms | `120000` |
| `TECHDEBT_BUILD_COMMAND` | Independent build command | `npm run build` |
| `TECHDEBT_BUILD_TIMEOUT_MS` | Build command timeout in ms | `120000` |

> **Isolation guarantee:** `loadSonarE2ETestConfig` fails closed if `SONAR_E2E_TEST_PROJECT_KEY` is missing or matches `SONARQUBE_PROJECT_KEY`. It never falls back to the production project.

---

## Security & Reliability Controls

- **Least-privilege subprocess environments (`src/core/env.ts`):** Separate allowlists strip `GITHUB_TOKEN`, `SONARQUBE_TOKEN`, and unrelated secrets from Tirion, test/build, and Git subprocesses. SonarScanner receives only `SONAR_TOKEN`.
- **Per-subprocess Git config isolation:** Authenticated pushes use `buildGitPushEnv` with zero mutation of global `process.env.GIT_CONFIG_*`.
- **Shell-free invocation & process-tree kill (`src/core/process.ts`):** Enforces `shell: false` (resolving Windows Node 24 `npm` → `npm-cli.js` and `sonar-scanner` → bundled Java + JAR directly), terminates timed-out Windows process trees (`taskkill /PID <pid> /T /F`) and POSIX process groups, and sets `truncated: true` when output exceeds capture limits.
- **Secret & diff scanning (`src/integrations/github/git.ts`):** Scans untracked, staged, and modified contents before commit and push for `gh*_`, `github_pat_`, `sq*_`, `sk-`, private key headers, and secret-bearing files (`.env`, `.pem`, `.key`, etc.). Never logs matched secret values, skips binary files (`\0`), and fails closed on unreadable files or truncated diffs.
- **Prompt-injection delimiting (`src/integrations/tirion/worker.ts`):** Strips control characters, clamps untrusted field lengths (`2000` chars), and isolates issue data inside a JSON-encoded `BEGIN_UNTRUSTED_ISSUE_DATA` / `END_UNTRUSTED_ISSUE_DATA` block separate from authoritative rules.
- **Branch & commit isolation:** Blocks protected branches (`main`, `master`, `production`, `prod`), commits strictly allowed files via `git commit --only`, prevents duplicate commits/PRs, and never force-pushes or auto-merges.
- **Atomic v2 persistence & local repo locking (`src/core/persistence.ts`, `src/core/run-store.ts`):** Atomic temp-write + `fsync` + rename, validated JSON reads, versioned per-run store (`runs/store-manifest.json`, `runs/runs/*.run.json`, `runs/archive/`), non-destructive idempotent legacy migration from `workflow-runs.json`, terminal `streamEvents` trimming, and single-host `open(..., "wx")` repository locking.

---

## Project Structure

```text
techdebt/
├── src/
│   ├── index.ts                          # CLI entrypoint (scan, run, campaign, resume)
│   ├── agents/
│   │   ├── planner.ts                    # Minimal file-scoped FixPlan generator
│   │   └── quality-guardian.ts           # Independent checks & evaluateVerifiedFixChain
│   ├── core/
│   │   ├── audit.ts                      # Append-only JSONL audit logger
│   │   ├── config.ts                     # Env/mode validation & E2E isolation guards
│   │   ├── env.ts                        # Least-privilege subprocess env allowlists
│   │   ├── persistence.ts                # Atomic writes, JSON validation & repo lock
│   │   ├── process.ts                    # Shell-free runner & process-tree timeout kill
│   │   ├── risk-engine.ts                # Deterministic risk scoring & eligibility policy
│   │   ├── run-store.ts                  # Versioned v2 per-run workflow store & migration
│   │   └── types.ts                      # Shared domain & evidence types
│   ├── integrations/
│   │   ├── github/
│   │   │   ├── git.ts                    # Branch isolation, secret scan, commit & push
│   │   │   └── pull-request.ts           # Strict PR gate, provisional draft & GraphQL promote
│   │   ├── omega/
│   │   │   └── orchestrator.ts           # 11-stage durable Omega Core 1.9.0 workflow
│   │   ├── sonarqube/
│   │   │   └── client.ts                 # Paginated API, scanner launcher, CE & PR verification
│   │   └── tirion/
│   │       └── worker.ts                 # Tirion CLI wrapper, prompt guard & 429 handling
│   ├── reports/
│   │   └── morning-report.ts             # Markdown + JSON + Mermaid maintenance report
│   └── workflows/
│       ├── campaign.ts                   # Multi-issue isolated campaign & duplicate prevention
│       └── maintenance-workflow.ts       # Workflow barrel exports
├── scripts/
│   ├── verify-workflow.ts                # npm run check:env readiness checker
│   ├── demo-preflight.ts                 # Read-only hackathon demo preflight
│   └── demo-failures.ts                  # Local zero-cost safe-failure demonstrations
├── tests/                                # 10 Vitest suites (98 tests)
├── docs/
│   ├── ARCHITECTURE.md
│   ├── SAFETY_AND_VERIFICATION.md
│   ├── FEATURES.md
│   ├── DEMO_SCRIPT.md
│   └── JUDGING_CRITERIA_MAPPING.md
├── .env.example
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — component map, Omega workflow graph, durability, and verification modes.
- [Safety & Verification](docs/SAFETY_AND_VERIFICATION.md) — Verified Fix Chain invariant, safety table, and fail-closed guarantees.
- [Features & Verification Status](docs/FEATURES.md) — honest status matrix separating live-verified, locally tested, and mocked features.
- [Demo Script](docs/DEMO_SCRIPT.md) — reproducible 3–5 minute hackathon presentation walkthrough.
- [Judging Criteria Mapping](docs/JUDGING_CRITERIA_MAPPING.md) — mapping of verified evidence to typical judging criteria.

---

## Known Limitations

- **SonarCloud free-tier branch restriction:** Non-`main` branch issue reads return HTTP `403`. Use `SONAR_VERIFICATION_MODE=pull_request` on that plan (branch mode fails closed instead of returning empty results).
- **Single-host persistence & locking:** `withRepoLock` and `PerRunWorkflowStore` provide local filesystem exclusivity and durability only — not distributed multi-host locking.
- **Abrupt OS `SIGKILL` recovery:** Same-process thrown-error resume and separate-process lock contention are tested, but true OS `SIGKILL` mid-run recovery is not yet tested (`onCheckpoint` currently writes `steps: []`).
- **Prompt-injection mitigation:** Delimited, sanitized prompts reduce exposure but cannot guarantee complete LLM immunity; deterministic safety gates remain the final enforcement boundary.
- **External LLM rate limits:** Live Tirion runs may hit provider HTTP `429` limits; TechDebt retries short windows once and fails fast otherwise without fabricating fixes.
- **Unattended scheduled execution:** Long-running 6-hour scheduled mode has not been executed or soak-tested.
- **Unused dependency:** `@future-agi/omega-sdk` is listed in `package.json` but has no imports (only `@future-agi/omega-core` is used).

---

## License

ISC
