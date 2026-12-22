import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Issue } from "../src/core/types.js";
import {
  TechDebtOrchestrator,
  isTransientError,
  retryTransient,
  runMaintenanceCampaign,
  type MaintenanceDependencies,
} from "../src/workflows/maintenance-workflow.js";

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

const eligibleOne: Issue = {
  id: "SMELL-101",
  title: "Remove unused import alpha",
  severity: "MINOR",
  type: "CODE_SMELL",
  confidence: 0.96,
  filePath: "src/alpha.ts",
  line: 1,
  rule: "typescript:S1128",
};

const eligibleTwo: Issue = {
  id: "SMELL-102",
  title: "Remove unused variable beta",
  severity: "INFO",
  type: "CODE_SMELL",
  confidence: 0.95,
  filePath: "src/beta.ts",
  line: 4,
  rule: "typescript:S1481",
};

const rejectedCritical: Issue = {
  id: "BUG-999",
  title: "Null dereference",
  severity: "CRITICAL",
  type: "BUG",
  confidence: 0.75,
  filePath: "src/core.ts",
  line: 20,
  rule: "typescript:S2259",
};

function makeDeps(
  issues: Issue[],
  counters: { scans: number; tirion: string[]; commits: string[]; pushes: string[]; prs: string[] },
  overrides: Partial<MaintenanceDependencies> = {}
): MaintenanceDependencies {
  return {
    scanIssues: async () => {
      counters.scans++;
      return issues;
    },
    captureBaseline: async () => ({
      branch: "main",
      commit: "aaaabbbbccccddddeeeeffff0000111122223333",
      clean: true,
    }),
    runTirion: async (repoPath, issue) => {
      counters.tirion.push(issue.id);
      return {
        command: "tirion",
        args: ["--prompt", issue.id],
        branch: `techdebt/${issue.id.toLowerCase()}`,
        cwd: repoPath,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({
          rootCause: `Unused code in ${issue.filePath}.`,
          filesChanged: [issue.filePath ?? "src/unknown.ts"],
          proposedFix: `Removed unused code for ${issue.id}.`,
          tests: [],
          testResults: "NOT_VERIFIED_BY_WORKER",
          remainingRisks: "None",
        }),
        stderr: "",
        durationMs: 100,
        changedFiles: [issue.filePath ?? "src/unknown.ts"],
      };
    },
    runTests: async () => ({
      command: "npm",
      args: ["test"],
      exitCode: 0,
      timedOut: false,
      passed: true,
      stdout: "PASS",
      stderr: "",
      durationMs: 50,
    }),
    runBuild: async () => ({
      command: "npm",
      args: ["run", "build"],
      exitCode: 0,
      timedOut: false,
      passed: true,
      stdout: "OK",
      stderr: "",
      durationMs: 40,
    }),
    inspectDiff: async (_repoPath, baseBranch, allowedFiles) => ({
      branch: `techdebt/${allowedFiles[0]?.replace(/[^a-z0-9]/gi, "-").toLowerCase() ?? "fix"}`,
      baseBranch,
      changedFiles: [...allowedFiles],
      unexpectedFiles: [],
      diffText: `-// unused in ${allowedFiles[0]}`,
      insertions: 0,
      deletions: 1,
      valid: true,
      reasons: [],
      diffHash: "e".repeat(64),
    }),
    reanalyzeSonar: async (_repoPath, issueId, branch) => ({
      triggered: true,
      resolved: true,
      issueId,
      projectKey: "org_repo",
      branch: branch ?? `techdebt/${issueId.toLowerCase()}`,
      ceTaskId: `CE-${issueId}`,
      ceTaskStatus: "SUCCESS",
      analysisId: `analysis-${issueId}`,
      remainingStatus: "RESOLVED",
      checkedAt: new Date().toISOString(),
      afterIssueIds: issues.filter((i) => i.id !== issueId).map((i) => i.id),
      introducedIssueIds: [],
    }),
    commitChanges: async (_repoPath, branch) => {
      counters.commits.push(branch);
      return { committed: true, commitSha: "1234567890abcdef" };
    },
    pushBranch: async (_repoPath, branch) => {
      counters.pushes.push(branch);
      return { pushed: true, branch, remote: "origin" };
    },
    createPullRequest: async (branch, baseBranch, plan) => {
      counters.prs.push(plan.issueId);
      return {
        created: true,
        number: counters.prs.length,
        url: `https://github.com/example/repo/pull/${counters.prs.length}`,
        branch,
        baseBranch,
        title: `fix(sonar): resolve ${plan.issueId}`,
        autoMerge: false,
      };
    },
    ...overrides,
  };
}

