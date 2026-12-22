import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateVerifiedFixChain,
  persistVerifiedFixChain,
  runRepositoryTests,
} from "../src/agents/quality-guardian.js";
import type { Issue, RiskAssessment, TestExecutionResult, VerifiedFixChain } from "../src/core/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const issue: Issue = {
  id: "SMELL-100",
  title: "Remove unused variable",
  severity: "MINOR",
  type: "CODE_SMELL",
  confidence: 0.96,
  filePath: "src/example.ts",
  line: 10,
  rule: "typescript:S1481",
};

const eligibleAssessment: RiskAssessment = {
  issue,
  risk: "LOW",
  score: 20,
  eligible: true,
  requiresApproval: false,
  reasons: ["Selected: low-risk CODE_SMELL."],
};

function passingCommand(command = "npm", args = ["test"]): TestExecutionResult {
  return {
    command,
    args,
    exitCode: 0,
    timedOut: false,
    passed: true,
    stdout: "PASS",
    stderr: "",
    durationMs: 250,
  };
}

function failingCommand(command = "npm", args = ["test"], stderr = "FAIL"): TestExecutionResult {
  return {
    command,
    args,
    exitCode: 1,
    timedOut: false,
    passed: false,
    stdout: "",
    stderr,
    durationMs: 250,
  };
}

function makeCompleteEvidence(): Omit<VerifiedFixChain, "missingEvidence" | "status" | "updatedAt"> {
  return {
    issue,
    riskAssessment: eligibleAssessment,
    fixPlan: {
      issueId: issue.id,
      summary: "Remove unused var",
      instructions: "Delete unused var",
      allowedFiles: ["src/example.ts"],
      requiresApproval: false,
      verificationSteps: [],
    },
    baseline: {
      branch: "main",
      commit: "0123456789abcdef0123456789abcdef01234567",
      clean: true,
      testResult: passingCommand("npm", ["test"]),
      buildResult: passingCommand("npm", ["run", "build"]),
    },
    workerIdentity: {
      command: "tirion",
      model: "gpt-4-1",
    },
    tirionExecution: {
      command: "tirion",
      args: ["--prompt", "fix"],
      branch: "techdebt/smell-100",
      cwd: "/repo",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "ok",
      stderr: "",
      durationMs: 100,
      changedFiles: ["src/example.ts"],
    },
    gitDiff: {
      branch: "techdebt/smell-100",
      baseBranch: "main",
      changedFiles: ["src/example.ts"],
      unexpectedFiles: [],
      diffText: "-const x = 1;",
      insertions: 0,
      deletions: 1,
      valid: true,
      reasons: [],
      diffHash: "a".repeat(64),
    },
    testResult: passingCommand("npm", ["test"]),
    buildResult: passingCommand("npm", ["run", "build"]),
    sonarReanalysis: {
      triggered: true,
      resolved: true,
      issueId: issue.id,
      projectKey: "org_repo",
      branch: "techdebt/smell-100",
      ceTaskId: "CE-TASK-1",
      ceTaskStatus: "SUCCESS",
      analysisId: "analysis-123",
      remainingStatus: "RESOLVED",
      checkedAt: new Date().toISOString(),
      afterIssueIds: [],
    },
    sonarEvidence: {
      beforeIssueIds: [issue.id],
      afterIssueIds: [],
      introducedIssueIds: [],
    },
  };
}

