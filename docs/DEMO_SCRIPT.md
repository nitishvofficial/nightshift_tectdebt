# TechDebt — 3–5 Minute Hackathon Demo Script

> **Tagline:** Your codebase gets healthier while your team sleeps.  
> **Core Principle:** **Verified Fix Chain — No evidence, no success.**

---

## Pre-demo checklist (2 minutes before presenting)

1. Open a fresh PowerShell session inside `E:\project2\techdebt` (so `PATH` includes `D:\sonar-scanner-8.5.0.16571-windows-x64\bin`).
2. Run safe preflight (prints **no** secrets):
   ```powershell
   $env:SONAR_VERIFICATION_MODE = "pull_request"
   npx tsx scripts/demo-preflight.ts
   ```
   Confirm every check prints `[PASS]`.
3. Open these browser tabs ahead of time:
   - SonarCloud disposable test project dashboard: `https://sonarcloud.io/dashboard?id=nitishvofficial_techdebt-sonar-e2e&branch=main`
   - Verified Pull Request #1: `https://github.com/nitishvofficial/techdebt-sonar-e2e/pull/1`
   - Verified Provisional → Promoted Pull Request #2 (Phase 7.2): `https://github.com/nitishvofficial/techdebt-sonar-e2e/pull/2`
   - Production SonarCloud project (to show it stayed untouched with `6` open issues).
4. Keep backup terminal evidence ready:
   - `reports/AaKdndA5Pz3OZibH8xXj-verified-fix-chain.json`
   - `reports/phase6-1-live-2026-12-22T11-58-58-080Z-morning-report.md`
   - `reports/PHASE_6_3_PR_SCOPED_VERIFICATION_REPORT.md`

---

## Minute 0:00–0:45 — Problem & Differentiation

- **Say:** "Most AI coding demos stop at *generating a patch*. Teams don't trust overnight PRs without proof. TechDebt treats every autonomous repair like a disciplined engineering crew — **no evidence, no success**."
- Show the 11-stage Omega workflow diagram from `npm run check:env` (or `docs/ARCHITECTURE.md`).
- **Key architectural point:** Only **Tirion** calls an LLM. Risk policy, Git isolation, test/build verification, SonarCloud Compute Engine polling, and the GitHub PR gate are **deterministic TypeScript**.

---

## Minute 0:45–1:45 — Real Detection & Deterministic Safety Gate

- Run the real read-only production scan (or show `reports/sonar-scan-2026-12-22T10-15-01-178Z.json`):
  ```powershell
  npm run dev -- scan
  ```
- **Highlight:** TechDebt retrieved **6 real open issues** on the production project and **rejected all 6** — 1 `CRITICAL BUG` (score `80`, confidence `0.75`) and 5 `MAJOR CODE_SMELL` issues (score `40`, confidence `0.82`). None were forced through.
- Pivot to the dedicated disposable project (`nitishvofficial_techdebt-sonar-e2e`), where SonarCloud's `Sonar way core` profile detected a genuinely eligible `MINOR CODE_SMELL`: **`AaKdndA5Pz3OZibH8xXj`** (`javascript:S7773`: `Prefer Number.parseInt over parseInt`, risk `LOW`, score `20/130`, confidence `0.94`).

---

## Minute 1:45–3:15 — Verified Fix Chain & Live PR Walkthrough

Walk judges through the verified live evidence already persisted in the repo:

1. **Tirion execution (`gpt-4.1`, isolated branch `techdebt/aakdnda5pz3ozibh8xxj`):**
   - `exitCode: 0`, `16.2s`, 3 tool calls, valid structured JSON (`sess_f948ffc0ddc87507`).
2. **Git diff & scope check:**
   - Only `math.mjs` modified (`+1/-1`, SHA-256 `b274c27592f2b30d89d8f53c88dd50d0cd91b41280d27f5de39e3ff050c2714b`):
     ```diff
     -  return parseInt(raw, 10);
     +  return Number.parseInt(raw, 10);
     ```
3. **Independent verification:**
   - Baseline tests/build: `PASS`/`PASS`. Post-fix `npm test`: `PASS` (`655 ms`). Build check: `PASS` (`432 ms`).
4. **PR-scoped SonarCloud verification (Phase 6.3):**
   - Polled CE task `AaKduKyQmAPKbdyxu-jL` → **`SUCCESS`**, `analysisId: aa7ff9f1-579c-41cc-986d-d33104dfedb8`.
   - Verified SonarCloud PR #1 metadata (`techdebt/aakdnda5pz3ozibh8xxj` → `main`, commit `c6a28478...`).
   - Verified `/api/components/tree?pullRequest=1` actually analyzed `math.mjs` (so an empty `200 OK` issue list cannot fake success!).
   - Open / introduced PR issues: `0` / `0`.
5. **Open PR #1 in GitHub browser tab:**
   - `https://github.com/nitishvofficial/techdebt-sonar-e2e/pull/1`
   - Point out: non-draft, `autoMerge: false`, `main` unchanged, full evidence embedded in PR body.
6. **Show Morning Report:**
   - Open `reports/phase6-1-live-2026-12-22T11-58-58-080Z-morning-report.md`.

---

## Minute 3:15–4:15 — Live Safe-Failure Demonstration (Zero API Cost)

Run live in terminal:

```powershell
npx tsx scripts/demo-failures.ts
```

Walk through all 6 safeguards in real time:
1. **Ineligible `CRITICAL BUG`** → rejected (`eligible: false`, `requiresApproval: true`).
2. **Tirion exit code `1`** → `UNVERIFIED`.
3. **Post-fix test failure** → `UNVERIFIED`.
4. **SonarCloud HTTP `403`** (non-`main` branch on free tier) → fails closed (`throw`, never treated as empty list!).
5. **Empty `analyzedFiles` on HTTP `200`** → `UNVERIFIED` (empty PR list is never proof of repair).
6. **GitHub PR creation blocked** → throws before calling `fetch`.

---

## Minute 4:15–4:45 — Reliability & Test Proof

- Mention Omega checkpoint/resume crash recovery (fresh orchestrator resumes from versioned per-run v2 store `runs/store-manifest.json` + `runs/runs/*.run.json`, migrating legacy `workflow-runs.json` non-destructively without re-scanning or duplicating commits/PRs).
- Show latest test baseline (run live if time permits):
  ```powershell
  npm run build; npm test
  ```
  `98/98` tests passing across `10` files.
- **Close:** "TechDebt never touches `main`, never auto-merges, never trusts an LLM's own test report, and never opens a PR without a complete Verified Fix Chain."

---

## Quick Q&A Cheat Sheet

- **"Why didn't it fix the 6 issues on your main repo?"** Because our deterministic risk policy rejected all 6 (1 `CRITICAL BUG`, 5 `MAJOR CODE_SMELL`). We refuse to weaken safety thresholds for a demo — instead we verified live end-to-end on a dedicated disposable SonarCloud project with a naturally eligible `MINOR CODE_SMELL`.
- **"What happens if SonarCloud returns an empty list on a 403 or unanalyzed PR?"** We hit that exact bug in Phase 6.1's scratch script and fixed it permanently in Phases 6.2 and 6.3: every API call checks `response.ok`, polls CE to `SUCCESS` with `analysisId`, checks PR metadata, and requires `analyzedFiles` to include the repaired file(s).
- **"Does it ever auto-merge?"** No. `autoMerge` is hardcoded to literal `false` in TypeScript types and GitHub payloads.