describe("Phase 6 end-to-end maintenance campaign", () => {
  it("runs multiple eligible issues in isolation without dispatching rejected issues and skips duplicates on rerun", async () => {
    const runsDir = await makeTempDir("techdebt-camp-runs-");
    const reportsDir = await makeTempDir("techdebt-camp-reports-");
    const counters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };
    const deps = makeDeps([eligibleOne, eligibleTwo, rejectedCritical], counters);

    const first = await runMaintenanceCampaign(
      { campaignId: "camp-multi-1", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      deps
    );

    expect(first.status).toBe("COMPLETED_VERIFIED");
    expect(first.discoveredCount).toBe(3);
    expect(first.selectedCount).toBe(2);
    expect(first.rejectedCount).toBe(1);
    expect(first.riskBreakdown).toEqual({ LOW: 2, MEDIUM: 0, HIGH: 0, CRITICAL: 1 });
    expect(counters.scans).toBe(1);
    expect(counters.tirion.sort()).toEqual(["SMELL-101", "SMELL-102"]);
    expect(counters.tirion).not.toContain("BUG-999");
    expect(counters.commits.sort()).toEqual(["techdebt/smell-101", "techdebt/smell-102"]);
    expect(counters.pushes.sort()).toEqual(["techdebt/smell-101", "techdebt/smell-102"]);
    expect(counters.prs.sort()).toEqual(["SMELL-101", "SMELL-102"]);

    const md = await readFile(first.reportPaths.markdownPath, "utf8");
    expect(md).toContain("Scan Timestamp:");
    expect(md).toContain("Risk Breakdown (LOW / MEDIUM / HIGH / CRITICAL) | 2 / 0 / 0 / 1");
    expect(md).toContain("Pull Requests Opened | 2");

    // Re-running must prevent duplicate execution for already-verified issues.
    const second = await runMaintenanceCampaign(
      { campaignId: "camp-multi-2", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      deps
    );
    expect(second.outcomes.every((o) => o.skippedDuplicate)).toBe(true);
    expect(counters.tirion).toHaveLength(2);
    expect(counters.prs).toHaveLength(2);
  });

  it("handles zero eligible issues without invoking Tirion", async () => {
    const runsDir = await makeTempDir("techdebt-camp-empty-");
    const reportsDir = await makeTempDir("techdebt-camp-empty-r-");
    const counters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };

    const res = await runMaintenanceCampaign(
      { campaignId: "camp-empty", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps([rejectedCritical], counters)
    );

    expect(res.status).toBe("NO_ELIGIBLE_ISSUES");
    expect(counters.tirion).toEqual([]);
    expect(counters.commits).toEqual([]);
    expect(counters.pushes).toEqual([]);
    expect(counters.prs).toEqual([]);
  });

  it("isolates partial failure across multiple issues", async () => {
    const runsDir = await makeTempDir("techdebt-camp-partial-");
    const reportsDir = await makeTempDir("techdebt-camp-partial-r-");
    const counters: { scans: number; tirion: string[]; commits: string[]; pushes: string[]; prs: string[] } = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };

    const res = await runMaintenanceCampaign(
      { campaignId: "camp-partial", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps([eligibleOne, eligibleTwo], counters, {
        runTirion: async (repoPath, issue) => {
          counters.tirion.push(issue.id);
          return {
            command: "tirion",
            args: ["--prompt", issue.id],
            branch: `techdebt/${issue.id.toLowerCase()}`,
            cwd: repoPath,
            exitCode: issue.id === "SMELL-102" ? 1 : 0,
            signal: null,
            timedOut: false,
            stdout: "{}",
            stderr: issue.id === "SMELL-102" ? "worker failed" : "",
            durationMs: 25,
            changedFiles: issue.id === "SMELL-102" ? [] : [issue.filePath ?? "src/alpha.ts"],
          };
        },
      })
    );

    expect(res.status).toBe("PARTIAL_SUCCESS");
    const firstOutcome = res.outcomes.find((o) => o.issueId === "SMELL-101");
    const secondOutcome = res.outcomes.find((o) => o.issueId === "SMELL-102");
    expect(firstOutcome?.verified).toBe(true);
    expect(secondOutcome?.verified).toBe(false);
    expect(counters.prs).toEqual(["SMELL-101"]);
  });

  it("records GitHub push failure, PR creation failure, and SonarCloud unavailability without claiming success", async () => {
    const runsDir = await makeTempDir("techdebt-camp-err-");
    const reportsDir = await makeTempDir("techdebt-camp-err-r-");

    const pushCounters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };
    const pushFail = await runMaintenanceCampaign(
      { campaignId: "camp-push-fail", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps([eligibleOne], pushCounters, {
        pushBranch: async () => {
          throw new Error("git push failed: HTTP 403 permission denied");
        },
      })
    );
    expect(pushFail.status).toBe("ALL_FAILED_OR_BLOCKED");
    expect(pushCounters.prs).toEqual([]);
    expect(pushFail.outcomes[0]?.verified).toBe(false);
    expect(pushFail.outcomes[0]?.error).toContain("Branch push failed");

    // Failed push must NOT be falsely skipped as already verified on retry.
    const prCounters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };
    const prFail = await runMaintenanceCampaign(
      { campaignId: "camp-pr-fail", repoPath: runsDir, baseBranch: "main", runsDir, reportsDir },
      makeDeps([eligibleOne], prCounters, {
        createPullRequest: async () => {
          throw new Error("GitHub PR creation failed (500)");
        },
      })
    );
    expect(prFail.status).toBe("ALL_FAILED_OR_BLOCKED");
    expect(prFail.outcomes[0]?.verified).toBe(false);
    expect(prFail.outcomes[0]?.error).toContain("PR creation failed");

    const scanCounters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };
    const sonarDown = await runMaintenanceCampaign(
      {
        campaignId: "camp-sonar-down",
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
        maxScanRetries: 1,
      },
      makeDeps([eligibleOne], scanCounters, {
        scanIssues: async () => {
          scanCounters.scans++;
          throw new Error("SonarQube API request failed (401 Unauthorized)");
        },
      })
    );
    expect(sonarDown.status).toBe("ALL_FAILED_OR_BLOCKED");
    expect(scanCounters.scans).toBe(1); // Non-transient 401 must NOT retry
  });

  it("retries transient errors only and never bypasses risk selection via targetIssueId", async () => {
    let attempts = 0;
    const value = await retryTransient(
      async () => {
        attempts++;
        if (attempts < 2) throw new Error("fetch failed: ECONNRESET");
        return "ok";
      },
      2,
      0
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(2);
    expect(isTransientError(new Error("HTTP 403 permission denied"))).toBe(false);
    expect(isTransientError(new Error("HTTP 503 service unavailable"))).toBe(true);

    const runsDir = await makeTempDir("techdebt-target-guard-");
    const reportsDir = await makeTempDir("techdebt-target-guard-r-");
    const counters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };
    const orchestrator = new TechDebtOrchestrator(runsDir);
    const res = await orchestrator.run(
      {
        runId: "guard-rejected-target",
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
        targetIssueId: rejectedCritical.id,
      },
      makeDeps([eligibleOne, rejectedCritical], counters)
    );

    expect(res.runOutput.status).toBe("succeeded");
    expect(counters.tirion).toEqual([]);
    expect(counters.commits).toEqual([]);
    expect(counters.prs).toEqual([]);
  });

  it("runs pull_request verification mode through provisional draft PR -> PR Sonar analysis -> finalization", async () => {
    const runsDir = await makeTempDir("techdebt-camp-prmode-");
    const reportsDir = await makeTempDir("techdebt-camp-prmode-r-");
    const events: string[] = [];
    const counters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };

    const res = await runMaintenanceCampaign(
      {
        campaignId: "camp-pr-mode",
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
        verificationMode: "pull_request",
      },
      makeDeps([eligibleOne], counters, {
        commitChanges: async (_repo, branch) => {
          events.push(`commit:${branch}`);
          return { committed: true, commitSha: "abc" };
        },
        pushBranch: async (_repo, branch) => {
          events.push(`push:${branch}`);
          return { pushed: true, branch, remote: "origin" };
        },
        createProvisionalPullRequest: async (branch, baseBranch, issueId) => {
          events.push(`provisional:${issueId}`);
          return {
            created: true,
            number: 42,
            url: "https://github.com/org/repo/pull/42",
            branch,
            baseBranch,
            autoMerge: false,
            provisional: true,
            draft: true,
            verificationState: "PROVISIONAL",
          };
        },
        reanalyzeSonarPullRequest: async (_repo, issueId, target) => {
          events.push(`sonar-pr:${target.pullRequestKey}`);
          return {
            triggered: true,
            resolved: true,
            issueId,
            projectKey: "org_repo",
            branch: target.sourceBranch,
            analysisScope: "pull_request",
            repository: "org/repo",
            pullRequestKey: String(target.pullRequestKey),
            pullRequestBranch: target.sourceBranch,
            pullRequestBase: target.baseBranch,
            analyzedFiles: ["src/alpha.ts"],
            ceTaskId: "CE-42",
            ceTaskStatus: "SUCCESS",
            analysisId: "an-42",
            remainingStatus: "RESOLVED_NOT_PRESENT_IN_PR",
            checkedAt: new Date().toISOString(),
            afterIssueIds: [],
            introducedIssueIds: [],
          };
        },
        finalizePullRequest: async (prNumber, branch, baseBranch, chain) => {
          events.push(`finalize:${prNumber}:${chain.status}`);
          return {
            created: false,
            number: prNumber,
            url: `https://github.com/org/repo/pull/${prNumber}`,
            branch,
            baseBranch,
            autoMerge: false,
            provisional: chain.status !== "VERIFIED_FIXED",
            draft: chain.status !== "VERIFIED_FIXED",
            verificationState: chain.status === "VERIFIED_FIXED" ? "VERIFIED_FIXED" : "UNVERIFIED",
          };
        },
      })
    );

    expect(res.status).toBe("COMPLETED_VERIFIED");
    expect(res.outcomes[0]?.verified).toBe(true);
    expect(events).toEqual([
      "commit:techdebt/smell-101",
      "push:techdebt/smell-101",
      "provisional:SMELL-101",
      "sonar-pr:42",
      "finalize:42:VERIFIED_FIXED",
    ]);
  });

  it("keeps provisional PR as UNVERIFIED draft when PR-scoped Sonar analysis fails or lacks analyzed files", async () => {
    const runsDir = await makeTempDir("techdebt-camp-prfail-");
    const reportsDir = await makeTempDir("techdebt-camp-prfail-r-");
    let finalizedStatus = "";
    let finalizedDraft = true;
    const counters = { scans: 0, tirion: [], commits: [], pushes: [], prs: [] };

    const res = await runMaintenanceCampaign(
      {
        campaignId: "camp-pr-unverified",
        repoPath: runsDir,
        baseBranch: "main",
        runsDir,
        reportsDir,
        verificationMode: "pull_request",
      },
      makeDeps([eligibleOne], counters, {
        createProvisionalPullRequest: async (branch, baseBranch) => ({
          created: true,
          number: 43,
          url: "https://github.com/org/repo/pull/43",
          branch,
          baseBranch,
          autoMerge: false,
          provisional: true,
          draft: true,
          verificationState: "PROVISIONAL",
        }),
        reanalyzeSonarPullRequest: async (_repo, issueId, target) => ({
          triggered: true,
          resolved: false,
          issueId,
          projectKey: "org_repo",
          branch: target.sourceBranch,
          analysisScope: "pull_request",
          repository: "org/repo",
          pullRequestKey: String(target.pullRequestKey),
          pullRequestBranch: target.sourceBranch,
          pullRequestBase: target.baseBranch,
          analyzedFiles: [],
          ceTaskId: "CE-43",
          ceTaskStatus: "SUCCESS",
          analysisId: "an-43",
          error: "analyzed 0 files",
          checkedAt: new Date().toISOString(),
        }),
        finalizePullRequest: async (prNumber, branch, baseBranch, chain) => {
          finalizedStatus = chain.status;
          finalizedDraft = chain.status !== "VERIFIED_FIXED";
          return {
            created: false,
            number: prNumber,
            url: `https://github.com/org/repo/pull/${prNumber}`,
            branch,
            baseBranch,
            autoMerge: false,
            provisional: true,
            draft: finalizedDraft,
            verificationState: "UNVERIFIED",
          };
        },
      })
    );

    expect(res.status).toBe("ALL_FAILED_OR_BLOCKED");
    expect(res.outcomes[0]?.verified).toBe(false);
    expect(finalizedStatus).toBe("UNVERIFIED");
    expect(finalizedDraft).toBe(true);
  });
});
