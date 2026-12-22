import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/core/process.js";
import {
  commitBranchChanges,
  ensureIsolatedBranch,
  inspectGitDiff,
  isProtectedBranch,
} from "../src/integrations/github/git.js";
import { TirionWorker, parseTirionRateLimit } from "../src/integrations/tirion/worker.js";
import { createFixPlan } from "../src/agents/planner.js";
import { assessIssue } from "../src/core/risk-engine.js";

const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "techdebt-git-"));
  tempDirs.push(dir);
  await runCommand("git", ["init", "-b", "main"], { cwd: dir });
  await runCommand("git", ["config", "user.name", "TechDebt Test"], { cwd: dir });
  await runCommand("git", ["config", "user.email", "techdebt@example.com"], { cwd: dir });
  await writeFile(path.join(dir, "index.ts"), "export const unused = 1;\nexport const value = 42;\n", "utf8");
  await writeFile(path.join(dir, "other.ts"), "export const other = true;\n", "utf8");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-m", "initial commit"], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Git isolation and Tirion worker", () => {
  it("refuses to operate on protected branches", async () => {
    const repo = await makeTempGitRepo();
    expect(isProtectedBranch("main")).toBe(true);
    expect(isProtectedBranch("master")).toBe(true);
    expect(isProtectedBranch("techdebt/smell-1")).toBe(false);
    await expect(ensureIsolatedBranch(repo, "main", "main")).rejects.toThrow(/protected/i);
  });

  it("isolates Tirion changes on a dedicated branch and prevents unexpected files", async () => {
    const repo = await makeTempGitRepo();
    const issue = {
      id: "SMELL-42",
      title: "Remove unused constant",
      severity: "MINOR" as const,
      type: "CODE_SMELL" as const,
      confidence: 0.98,
      filePath: "index.ts",
      line: 1,
      rule: "typescript:S1481",
    };
    const plan = createFixPlan(issue, assessIssue(issue));

    const worker = new TirionWorker({
      baseBranch: "main",
      runner: async (command, args, cwd) => {
        await writeFile(path.join(cwd, "index.ts"), "export const value = 42;\n", "utf8");
        return {
          command,
          args: [...args],
          cwd,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: JSON.stringify({ rootCause: "Unused declaration", filesChanged: ["index.ts"], proposedFix: "Removed declaration", tests: [], testResults: "not run", remainingRisks: [] }),
          stderr: "",
          durationMs: 25,
        };
      },
    });

    const res = await worker.execute(repo, issue, plan);
    expect(res.branch).toBe("techdebt/smell-42");
    expect(res.changedFiles).toEqual(["index.ts"]);
    expect(res.args[0]).toBe("--prompt");

    const validDiff = await inspectGitDiff(repo, "main", ["index.ts"]);
    expect(validDiff.valid).toBe(true);
    expect(validDiff.deletions).toBe(1);

    // Commit and verify duplicate commit prevention
    const firstCommit = await commitBranchChanges(repo, res.branch, "fix(techdebt): SMELL-42", ["index.ts"], "main");
    expect(firstCommit.committed).toBe(true);
    const secondCommit = await commitBranchChanges(repo, res.branch, "fix(techdebt): SMELL-42", ["index.ts"], "main");
    expect(secondCommit.committed).toBe(false);
    expect(secondCommit.reason).toContain("Duplicate commit prevented");

    // Touch an unexpected file and verify diff inspection rejects it
    await writeFile(path.join(repo, "other.ts"), "export const other = false;\n", "utf8");
    const invalidDiff = await inspectGitDiff(repo, "main", ["index.ts"]);
    expect(invalidDiff.valid).toBe(false);
    expect(invalidDiff.unexpectedFiles).toEqual(["other.ts"]);
  });

  it("blocks path traversal outside target repository", async () => {
    const repo = await makeTempGitRepo();
    const issue = {
      id: "SMELL-BAD",
      title: "Traversal test",
      severity: "MINOR" as const,
      type: "CODE_SMELL" as const,
      confidence: 0.99,
      filePath: "../outside.ts",
    };
    const worker = new TirionWorker({ baseBranch: "main" });
    await expect(worker.execute(repo, issue, createFixPlan(issue, assessIssue(issue)))).rejects.toThrow(
      /escapes target repository/
    );
  });

  it("rejects unsafe issues and dirty worktrees before runner execution", async () => {
    const repo = await makeTempGitRepo();
    const issue = { id: "MAJOR", title: "Major smell", severity: "MAJOR" as const, type: "CODE_SMELL" as const, confidence: 0.95, filePath: "index.ts" };
    const runner = async () => { throw new Error("runner should not execute"); };
    const worker = new TirionWorker({ baseBranch: "main", runner });
    await expect(worker.execute(repo, issue, createFixPlan(issue, assessIssue(issue)))).rejects.toThrow(/handoff rejected/i);
    const safe = { ...issue, id: "SAFE", severity: "MINOR" as const };
    await writeFile(path.join(repo, "other.ts"), "dirty\n", "utf8");
    await expect(worker.execute(repo, safe, createFixPlan(safe, assessIssue(safe)))).rejects.toThrow(/working tree has changes/i);
    expect((await runCommand("git", ["branch", "--show-current"], { cwd: repo })).stdout.trim()).toBe("main");
  });

  it("rejects malformed structured worker output", async () => {
    const repo = await makeTempGitRepo();
    const issue = { id: "SMELL-OK", title: "Remove unused constant", severity: "MINOR" as const, type: "CODE_SMELL" as const, confidence: 0.98, filePath: "index.ts" };
    const worker = new TirionWorker({ baseBranch: "main", runner: async (command, args, cwd) => ({ command, args: [...args], cwd, exitCode: 0, signal: null, timedOut: false, stdout: "not json", stderr: "", durationMs: 1 }) });
    await expect(worker.execute(repo, issue, createFixPlan(issue, assessIssue(issue)))).rejects.toThrow(/malformed structured output/i);
  });

  it("preserves timed-out worker result", async () => {
    const repo = await makeTempGitRepo();
    const issue = { id: "SMELL-TIMEOUT", title: "Remove unused constant", severity: "MINOR" as const, type: "CODE_SMELL" as const, confidence: 0.98, filePath: "index.ts" };
    const worker = new TirionWorker({ baseBranch: "main", runner: async (command, args, cwd) => ({ command, args: [...args], cwd, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "", durationMs: 100 }) });
    const result = await worker.execute(repo, issue, createFixPlan(issue, assessIssue(issue)));
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it("detects HTTP 429 rate limits, retries short windows once, skips long waits, and never retries auth failures", async () => {
    expect(parseTirionRateLimit("GitHub Copilot 429 Too Many Requests; retry after 42m 43s")).toEqual({
      isRateLimited: true,
      retryAfterMs: (42 * 60 + 43) * 1000,
      retryHint: "retry after 42m 43s",
    });

    const repo = await makeTempGitRepo();
    const issue = { id: "SMELL-429-LONG", title: "Remove unused constant", severity: "MINOR" as const, type: "CODE_SMELL" as const, confidence: 0.98, filePath: "index.ts" };
    let longCalls = 0;
    const longWorker = new TirionWorker({
      baseBranch: "main",
      maxRateLimitRetries: 2,
      maxRetryDelayMs: 1000,
      runner: async (command, args, cwd) => {
        longCalls++;
        return { command, args: [...args], cwd, exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "429 Too Many Requests; retry after 42m 43s", durationMs: 5 };
      },
    });
    const longRes = await longWorker.execute(repo, issue, createFixPlan(issue, assessIssue(issue)));
    expect(longCalls).toBe(1);
    expect(longRes.rateLimited).toBe(true);
    expect(longRes.retryAfterMs).toBe((42 * 60 + 43) * 1000);

    const repo2 = await makeTempGitRepo();
    const issue2 = { ...issue, id: "SMELL-429-SHORT" };
    let shortCalls = 0;
    const shortWorker = new TirionWorker({
      baseBranch: "main",
      maxRateLimitRetries: 1,
      maxRetryDelayMs: 5000,
      sleepImpl: async () => {},
      runner: async (command, args, cwd) => {
        shortCalls++;
        if (shortCalls === 1) {
          return { command, args: [...args], cwd, exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "429 Too Many Requests; retry after 1s", durationMs: 5 };
        }
        return {
          command,
          args: [...args],
          cwd,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: JSON.stringify({ rootCause: "Unused", filesChanged: ["index.ts"], proposedFix: "Removed", tests: [], testResults: "not run", remainingRisks: [] }),
          stderr: "",
          durationMs: 10,
        };
      },
    });
    const shortRes = await shortWorker.execute(repo2, issue2, createFixPlan(issue2, assessIssue(issue2)));
    expect(shortCalls).toBe(2);
    expect(shortRes.exitCode).toBe(0);
    expect(shortRes.rateLimited).toBeUndefined();

    const repo3 = await makeTempGitRepo();
    const issue3 = { ...issue, id: "SMELL-401" };
    let authCalls = 0;
    const authWorker = new TirionWorker({
      baseBranch: "main",
      maxRateLimitRetries: 2,
      runner: async (command, args, cwd) => {
        authCalls++;
        return { command, args: [...args], cwd, exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "401 Unauthorized", durationMs: 5 };
      },
    });
    const authRes = await authWorker.execute(repo3, issue3, createFixPlan(issue3, assessIssue(issue3)));
    expect(authCalls).toBe(1);
    expect(authRes.rateLimited).toBeUndefined();
  });
});
