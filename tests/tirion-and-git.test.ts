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
import { TirionWorker } from "../src/integrations/tirion/worker.js";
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
          stdout: "Fixed unused constant",
          stderr: "",
          durationMs: 25,
        };
      },
    });

    const res = await worker.execute(repo, issue, plan);
    expect(res.branch).toBe("techdebt/smell-42");
    expect(res.changedFiles).toEqual(["index.ts"]);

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
});
