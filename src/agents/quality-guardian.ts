import { buildTestEnv } from "../core/env.js";
import { writeFileAtomic } from "../core/persistence.js";
import { runCommand } from "../core/process.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  GitDiffInspection,
  SonarReanalysisResult,
  TestExecutionResult,
  VerifiedFixChain,
} from "../core/types.js";
import { inspectGitDiff } from "../integrations/github/git.js";

export function parseCommandString(commandLine: string): { command: string; args: string[] } {
  const parts = commandLine.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || !parts[0]) {
    throw new Error("Command line must be non-empty.");
  }
  return { command: parts[0], args: parts.slice(1) };
}

function resolvePlatformCommand(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32" && (command === "npm" || command === "npm.cmd")) {
    const npmCli = path.resolve(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) {
      return { command: process.execPath, args: [npmCli, ...args] };
    }
    return { command: "npm.cmd", args };
  }
  return { command, args };
}

export async function runRepositoryTests(
  cwd: string,
  commandLine: string,
  timeoutMs = 120_000
): Promise<TestExecutionResult> {
  const parsed = parseCommandString(commandLine);
  const { command: resolvedCommand, args } = resolvePlatformCommand(parsed.command, parsed.args);

  const res = await runCommand(resolvedCommand, args, {
    cwd,
    timeoutMs,
    env: buildTestEnv(process.env),
  });
  return {
    command: resolvedCommand,
    args,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    passed: res.exitCode === 0 && !res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: res.durationMs,
  };
}

export async function verifyGitDiff(
  cwd: string,
  baseBranch: string,
  allowedFiles: readonly string[]
): Promise<GitDiffInspection> {
  return inspectGitDiff(cwd, baseBranch, allowedFiles);
}

export function validatePullRequestSonarEvidence(
  chain: Pick<VerifiedFixChain, "sonarReanalysis" | "sonarEvidence" | "tirionExecution" | "gitDiff">
): string[] {
  const issues: string[] = [];
  const sonar = chain.sonarReanalysis;
  if (!sonar || sonar.analysisScope !== "pull_request") return issues;

  if (!sonar.repository) issues.push("SonarCloud PR repository identity");
  if (!sonar.pullRequestKey || !/^[1-9]\d*$/.test(sonar.pullRequestKey)) {
    issues.push("Valid SonarCloud pull request key");
  }
  if (!sonar.pullRequestBranch) {
    issues.push("SonarCloud PR source branch");
  } else if (chain.tirionExecution?.branch && sonar.pullRequestBranch !== chain.tirionExecution.branch) {
    issues.push(
      `SonarCloud PR source branch mismatch (expected ${chain.tirionExecution.branch}, got ${sonar.pullRequestBranch})`
    );
  }
  if (!sonar.pullRequestBase) {
    issues.push("SonarCloud PR target branch");
  } else if (chain.gitDiff?.baseBranch && sonar.pullRequestBase !== chain.gitDiff.baseBranch) {
    issues.push(
      `SonarCloud PR target branch mismatch (expected ${chain.gitDiff.baseBranch}, got ${sonar.pullRequestBase})`
    );
  }
  if (!Array.isArray(sonar.analyzedFiles) || sonar.analyzedFiles.length === 0) {
    issues.push("SonarCloud PR analyzed files proof (empty PR issue list is insufficient)");
  } else if (chain.gitDiff?.changedFiles && chain.gitDiff.changedFiles.length > 0) {
    const analyzedSet = new Set(sonar.analyzedFiles.map((f) => f.replace(/\\/g, "/")));
    const missingFiles = chain.gitDiff.changedFiles
      .map((f) => f.replace(/\\/g, "/"))
      .filter((f) => !analyzedSet.has(f));
    if (missingFiles.length > 0) {
      issues.push(`SonarCloud PR analysis missing changed file(s): ${missingFiles.join(", ")}`);
    }
  }
  return issues;
}

/**
 * Enforces the Verified Fix Chain invariant:
 * "No evidence, no success."
 * A fix is VERIFIED_FIXED only when all required evidence stages exist and pass.
 */
