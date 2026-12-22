# TechDebt — Autonomous Codebase Maintenance Crew

> **Your codebase gets healthier while your team sleeps.**

TechDebt is an autonomous, evidence-backed codebase maintenance system built on **Node.js 24**, **TypeScript**, **Vitest**, **Omega Core 1.9.0**, **Tirion**, **SonarQube Cloud**, and **Git/GitHub**.

Every proposed fix must complete the **Verified Fix Chain** before it can be marked successful:

```text
SonarQube Issue
      ↓
Risk Assessment
      ↓
Fix Plan
      ↓
Tirion Execution (isolated Git branch)
      ↓
Git Diff Inspection
      ↓
Test Results
      ↓
SonarQube Reanalysis
      ↓
Verified Result & Non-Auto-Merging PR
```

> **No evidence, no success.** A generated code change alone never counts as a verified fix.

## Architecture & Workflow

TechDebt orchestrates an 11-stage durable workflow using real `@future-agi/omega-core` 1.9.0 APIs (`defineWorkflow`, `toolStep`, `approvalStep`, `workflowEdge`, `AgentWorkflowRunner`, `FileWorkflowRunStore`, `workflowRunCheckpoint`, and `workflowToMermaid`):

1. `scan_repository` — Fetch open issues from SonarQube Cloud (paginated).
2. `analyze_debt` — Classify issues by type, severity, confidence, and restricted security/destructive keywords.
3. `select_issues` — Select only low-risk, high-confidence `CODE_SMELL` issues (`INFO`/`MINOR`, confidence ≥ 0.90).
4. `plan_fix` — Generate a minimal, file-scoped `FixPlan`.
5. `approval_gate` — Pause for human approval whenever a change is not eligible for autonomous execution.
6. `execute_tirion` — Run the Tirion CLI on an isolated `techdebt/<issue-id>` branch with strict timeouts.
7. `run_tests` — Execute the target repository test suite.
8. `inspect_diff` — Inspect Git diff against the base branch and reject unexpected file edits.
9. `reanalyze_sonar` — Trigger `sonar-scanner` and re-check the original issue status in SonarQube Cloud.
10. `verify_result` — Enforce the Verified Fix Chain; commit and open a non-auto-merging GitHub PR with duplicate protection.
11. `generate_report` — Write readable Markdown and JSON Morning Reports plus a JSONL audit trail.

## Project Structure

```text
techdebt/
├── src/
│   ├── agents/
│   │   ├── planner.ts
│   │   └── quality-guardian.ts
│   ├── core/
│   │   ├── audit.ts
│   │   ├── config.ts
│   │   ├── process.ts
│   │   ├── risk-engine.ts
│   │   └── types.ts
│   ├── integrations/
│   │   ├── github/
│   │   │   ├── git.ts
│   │   │   └── pull-request.ts
│   │   ├── omega/
│   │   │   └── orchestrator.ts
│   │   ├── sonarqube/
│   │   │   └── client.ts
│   │   └── tirion/
│   │       └── worker.ts
│   ├── reports/
│   │   └── morning-report.ts
│   ├── workflows/
│   │   └── maintenance-workflow.ts
│   └── index.ts
├── scripts/
│   └── verify-workflow.ts
├── tests/
├── .env.example
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## Setup

1. Install dependencies (if needed):
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your credentials (never commit `.env`):
   - `SONARQUBE_URL`, `SONARQUBE_PROJECT_KEY`, `SONARQUBE_ORGANIZATION`, `SONARQUBE_TOKEN`
   - `TARGET_REPO_PATH`, `TARGET_BASE_BRANCH`
   - `TIRION_COMMAND`, `TIRION_TIMEOUT_MS`
   - `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_TOKEN`
   - `TECHDEBT_TEST_COMMAND`, `TECHDEBT_SONAR_SCANNER_COMMAND`

## Commands

```bash
# Type-check with strict TypeScript
npm run build

# Run unit, integration, Git isolation, and Omega crash-recovery tests
npm test

# Check environment/CLI readiness and print the Omega Mermaid workflow graph
npm run check:env

# Scan SonarQube Cloud project and classify issues
npm run dev -- scan

# Execute the 11-stage durable Omega maintenance workflow
npm run dev -- run

# Resume an interrupted workflow from its last saved checkpoint
npm run dev -- resume <runId>
```

## Security Guarantees

- Never commits or modifies `main`/`master`/`production`/`prod` directly.
- Never auto-merges pull requests (`autoMerge: false`).
- Rejects path traversal outside `TARGET_REPO_PATH`.
- Uses shell-free subprocess execution with argument validation and SIGTERM/SIGKILL timeouts.
- Prevents duplicate commits on branches and duplicate open pull requests.
- Persists an append-only JSONL audit log under `runs/<runId>.audit.jsonl`.
- Secrets are loaded strictly from environment variables and ignored by `.gitignore`.