describe("Quality Guardian - Verified Fix Chain", () => {
  it("never marks a fix as successful without full evidence", () => {
    const chain = evaluateVerifiedFixChain({
      issue,
      riskAssessment: eligibleAssessment,
      fixPlan: {
        issueId: issue.id,
        summary: "Remove unused var",
        instructions: "Delete unused var",
        allowedFiles: ["src/example.ts"],
        requiresApproval: false,
        verificationSteps: [],
      },
      tirionExecution: {
        command: "tirion",
        args: ["--prompt", "fix"],
        branch: "techdebt/smell-100",
        cwd: "/repo",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok",
        stderr: "",
        durationMs: 100,
        changedFiles: ["src/example.ts"],
      },
    });

    expect(chain.status).toBe("UNVERIFIED");
    expect(chain.missingEvidence).toEqual([
      "Passing pre-fix baseline (branch, commit, working tree, tests)",
      "Git diff inspection",
      "Test execution result",
      "Passing TypeScript build",
      "SonarQube reanalysis result",
    ]);
  });

  it("marks fix VERIFIED_FIXED only when all evidence passes", () => {
    const chain = evaluateVerifiedFixChain(makeCompleteEvidence());

    expect(chain.status).toBe("VERIFIED_FIXED");
    expect(chain.missingEvidence).toEqual([]);
  });

  it("rejects fixes when tests fail, build fails, baseline fails, or diff is invalid", () => {
    const chain = evaluateVerifiedFixChain({
      issue,
      riskAssessment: eligibleAssessment,
      fixPlan: {
        issueId: issue.id,
        summary: "Remove unused var",
        instructions: "Delete unused var",
        allowedFiles: ["src/example.ts"],
        requiresApproval: false,
        verificationSteps: [],
      },
      tirionExecution: {
        command: "tirion",
        args: ["--prompt", "fix"],
        branch: "techdebt/smell-100",
        cwd: "/repo",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok",
        stderr: "",
        durationMs: 100,
        changedFiles: ["src/example.ts", "package.json"],
      },
      gitDiff: {
        branch: "techdebt/smell-100",
        baseBranch: "main",
        changedFiles: ["src/example.ts", "package.json"],
        unexpectedFiles: ["package.json"],
        diffText: "",
        insertions: 1,
        deletions: 1,
        valid: false,
        reasons: ["Unexpected file modifications detected: package.json"],
      },
      testResult: failingCommand("npm", ["test"]),
      sonarReanalysis: {
        triggered: true,
        resolved: false,
        issueId: issue.id,
        remainingStatus: "OPEN",
        checkedAt: new Date().toISOString(),
      },
    });

    expect(chain.status).toBe("UNVERIFIED");
    expect(chain.missingEvidence).toHaveLength(5);
  });

  it("fails verification when baseline is dirty, baseline tests fail, or baseline build fails", () => {
    const dirty = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      baseline: { ...makeCompleteEvidence().baseline!, clean: false },
    });
    expect(dirty.status).toBe("UNVERIFIED");
    expect(dirty.missingEvidence).toContain("Passing pre-fix baseline (branch, commit, working tree, tests)");

    const badBaselineTests = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      baseline: { ...makeCompleteEvidence().baseline!, testResult: failingCommand() },
    });
    expect(badBaselineTests.status).toBe("UNVERIFIED");
    expect(badBaselineTests.missingEvidence).toContain("Passing pre-fix baseline (branch, commit, working tree, tests)");

    const badBaselineBuild = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      baseline: { ...makeCompleteEvidence().baseline!, buildResult: failingCommand("npm", ["run", "build"]) },
    });
    expect(badBaselineBuild.status).toBe("UNVERIFIED");
    expect(badBaselineBuild.missingEvidence).toContain("Passing pre-fix baseline build");
  });

  it("fails verification on Tirion failure, timeout, post-fix build failure, and newly introduced Sonar issues", () => {
    const tirionFail = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      tirionExecution: { ...makeCompleteEvidence().tirionExecution!, exitCode: 1 },
    });
    expect(tirionFail.status).toBe("UNVERIFIED");
    expect(tirionFail.missingEvidence).toContain("Successful Tirion execution");

    const tirionTimeout = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      tirionExecution: { ...makeCompleteEvidence().tirionExecution!, timedOut: true },
    });
    expect(tirionTimeout.status).toBe("UNVERIFIED");
    expect(tirionTimeout.missingEvidence).toContain("Successful Tirion execution");

    const buildFail = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      buildResult: failingCommand("npm", ["run", "build"], "TS2322"),
    });
    expect(buildFail.status).toBe("UNVERIFIED");
    expect(buildFail.missingEvidence).toContain("Passing TypeScript build");

    const introducedSonar = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      sonarEvidence: {
        beforeIssueIds: [issue.id],
        afterIssueIds: ["NEW-SMELL-999"],
        introducedIssueIds: ["NEW-SMELL-999"],
      },
    });
    expect(introducedSonar.status).toBe("UNVERIFIED");
    expect(introducedSonar.missingEvidence).toContain(
      "No newly introduced SonarQube issues (NEW-SMELL-999)"
    );
  });

  it("returns REJECTED or PENDING_APPROVAL for ineligible assessments", () => {
    const rejected = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      riskAssessment: { ...eligibleAssessment, eligible: false, requiresApproval: false },
    });
    expect(rejected.status).toBe("REJECTED");

    const pending = evaluateVerifiedFixChain({
      ...makeCompleteEvidence(),
      riskAssessment: { ...eligibleAssessment, eligible: false, requiresApproval: true },
    });
    expect(pending.status).toBe("PENDING_APPROVAL");
  });

  it("persists VerifiedFixChain evidence safely to disk", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "techdebt-evidence-"));
    tempDirs.push(dir);
    const chain = evaluateVerifiedFixChain(makeCompleteEvidence());
    const savedPath = await persistVerifiedFixChain(dir, chain);

    expect(path.basename(savedPath)).toBe("SMELL-100-verified-fix-chain.json");
    const parsed = JSON.parse(await readFile(savedPath, "utf8")) as VerifiedFixChain;
    expect(parsed.status).toBe("VERIFIED_FIXED");
    expect(parsed.baseline?.commit).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(parsed.buildResult?.passed).toBe(true);
    expect(parsed.gitDiff?.diffHash).toBe("a".repeat(64));
  });

  it("executes npm commands shell-free without EINVAL on Windows Node 24", async () => {
    const res = await runRepositoryTests(process.cwd(), "npm --version", 15_000);
    expect(res.passed).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("refuses VERIFIED_FIXED when Sonar CE status, analysisId, branch, or afterIssueIds are missing or mismatched", () => {
    const base = makeCompleteEvidence();

    const pendingCe = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: { ...base.sonarReanalysis!, ceTaskStatus: "PENDING" },
    });
    expect(pendingCe.status).toBe("UNVERIFIED");
    expect(pendingCe.missingEvidence).toContain("Successful SonarCloud Compute Engine task (status SUCCESS)");

    const missingAnalysisId = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: { ...base.sonarReanalysis!, analysisId: undefined },
    });
    expect(missingAnalysisId.status).toBe("UNVERIFIED");
    expect(missingAnalysisId.missingEvidence).toContain("SonarCloud analysis ID");

    const wrongBranch = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: { ...base.sonarReanalysis!, branch: "main" },
    });
    expect(wrongBranch.status).toBe("UNVERIFIED");
    expect(wrongBranch.missingEvidence).toContain(
      "SonarCloud branch mismatch (expected techdebt/smell-100, got main)"
    );

    const missingSnapshot = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: { ...base.sonarReanalysis!, afterIssueIds: undefined },
      sonarEvidence: { beforeIssueIds: [issue.id] },
    });
    expect(missingSnapshot.status).toBe("UNVERIFIED");
    expect(missingSnapshot.missingEvidence).toContain("Post-fix SonarCloud branch issue snapshot");
  });

  it("validates PR-scoped SonarCloud evidence and rejects empty analyzedFiles or mismatched branches", () => {
    const base = makeCompleteEvidence();
    const okPr = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: {
        ...base.sonarReanalysis!,
        analysisScope: "pull_request",
        repository: "owner/repo",
        pullRequestKey: "4",
        pullRequestBranch: "techdebt/smell-100",
        pullRequestBase: "main",
        analyzedFiles: ["src/example.ts"],
      },
    });
    expect(okPr.status).toBe("VERIFIED_FIXED");

    const emptyFilesPr = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: {
        ...base.sonarReanalysis!,
        analysisScope: "pull_request",
        repository: "owner/repo",
        pullRequestKey: "4",
        pullRequestBranch: "techdebt/smell-100",
        pullRequestBase: "main",
        analyzedFiles: [],
      },
    });
    expect(emptyFilesPr.status).toBe("UNVERIFIED");
    expect(emptyFilesPr.missingEvidence).toContain(
      "SonarCloud PR analyzed files proof (empty PR issue list is insufficient)"
    );

    const wrongTargetPr = evaluateVerifiedFixChain({
      ...base,
      sonarReanalysis: {
        ...base.sonarReanalysis!,
        analysisScope: "pull_request",
        repository: "owner/repo",
        pullRequestKey: "4",
        pullRequestBranch: "techdebt/smell-100",
        pullRequestBase: "develop",
        analyzedFiles: ["src/example.ts"],
      },
    });
    expect(wrongTargetPr.status).toBe("UNVERIFIED");
    expect(wrongTargetPr.missingEvidence).toContain(
      "SonarCloud PR target branch mismatch (expected main, got develop)"
    );
  });
});