export function evaluateVerifiedFixChain(chain: Omit<VerifiedFixChain, "missingEvidence" | "status" | "updatedAt">): VerifiedFixChain {
  const missingEvidence: string[] = [];

  if (!chain.riskAssessment.eligible) {
    return {
      ...chain,
      status: chain.riskAssessment.requiresApproval ? "PENDING_APPROVAL" : "REJECTED",
      missingEvidence: ["Eligible risk assessment"],
      updatedAt: new Date().toISOString(),
    };
  }

  if (!chain.fixPlan) {
    missingEvidence.push("Fix plan");
  }
  if (!chain.baseline?.commit || !chain.baseline.branch || !chain.baseline.clean || !chain.baseline.testResult?.passed) {
    missingEvidence.push("Passing pre-fix baseline (branch, commit, working tree, tests)");
  }
  if (chain.baseline?.buildResult && !chain.baseline.buildResult.passed) {
    missingEvidence.push("Passing pre-fix baseline build");
  }
  if (!chain.tirionExecution) {
    missingEvidence.push("Tirion execution result");
  } else if (chain.tirionExecution.exitCode !== 0 || chain.tirionExecution.timedOut) {
    missingEvidence.push("Successful Tirion execution");
  }

  if (!chain.gitDiff) {
    missingEvidence.push("Git diff inspection");
  } else if (!chain.gitDiff.valid) {
    missingEvidence.push(`Valid Git diff (${chain.gitDiff.reasons.join("; ")})`);
  }

  if (!chain.testResult) {
    missingEvidence.push("Test execution result");
  } else if (!chain.testResult.passed) {
    missingEvidence.push("Passing test suite");
  }
  if (!chain.buildResult?.passed) missingEvidence.push("Passing TypeScript build");

  if (!chain.sonarReanalysis) {
    missingEvidence.push("SonarQube reanalysis result");
  } else if (!chain.sonarReanalysis.triggered || !chain.sonarReanalysis.resolved) {
    missingEvidence.push("SonarQube verification confirming issue resolution");
  } else {
    if (chain.sonarReanalysis.ceTaskStatus !== "SUCCESS") {
      missingEvidence.push("Successful SonarCloud Compute Engine task (status SUCCESS)");
    }
    if (!chain.sonarReanalysis.analysisId) {
      missingEvidence.push("SonarCloud analysis ID");
    }
    if (!chain.sonarReanalysis.projectKey || !chain.sonarReanalysis.branch) {
      missingEvidence.push("Verified SonarCloud project and branch");
    } else if (chain.tirionExecution?.branch && chain.sonarReanalysis.branch !== chain.tirionExecution.branch) {
      missingEvidence.push(
        `SonarCloud branch mismatch (expected ${chain.tirionExecution.branch}, got ${chain.sonarReanalysis.branch})`
      );
    }
    if (chain.sonarReanalysis.analysisScope === "pull_request") {
      missingEvidence.push(...validatePullRequestSonarEvidence(chain));
    }
    const sonarAfterIds = Array.isArray(chain.sonarReanalysis.afterIssueIds)
      ? chain.sonarReanalysis.afterIssueIds
      : undefined;
    const hasAfterIssues = sonarAfterIds !== undefined;
    if (!hasAfterIssues) {
      missingEvidence.push("Post-fix SonarCloud branch issue snapshot");
    }

    // Recompute introduced issues from trusted beforeIssueIds + sonarReanalysis.afterIssueIds
    // instead of blindly trusting caller-supplied introducedIssueIds arrays.
    const beforeIssueIds = chain.sonarEvidence?.beforeIssueIds;
    if (!Array.isArray(beforeIssueIds)) {
      missingEvidence.push("Baseline SonarCloud issue snapshot (beforeIssueIds)");
    } else if (sonarAfterIds) {
      const beforeSet = new Set(beforeIssueIds);
      const recomputedIntroduced = sonarAfterIds.filter((id) => !beforeSet.has(id));
      const reportedOnSonar = chain.sonarReanalysis.introducedIssueIds ?? [];
      const reportedOnEvidence = chain.sonarEvidence?.introducedIssueIds ?? [];
      const allIntroduced = [
        ...new Set([...recomputedIntroduced, ...reportedOnSonar, ...reportedOnEvidence]),
      ];
      if (allIntroduced.length > 0) {
        missingEvidence.push(`No newly introduced SonarQube issues (${allIntroduced.join(", ")})`);
      }
    }
  }
  if (chain.failureReason && chain.failureReason.trim().length > 0) {
    missingEvidence.push(`Unresolved failure reason: ${chain.failureReason.trim()}`);
  }

  const status = missingEvidence.length === 0 ? "VERIFIED_FIXED" : "UNVERIFIED";

  return {
    ...chain,
    status,
    missingEvidence,
    updatedAt: new Date().toISOString(),
  };
}

export async function persistVerifiedFixChain(directory: string, chain: VerifiedFixChain): Promise<string> {
  const safeId = chain.issue.id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "issue";
  const target = path.resolve(directory, `${safeId}-verified-fix-chain.json`);
  const root = path.resolve(directory) + path.sep;
  if (!target.startsWith(root)) throw new Error("Evidence path escaped its directory.");
  await writeFileAtomic(target, JSON.stringify(chain, null, 2), { mode: 0o600 });
  return target;
}

export function createUnavailableSonarReanalysis(issueId: string, reason: string): SonarReanalysisResult {
  return {
    triggered: false,
    resolved: false,
    issueId,
    error: reason,
    checkedAt: new Date().toISOString(),
  };
}
