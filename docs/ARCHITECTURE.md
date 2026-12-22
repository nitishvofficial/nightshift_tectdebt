# TechDebt Architecture

TechDebt combines **one autonomous LLM coding worker (Tirion)** with **deterministic TypeScript orchestration, safety policy, verification, and reporting components**, coordinated through real **`@future-agi/omega-core` 1.9.0** durable workflows.

## Component Map

| Responsibility | Actual File | Type | Role |
| --- | --- | --- | --- |
| **Omega Orchestrator** | `src/integrations/omega/orchestrator.ts` | Deterministic (`@future-agi/omega-core`) | Defines and runs the 11-stage durable workflow with per-run v2 checkpoint persistence, repo locking, and crash recovery. |
| **Multi-Issue Campaign** | `src/workflows/campaign.ts` | Deterministic | Scans once, isolates each eligible issue in its own Omega run/branch/PR, prevents duplicates, and handles transient retries. |
| **SonarCloud Scanner** | `src/integrations/sonarqube/client.ts` | Deterministic REST + shell-free CLI | Paginated issue retrieval, Windows Node 24 shell-free scanner launcher, CE-task polling, branch-scoped & PR-scoped verification. |
| **Risk Analyzer** | `src/core/risk-engine.ts` | Deterministic policy engine | Scores issues (`0–130`), enforces type/severity/confidence/keyword gates, and explains every selection/rejection. |
| **Fix Planner** | `src/agents/planner.ts` | Deterministic | Generates minimal, file-scoped `FixPlan` objects with `allowedFiles`. |
| **Tirion Coding Worker** | `src/integrations/tirion/worker.ts` | **LLM coding agent CLI wrapper** | Invokes installed `tirion --prompt` on an isolated branch after verifying eligibility, repo containment, and clean tree. |
| **Quality Guardian** | `src/agents/quality-guardian.ts` | Deterministic verifier | Runs shell-free tests/build (least-privilege env, process-tree timeout kill), inspects Git diff (untracked/staged secret content scan, destructive/scope/hash checks), evaluates hardened `evaluateVerifiedFixChain`, validates PR-scoped Sonar evidence, persists JSON chains atomically (`0o600`). |
| **Git & GitHub PR Agent** | `src/integrations/github/git.ts`, `pull-request.ts` | Deterministic | Enforces branch protection, file-scoped commits (`--only`) with secret-content scanning, non-force pushes with per-subprocess `GIT_CONFIG_*` env (no global mutation), duplicate-PR checks, strict `VERIFIED_FIXED` gate, fail-closed GraphQL promotion verification, token redaction, and `autoMerge: false`. |
| **Morning Report Agent** | `src/reports/morning-report.ts` | Deterministic reporter | Emits Markdown and JSON reports with risk breakdown, Verified Fix Chain table, Mermaid graph, and failure summaries. |

> **Honest note:** Only **Tirion** calls an LLM. All policy, verification, persistence, and GitHub safety gates are deterministic TypeScript code that the LLM cannot override.

## 11-Stage Durable Omega Workflow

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
  diff[["8. Inspect Git Diff & SHA-256"]]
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

## Durability & Recovery

- **Checkpointing & Persistence (v2):** `PerRunWorkflowStore` (`src/core/run-store.ts`) stores each workflow run atomically in `runs/runs/<safeId>-<hash>.run.json` indexed by `runs/store-manifest.json` (`version: 2`), trims terminal `streamEvents` (default `50`), migrates legacy `runs/workflow-runs.json` non-destructively and idempotently, and archives only older `succeeded` runs to `runs/archive/`.
- **Process Locking:** `withRepoLock` (`src/core/persistence.ts`) prevents conflicting concurrent local runs on the same repository (local filesystem lock; not distributed across machines).
- **Resume:** `TechDebtOrchestrator.resume(runId, ...)` reloads the latest checkpoint, hydrates completed stage artifacts (including `baseline`, `workerIdentity`, `tirionExecution`, `testResult`, `buildResult`, `gitDiff`, `sonarReanalysis`, and `sonarEvidence`), and resumes without re-executing `scan_repository` or duplicating commits/PRs.
- **Audit Log:** Append-only JSONL written to `runs/<runId>.audit.jsonl` recording stage transitions, CE task IDs, analysis IDs, branch names, and failure reasons.

## SonarCloud Verification Modes

1. **Branch-scoped (`triggerReanalysis`):** Runs `-Dsonar.branch.name=<branch>`, polls `/api/ce/task`, checks `componentKey`/`branch`/`analysisId`, queries branch-scoped issues. *(Supported on SonarCloud plans that permit non-`main` branch reads; fails closed on HTTP `403`.)*
2. **PR-scoped (`triggerPullRequestReanalysis`):** Runs `-Dsonar.pullrequest.{key,branch,base}`, polls `/api/ce/task`, checks `project_pull_requests/list` for matching source/base branches, confirms repaired files appear in `/api/components/tree?pullRequest=<key>`, and queries PR-scoped issues. *(Verified live on SonarCloud free tier against PR #1.)*
