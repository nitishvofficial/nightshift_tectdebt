import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TechDebtOrchestrator,
  type MaintenanceDependencies,
} from "../src/integrations/omega/orchestrator.js";
import type { Issue, VerifiedFixChain } from "../src/core/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const sampleIssues: Issue[] = [
  {
    id: "SMELL-E2E-1",
    title: "Remove unused variable temp",
    severity: "MINOR",
    type: "CODE_SMELL",
    confidence: 0.98,
    filePath: "src/calc.ts",
    line: 5,
    rule: "typescript:S1481",
  },
  {
    id: "VULN-E2E-2",
    title: "SQL injection risk",
    severity: "CRITICAL",
    type: "VULNERABILITY",
    confidence: 0.99,
    filePath: "src/db.ts",
    line: 12,
    rule: "typescript:S3649",
  },
];

function makeDeps(
  counters: { commits: number; prs: number; scans: number; tirionRuns?: number },
  overrides: Partial<MaintenanceDependencies> = {}
): MaintenanceDependencies {
  return {
    scanIssues: async () => {
      counters.scans++;
      return sampleIssues;
    },
    captureBaseline: async () => ({
      branch: "main",
      commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      clean: true,
    }),
    runTirion: async (repoPath, issue) => {
      if (counters.tirionRuns !== undefined) counters.tirionRuns++;
      return {
        command: "tirion",
        args: ["--prompt", issue.id],
        branch: `techdebt/${issue.id.toLowerCase()}`,
        cwd: repoPath,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "Applied minimal fix",
        stderr: "",
        durationMs: 42,
        changedFiles: ["src/calc.ts"],
      };
    },
    runTests: async () => ({
      command: "npm",
      args: ["test"],
      exitCode: 0,
      timedOut: false,
      passed: true,
      stdout: "All tests passed",
      stderr: "",
      durationMs: 120,
    }),
    runBuild: async () => ({
      command: "npm",
      args: ["run", "build"],
      exitCode: 0,
      timedOut: false,
      passed: true,
      stdout: "Build succeeded",
      stderr: "",
      durationMs: 90,
    }),
    inspectDiff: async (_repoPath, baseBranch) => ({
      branch: "techdebt/smell-e2e-1",
      baseBranch,
      changedFiles: ["src/calc.ts"],
      unexpectedFiles: [],
      diffText: "-const temp = 1;",
      insertions: 0,
      deletions: 1,
      valid: true,
      reasons: [],
      diffHash: "b".repeat(64),
    }),
    reanalyzeSonar: async (_repoPath, issueId, branch) => ({
      triggered: true,
      resolved: true,
      issueId,
      projectKey: "org_repo",
      branch: branch ?? "techdebt/smell-e2e-1",
      ceTaskId: "CE-TASK-1",
      ceTaskStatus: "SUCCESS",
      analysisId: "analysis-e2e-1",
      remainingStatus: "RESOLVED",
      checkedAt: new Date().toISOString(),
      afterIssueIds: ["VULN-E2E-2"],
      introducedIssueIds: [],
    }),
    commitChanges: async () => {
      counters.commits++;
      return { committed: true, commitSha: "abc123" };
    },
    createPullRequest: async (branch, baseBranch) => {
      counters.prs++;
      return {
        created: true,
        number: 1,
        url: "https://github.com/example/repo/pull/1",
        branch,
        baseBranch,
        title: "fix(techdebt): SMELL-E2E-1",
        autoMerge: false,
      };
    },
    ...overrides,
  };
}

