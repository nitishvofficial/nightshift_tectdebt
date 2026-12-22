import { runCommand } from "../core/process.js";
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

export async function runRepositoryTests(
  cwd: string,
  commandLine: string,
  timeoutMs = 120_000
): Promise<TestExecutionResult> {
  const isWindows = process.platform === "win32";
  const { command, args } = parseCommandString(commandLine);
  const resolvedCommand = isWindows && command === "npm" ? "npm.cmd" : command;

  const res = await runCommand(resolvedCommand, args, { cwd, timeoutMs });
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

  if (!chain.sonarReanalysis) {
    missingEvidence.push("SonarQube reanalysis result");
  } else if (!chain.sonarReanalysis.triggered || !chain.sonarReanalysis.resolved) {
    missingEvidence.push("SonarQube verification confirming issue resolution");
  }

  const status = missingEvidence.length === 0 ? "VERIFIED_FIXED" : "UNVERIFIED";

  return {
    ...chain,
    status,
    missingEvidence,
    updatedAt: new Date().toISOString(),
  };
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
