import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TechDebtOrchestrator,
  type MaintenanceDependencies,
} from "../src/integrations/omega/orchestrator.js";
import type { Issue } from "../src/core/types.js";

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

function makeDeps(counters: { commits: number; prs: number; scans: number }): MaintenanceDependencies {
  return {
    scanIssues: async () => {
      counters.scans++;
      return sampleIssues;
    },
    runTirion: async (repoPath, issue) => ({
      command: "tirion",
      args: ["--task", issue.id],
      branch: `techdebt/${issue.id.toLowerCase()}`,
      cwd: repoPath,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "Applied minimal fix",
      stderr: "",
      durationMs: 42,
      changedFiles: ["src/calc.ts"],
    }),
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
    }),
    reanalyzeSonar: async (_repoPath, issueId) => ({
      triggered: true,
      resolved: true,
      issueId,
      remainingStatus: "RESOLVED",
      checkedAt: new Date().toISOString(),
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
    expect(counters.commits).toBe(1);
    expect(counters.prs).toBe(1);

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
    // Scan step must NOT have been re-executed on resume
    expect(counters.scans).toBe(1);
    expect(counters.commits).toBe(1);
    expect(counters.prs).toBe(1);

    const record = await restartedOrchestrator.getRunRecord(runId);
    expect(record?.metadata?.resumedFromCheckpointId).toBeDefined();
  });
});
