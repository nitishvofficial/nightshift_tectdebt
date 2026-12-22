import { describe, expect, it } from "vitest";
import { evaluateVerifiedFixChain } from "../src/agents/quality-guardian.js";
import type { Issue, RiskAssessment } from "../src/core/types.js";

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
  eligible: true,
  requiresApproval: false,
  reasons: ["Selected: low-risk CODE_SMELL."],
};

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
        args: ["--task", "fix"],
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
      "Git diff inspection",
      "Test execution result",
      "SonarQube reanalysis result",
    ]);
  });

  it("marks fix VERIFIED_FIXED only when all evidence passes", () => {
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
        args: ["--task", "fix"],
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
      },
      testResult: {
        command: "npm",
        args: ["test"],
        exitCode: 0,
        timedOut: false,
        passed: true,
        stdout: "PASS",
        stderr: "",
        durationMs: 500,
      },
      sonarReanalysis: {
        triggered: true,
        resolved: true,
        issueId: issue.id,
        remainingStatus: "RESOLVED",
        checkedAt: new Date().toISOString(),
      },
    });

    expect(chain.status).toBe("VERIFIED_FIXED");
    expect(chain.missingEvidence).toEqual([]);
  });

  it("rejects fixes when tests fail or diff is invalid", () => {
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
        args: ["--task", "fix"],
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
      testResult: {
        command: "npm",
        args: ["test"],
        exitCode: 1,
        timedOut: false,
        passed: false,
        stdout: "",
        stderr: "FAIL",
        durationMs: 500,
      },
      sonarReanalysis: {
        triggered: true,
        resolved: false,
        issueId: issue.id,
        remainingStatus: "OPEN",
        checkedAt: new Date().toISOString(),
      },
    });

    expect(chain.status).toBe("UNVERIFIED");
    expect(chain.missingEvidence).toHaveLength(3);
  });
});
