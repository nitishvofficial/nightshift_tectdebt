import { runCommand } from "../../core/process.js";
import type { GitDiffInspection } from "../../core/types.js";

export function isProtectedBranch(branch: string, baseBranch = "main"): boolean {
  const normalized = branch.trim().toLowerCase();
  return (
    normalized === baseBranch.toLowerCase() ||
    normalized === "main" ||
    normalized === "master" ||
    normalized === "production" ||
    normalized === "prod"
  );
}

export async function getCurrentBranch(cwd: string): Promise<string> {
  const res = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to determine current git branch: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const res = await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd,
  });
  return res.exitCode === 0;
}

export async function ensureIsolatedBranch(
  cwd: string,
  branch: string,
  baseBranch = "main"
): Promise<string> {
  if (isProtectedBranch(branch, baseBranch)) {
    throw new Error(`Refusing to work on protected branch "${branch}".`);
  }

  const exists = await branchExists(cwd, branch);
  const args = exists ? ["checkout", branch] : ["checkout", "-b", branch, baseBranch];
  const res = await runCommand("git", args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to switch to isolated branch "${branch}": ${res.stderr.trim()}`);
  }
  return branch;
}

export async function listChangedFiles(cwd: string, baseBranch = "main"): Promise<string[]> {
  const committed = await runCommand("git", ["diff", "--name-only", `${baseBranch}...HEAD`], { cwd });
  const working = await runCommand("git", ["diff", "--name-only"], { cwd });
  const untracked = await runCommand("git", ["ls-files", "--others", "--exclude-standard"], { cwd });

  const files = new Set<string>();
  for (const result of [committed, working, untracked]) {
    if (result.exitCode === 0) {
      for (const line of result.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed.replace(/\\/g, "/"));
      }
    }
  }
  return [...files].sort();
}

export async function inspectGitDiff(
  cwd: string,
  baseBranch: string,
  allowedFiles: readonly string[]
): Promise<GitDiffInspection> {
  const branch = await getCurrentBranch(cwd);
  const changedFiles = await listChangedFiles(cwd, baseBranch);
  const normalizedAllowed = new Set(allowedFiles.map((f) => f.replace(/\\/g, "/")));

  const unexpectedFiles =
    normalizedAllowed.size > 0
      ? changedFiles.filter((file) => !normalizedAllowed.has(file))
      : [];

  const diffRes = await runCommand("git", ["diff", `${baseBranch}...HEAD`], { cwd });
  const unstagedRes = await runCommand("git", ["diff"], { cwd });
  const diffText = [diffRes.stdout, unstagedRes.stdout].filter((s) => s.trim().length > 0).join("\n");

  let insertions = 0;
  let deletions = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) insertions++;
    if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }

  const reasons: string[] = [];
  if (isProtectedBranch(branch, baseBranch)) {
    reasons.push(`Current branch "${branch}" is protected.`);
  }
  if (changedFiles.length === 0) {
    reasons.push("No files were modified.");
  }
  if (unexpectedFiles.length > 0) {
    reasons.push(`Unexpected file modifications detected: ${unexpectedFiles.join(", ")}`);
  }

  return {
    branch,
    baseBranch,
    changedFiles,
    unexpectedFiles,
    diffText,
    insertions,
    deletions,
    valid: reasons.length === 0,
    reasons,
  };
}

export async function commitBranchChanges(
  cwd: string,
  branch: string,
  message: string,
  files: readonly string[],
  baseBranch = "main"
): Promise<{ committed: boolean; commitSha?: string; reason?: string }> {
  if (isProtectedBranch(branch, baseBranch)) {
    throw new Error(`Refusing to commit directly to protected branch "${branch}".`);
  }

  const current = await getCurrentBranch(cwd);
  if (current !== branch) {
    throw new Error(`Expected active branch "${branch}", got "${current}".`);
  }

  if (files.length === 0) {
    return { committed: false, reason: "No files to commit." };
  }

  // Prevent duplicate commits for the exact same message on the branch
  const logCheck = await runCommand("git", ["log", "--grep", message, "--format=%H", "-n", "1"], {
    cwd,
  });
  if (logCheck.exitCode === 0 && logCheck.stdout.trim().length > 0) {
    return {
      committed: false,
      commitSha: logCheck.stdout.trim(),
      reason: "Duplicate commit prevented: matching commit already exists on branch.",
    };
  }

  const addRes = await runCommand("git", ["add", "--", ...files], { cwd });
  if (addRes.exitCode !== 0) {
    throw new Error(`git add failed: ${addRes.stderr.trim()}`);
  }

  const statusRes = await runCommand("git", ["diff", "--cached", "--name-only"], { cwd });
  if (statusRes.exitCode === 0 && statusRes.stdout.trim().length === 0) {
    return { committed: false, reason: "No staged changes to commit." };
  }

  const commitRes = await runCommand("git", ["commit", "-m", message], { cwd });
  if (commitRes.exitCode !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
  }

  const shaRes = await runCommand("git", ["rev-parse", "HEAD"], { cwd });
  return {
    committed: true,
    commitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : undefined,
  };
}