describe("Omega Core 1.9 durable orchestrator", () => {
  it("runs the full 11-stage workflow and writes evidence-backed Morning Report", async () => {
    const runsDir = await makeTempDir("techdebt-runs-");
    const reportsDir = await makeTempDir("techdebt-reports-");
    const counters = { commits: 0, prs: 0, scans: 0 };

    const orchestrator = new TechDebtOrchestrator(runsDir);
    const result = await orchestrator.run(
      {
        runId: "e2e-full-001",
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
      },
      makeDeps(counters)
    );

    expect(result.runOutput.status).toBe("succeeded");
    expect(result.report.discoveredCount).toBe(2);
    expect(result.report.selectedCount).toBe(1);
    expect(result.report.rejectedCount).toBe(1);
    expect(result.report.fixChains[0]?.status).toBe("VERIFIED_FIXED");
    expect(result.report.fixChains[0]?.baseline?.commit).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(result.report.fixChains[0]?.buildResult?.passed).toBe(true);
    expect(result.report.fixChains[0]?.sonarEvidence?.beforeIssueIds).toEqual(["SMELL-E2E-1", "VULN-E2E-2"]);
    expect(result.report.fixChains[0]?.sonarEvidence?.introducedIssueIds).toEqual([]);
    expect(counters.commits).toBe(1);
    expect(counters.prs).toBe(1);

    const evidencePath = path.join(reportsDir, "SMELL-E2E-1-verified-fix-chain.json");
    const persisted = JSON.parse(await readFile(evidencePath, "utf8")) as VerifiedFixChain;
    expect(persisted.status).toBe("VERIFIED_FIXED");
    expect(persisted.baseline?.clean).toBe(true);
    expect(persisted.buildResult?.passed).toBe(true);

    const markdown = await readFile(result.reportPaths.markdownPath, "utf8");
    expect(markdown).toContain("VERIFIED_FIXED");
    expect(markdown).toContain("SMELL-E2E-1");
    expect(markdown).toContain("VULN-E2E-2");
    expect(markdown).toContain("https://github.com/example/repo/pull/1");
    expect(result.mermaid).toContain("flowchart");
  });

  it("recovers from a crash mid-workflow using Omega durable checkpoints without duplicate side effects", async () => {
    const runsDir = await makeTempDir("techdebt-crash-runs-");
    const reportsDir = await makeTempDir("techdebt-crash-reports-");
    const counters = { commits: 0, prs: 0, scans: 0 };

    const orchestrator = new TechDebtOrchestrator(runsDir);
    const runId = "crash-recovery-001";

    // First attempt: simulate crash after inspect_diff
    const crashed = await orchestrator.run(
      {
        runId,
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
        afterStageHook: async (stage) => {
          if (stage === "inspect_diff") {
            throw new Error("Simulated process crash after inspect_diff");
          }
        },
      },
      makeDeps(counters)
    );

    expect(crashed.runOutput.status).toBe("failed");
    expect(counters.scans).toBe(1);
    expect(counters.commits).toBe(0);
    expect(counters.prs).toBe(0);

    // Simulate process restart by instantiating a brand new orchestrator reading from disk
    const restartedOrchestrator = new TechDebtOrchestrator(runsDir);
    const resumed = await restartedOrchestrator.resume(
      runId,
      {
        runId,
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
      },
      makeDeps(counters)
    );

    expect(resumed.runOutput.status).toBe("succeeded");
    expect(resumed.report.fixChains[0]?.status).toBe("VERIFIED_FIXED");
    expect(resumed.report.fixChains[0]?.baseline?.commit).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(resumed.report.fixChains[0]?.buildResult?.passed).toBe(true);
    // Scan step must NOT have been re-executed on resume
    expect(counters.scans).toBe(1);
    expect(counters.commits).toBe(1);
    expect(counters.prs).toBe(1);

    const record = await restartedOrchestrator.getRunRecord(runId);
    expect(record?.metadata?.resumedFromCheckpointId).toBeDefined();
  });

  it("blocks Tirion, commit, and PR when baseline tests or build fail", async () => {
    const runsDir = await makeTempDir("techdebt-baseline-runs-");
    const reportsDir = await makeTempDir("techdebt-baseline-reports-");

    const testFailCounters = { commits: 0, prs: 0, scans: 0, tirionRuns: 0 };
    const orchestrator = new TechDebtOrchestrator(runsDir);
    const baselineTestFail = await orchestrator.run(
      { runId: "baseline-test-fail", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps(testFailCounters, {
        runTests: async () => ({
          command: "npm",
          args: ["test"],
          exitCode: 1,
          timedOut: false,
          passed: false,
          stdout: "",
          stderr: "baseline test failure",
          durationMs: 50,
        }),
      })
    );

    expect(baselineTestFail.report.fixChains[0]?.status).toBe("UNVERIFIED");
    expect(testFailCounters.tirionRuns).toBe(0);
    expect(testFailCounters.commits).toBe(0);
    expect(testFailCounters.prs).toBe(0);

    const buildFailCounters = { commits: 0, prs: 0, scans: 0, tirionRuns: 0 };
    const baselineBuildFail = await orchestrator.run(
      { runId: "baseline-build-fail", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps(buildFailCounters, {
        runBuild: async () => ({
          command: "npm",
          args: ["run", "build"],
          exitCode: 2,
          timedOut: false,
          passed: false,
          stdout: "",
          stderr: "TS2304",
          durationMs: 50,
        }),
      })
    );

    expect(baselineBuildFail.report.fixChains[0]?.status).toBe("UNVERIFIED");
    expect(baselineBuildFail.report.fixChains[0]?.missingEvidence).toContain("Passing pre-fix baseline build");
    expect(buildFailCounters.tirionRuns).toBe(0);
    expect(buildFailCounters.commits).toBe(0);
    expect(buildFailCounters.prs).toBe(0);
  });

  it("refuses VERIFIED_FIXED, commit, and PR on post-fix failure, missing build, bad diff, or Sonar regression", async () => {
    const runsDir = await makeTempDir("techdebt-failpaths-runs-");
    const reportsDir = await makeTempDir("techdebt-failpaths-reports-");
    const orchestrator = new TechDebtOrchestrator(runsDir);

    const cases: Array<{ name: string; overrides: Partial<MaintenanceDependencies>; expectedMissing: string }> = [
      {
        name: "missing-build",
        overrides: { runBuild: undefined },
        expectedMissing: "Passing TypeScript build",
      },
      {
        name: "tirion-timeout",
        overrides: {
          runTirion: async (repoPath, issue) => ({
            command: "tirion",
            args: ["--prompt", issue.id],
            branch: `techdebt/${issue.id.toLowerCase()}`,
            cwd: repoPath,
            exitCode: null,
            signal: "SIGTERM",
            timedOut: true,
            stdout: "",
            stderr: "timed out",
            durationMs: 1000,
            changedFiles: [],
          }),
        },
        expectedMissing: "Successful Tirion execution",
      },
      {
        name: "suspicious-diff",
        overrides: {
          inspectDiff: async (_repoPath, baseBranch) => ({
            branch: "techdebt/smell-e2e-1",
            baseBranch,
            changedFiles: ["src/calc.ts"],
            unexpectedFiles: [],
            diffText: "+const apiKey = 'secret123';",
            insertions: 1,
            deletions: 0,
            valid: false,
            reasons: ["Diff may contain a secret-like assignment."],
            diffHash: "c".repeat(64),
          }),
        },
        expectedMissing: "Valid Git diff (Diff may contain a secret-like assignment.)",
      },
      {
        name: "sonar-unavailable",
        overrides: {
          reanalyzeSonar: async (_repoPath, issueId) => ({
            triggered: false,
            resolved: false,
            issueId,
            error: "sonar-scanner unavailable",
            checkedAt: new Date().toISOString(),
          }),
        },
        expectedMissing: "SonarQube verification confirming issue resolution",
      },
      {
        name: "sonar-introduced-issue",
        overrides: {
          reanalyzeSonar: async (_repoPath, issueId, branch) => ({
            triggered: true,
            resolved: true,
            issueId,
            projectKey: "org_repo",
            branch: branch ?? "techdebt/smell-e2e-1",
            ceTaskId: "CE-TASK-2",
            ceTaskStatus: "SUCCESS",
            analysisId: "analysis-e2e-2",
            remainingStatus: "RESOLVED",
            checkedAt: new Date().toISOString(),
            afterIssueIds: ["VULN-E2E-2", "SMELL-NEW-3"],
          }),
        },
        expectedMissing: "No newly introduced SonarQube issues (SMELL-NEW-3)",
      },
    ];

    for (const tc of cases) {
      const counters = { commits: 0, prs: 0, scans: 0 };
      const res = await orchestrator.run(
        { runId: `fail-${tc.name}`, repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
        makeDeps(counters, tc.overrides)
      );

      expect(res.report.fixChains[0]?.status, tc.name).toBe("UNVERIFIED");
      expect(res.report.fixChains[0]?.missingEvidence, tc.name).toContain(tc.expectedMissing);
      expect(counters.commits, tc.name).toBe(0);
      expect(counters.prs, tc.name).toBe(0);
    }
  });
});
