import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { buildGitEnv } from "../../core/env.js";
import { runCommand } from "../../core/process.js";
import type { GitDiffInspection } from "../../core/types.js";

const MAX_INSPECT_FILE_BYTES = 2 * 1024 * 1024;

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

export function isSecretBearingPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(normalized);
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    return false;
  }
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "id_ecdsa"
  );
}

/**
 * Scans text for likely credentials and private keys.
 * Returns rule labels ONLY — never includes matched secret values.
 */
export function scanTextForSecrets(text: string): string[] {
  const findings = new Set<string>();
  if (/\bgh[pousr]_[A-Za-z0-9]{20,}\b/.test(text)) {
    findings.add("GitHub token pattern (gh*_...)");
  }
  if (/\bgithub_pat_[A-Za-z0-9_]{20,}\b/.test(text)) {
    findings.add("GitHub fine-grained PAT pattern (github_pat_...)");
  }
  if (/\bsq[up]_[A-Za-z0-9]{20,}\b/.test(text)) {
    findings.add("SonarQube token pattern (sq*_...)");
  }
  if (/\bsk-[A-Za-z0-9_-]{20,}\b/.test(text)) {
    findings.add("API key pattern (sk-...)");
  }
  if (/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/.test(text)) {
    findings.add("Private key header");
  }
  const assignmentRegex = /\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?([^\s"']{6,})/gi;
  let match: RegExpExecArray | null;
  while ((match = assignmentRegex.exec(text)) !== null) {
    const candidate = match[1] ?? "";
    // Ignore obvious documentation placeholders and booleans/redacted markers.
    if (
      /^(?:<[^>]+>|\$\{[^}]+\}|\[redacted\]|your[-_]|example|placeholder|changeme|true|false|null|undefined|process\.env)/i.test(
        candidate
      )
    ) {
      continue;
    }
    findings.add("Secret-like assignment");
    break;
  }
  return [...findings];
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

async function inspectFileContentForSecrets(cwd: string, relPath: string): Promise<{ reasons: string[]; text?: string }> {
  const fullPath = path.resolve(cwd, relPath);
  const root = path.resolve(cwd) + path.sep;
  if (!fullPath.startsWith(root)) {
    return { reasons: [`File path escapes repository: ${relPath}`] };
  }
  let info;
  try {
    info = await stat(fullPath);
  } catch {
    return { reasons: [`Unable to inspect file for secrets: ${relPath}`] };
  }
  if (!info.isFile()) {
    return { reasons: [] };
  }
  if (info.size > MAX_INSPECT_FILE_BYTES) {
    return { reasons: [`File exceeds safe secret-inspection size limit (${info.size} bytes): ${relPath}`] };
  }
  let buf: Buffer;
  try {
    buf = await readFile(fullPath);
  } catch {
    return { reasons: [`Unable to read file for secret inspection: ${relPath}`] };
  }
  if (isBinaryBuffer(buf)) {
    // Binary files cannot be regex-scanned reliably; skip text scanning unless filename is secret-bearing.
    return { reasons: [] };
  }
  const text = buf.toString("utf8");
  const hits = scanTextForSecrets(text);
  if (hits.length > 0) {
    return {
      reasons: hits.map((label) => `Potential credential in "${relPath}": ${label}.`),
      text,
    };
  }
  return { reasons: [], text };
}

export async function getCurrentBranch(cwd: string): Promise<string> {
  const res = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, env: buildGitEnv(process.env) });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to determine current git branch: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function getHeadCommit(cwd: string): Promise<string> {
  const res = await runCommand("git", ["rev-parse", "HEAD"], { cwd, env: buildGitEnv(process.env) });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to determine current git commit: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function isWorkingTreeClean(cwd: string): Promise<boolean> {
  const res = await runCommand("git", ["status", "--porcelain"], { cwd, env: buildGitEnv(process.env) });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to inspect git working tree: ${res.stderr.trim()}`);
  }
  return res.stdout.trim().length === 0;
}

export async function captureGitBaseline(
  cwd: string
): Promise<{ branch: string; commit: string; clean: boolean }> {
  const [branch, commit, clean] = await Promise.all([
    getCurrentBranch(cwd),
    getHeadCommit(cwd),
    isWorkingTreeClean(cwd),
  ]);
  return { branch, commit, clean };
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const res = await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd,
    env: buildGitEnv(process.env),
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
  const res = await runCommand("git", args, { cwd, env: buildGitEnv(process.env) });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to switch to isolated branch "${branch}": ${res.stderr.trim()}`);
  }
  return branch;
}

export async function listChangedFiles(cwd: string, baseBranch = "main"): Promise<string[]> {
  const env = buildGitEnv(process.env);
  const committed = await runCommand("git", ["diff", "--name-only", `${baseBranch}...HEAD`], { cwd, env });
  const staged = await runCommand("git", ["diff", "--cached", "--name-only"], { cwd, env });
  const working = await runCommand("git", ["diff", "--name-only"], { cwd, env });
  const untracked = await runCommand("git", ["ls-files", "--others", "--exclude-standard"], { cwd, env });

  const files = new Set<string>();
  for (const result of [committed, staged, working, untracked]) {
    if (result.exitCode === 0) {
      for (const line of result.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed.replace(/\\/g, "/"));
      }
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

export async function inspectGitDiff(
  cwd: string,
  baseBranch: string,
  allowedFiles: readonly string[]
): Promise<GitDiffInspection> {
  const env = buildGitEnv(process.env);
  const branch = await getCurrentBranch(cwd);
  const changedFiles = await listChangedFiles(cwd, baseBranch);
  const normalizedAllowed = new Set(allowedFiles.map((f) => f.replace(/\\/g, "/")));

  const unexpectedFiles =
    normalizedAllowed.size > 0
      ? changedFiles.filter((file) => !normalizedAllowed.has(file))
      : [];

  const diffRes = await runCommand("git", ["diff", `${baseBranch}...HEAD`], { cwd, env });
  const stagedRes = await runCommand("git", ["diff", "--cached"], { cwd, env });
  const unstagedRes = await runCommand("git", ["diff"], { cwd, env });
  const untrackedRes = await runCommand("git", ["ls-files", "--others", "--exclude-standard"], { cwd, env });

  const diffParts = [diffRes.stdout, stagedRes.stdout, unstagedRes.stdout].filter((s) => s.trim().length > 0);
  const untrackedFiles =
    untrackedRes.exitCode === 0
      ? untrackedRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/\\/g, "/"))
          .filter(Boolean)
      : [];

  const reasons: string[] = [];
  if (diffRes.truncated || stagedRes.truncated || unstagedRes.truncated) {
    reasons.push("Git diff output was truncated and cannot be safely verified.");
  }
  if (isProtectedBranch(branch, baseBranch)) {
    reasons.push(`Current branch "${branch}" is protected.`);
  }
  if (changedFiles.length === 0) {
    reasons.push("No files were modified.");
  }
  if (unexpectedFiles.length > 0) {
    reasons.push(`Unexpected file modifications detected: ${unexpectedFiles.join(", ")}`);
  }

  for (const file of changedFiles) {
    if (isSecretBearingPath(file)) {
      reasons.push(`Refusing secret-bearing file modification: ${file}`);
    }
  }

  // Inspect actual file contents for untracked files (and tracked changes) so raw tokens can't slip in.
  for (const file of untrackedFiles) {
    if (normalizedAllowed.size > 0 && !normalizedAllowed.has(file)) {
      continue;
    }
    const check = await inspectFileContentForSecrets(cwd, file);
    reasons.push(...check.reasons);
    if (check.text && check.text.trim().length > 0) {
      diffParts.push(`--- /dev/null\n+++ b/${file}\n+${check.text}`);
    }
  }

  const diffText = diffParts.join("\n");
  let insertions = 0;
  let deletions = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) insertions++;
    if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }

  if (diffText.trim().length === 0) reasons.push("Diff contains no content.");
  for (const label of scanTextForSecrets(diffText)) {
    reasons.push(`Diff contains potential credential: ${label}.`);
  }
  if (/^\+.*\b(?:rm\s+-rf|drop\s+database|format\s+[a-z]:)/im.test(diffText)) {
    reasons.push("Diff contains a potentially destructive command.");
  }

  // Deduplicate reasons while preserving order.
  const uniqueReasons = [...new Set(reasons)];

  return {
    branch,
    baseBranch,
    changedFiles,
    unexpectedFiles,
    diffText,
    insertions,
    deletions,
    valid: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    diffHash: createHash("sha256").update(diffText).digest("hex"),
  };
}

export async function commitBranchChanges(
  cwd: string,
  branch: string,
  message: string,
  files: readonly string[],
  baseBranch = "main",
  allowedFiles?: readonly string[]
): Promise<{ committed: boolean; commitSha?: string; reason?: string }> {
  const env = buildGitEnv(process.env);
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

  const normalizedFiles = files.map((file) => file.replace(/\\/g, "/"));
  for (const file of normalizedFiles) {
    if (file.startsWith("/") || file.split("/").includes("..")) {
      throw new Error(`Refusing to commit unsafe path "${file}".`);
    }
    if (isSecretBearingPath(file)) {
      throw new Error(`Refusing to commit secret-bearing file "${file}".`);
    }
  }
  if (allowedFiles && allowedFiles.length > 0) {
    const allowedSet = new Set(allowedFiles.map((file) => file.replace(/\\/g, "/")));
    const unauthorized = normalizedFiles.filter((file) => !allowedSet.has(file));
    if (unauthorized.length > 0) {
      throw new Error(`Refusing to commit unauthorized files: ${unauthorized.join(", ")}`);
    }
  }

  // Scan actual file contents for secrets before staging/committing (fail-closed, never prints secret).
  for (const file of normalizedFiles) {
    const check = await inspectFileContentForSecrets(cwd, file);
    if (check.reasons.length > 0) {
      throw new Error(`Refusing to commit "${file}": ${check.reasons.join(" ")}`);
    }
  }

  // Prevent duplicate commits for the exact same message on the branch (literal string match)
  const logCheck = await runCommand(
    "git",
    ["log", "--fixed-strings", "--grep", message, "--format=%H", "-n", "1"],
    { cwd, env }
  );
  if (logCheck.exitCode === 0 && logCheck.stdout.trim().length > 0) {
    return {
      committed: false,
      commitSha: logCheck.stdout.trim(),
      reason: "Duplicate commit prevented: matching commit already exists on branch.",
    };
  }

  const addRes = await runCommand("git", ["add", "--", ...normalizedFiles], { cwd, env });
  if (addRes.exitCode !== 0) {
    throw new Error(`git add failed: ${addRes.stderr.trim()}`);
  }

  // Check staged diff only for the requested files so unrelated staged changes are excluded.
  const statusRes = await runCommand("git", ["diff", "--cached", "--name-only", "--", ...normalizedFiles], { cwd, env });
  if (statusRes.exitCode === 0 && statusRes.stdout.trim().length === 0) {
    return { committed: false, reason: "No staged changes to commit." };
  }

  const commitRes = await runCommand("git", ["commit", "--only", "-m", message, "--", ...normalizedFiles], { cwd, env });
  if (commitRes.exitCode !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
  }

  const shaRes = await runCommand("git", ["rev-parse", "HEAD"], { cwd, env });
  return {
    committed: true,
    commitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : undefined,
  };
}

export interface PushBranchOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  baseBranchForDiffCheck?: string;
  redactSecrets?: readonly string[];
}

export async function pushIsolatedBranch(
  cwd: string,
  branch: string,
  baseBranch = "main",
  remote = "origin",
  options: PushBranchOptions = {}
): Promise<{ pushed: boolean; branch: string; remote: string }> {
  if (isProtectedBranch(branch, baseBranch)) {
    throw new Error(`Refusing to push protected branch "${branch}".`);
  }
  const current = await getCurrentBranch(cwd);
  if (current !== branch) {
    throw new Error(`Expected active branch "${branch}", got "${current}".`);
  }

  // Pre-push secret scan on commits ahead of baseBranch (never logs matched secrets).
  const checkEnv = buildGitEnv(process.env);
  const filesRes = await runCommand("git", ["diff", "--name-only", `${baseBranch}...HEAD`], { cwd, env: checkEnv });
  if (filesRes.exitCode === 0) {
    for (const rawFile of filesRes.stdout.split(/\r?\n/)) {
      const file = rawFile.trim().replace(/\\/g, "/");
      if (!file) continue;
      if (isSecretBearingPath(file)) {
        throw new Error(`Refusing to push branch containing secret-bearing file "${file}".`);
      }
    }
  }
  const diffRes = await runCommand("git", ["diff", `${baseBranch}...HEAD`], { cwd, env: checkEnv });
  if (diffRes.exitCode === 0) {
    if (diffRes.truncated) {
      throw new Error("Refusing to push branch: diff exceeds secret-inspection capture limit.");
    }
    const secretHits = scanTextForSecrets(diffRes.stdout);
    if (secretHits.length > 0) {
      throw new Error(`Refusing to push branch: potential credential detected (${secretHits.join(", ")}).`);
    }
  }

  // Never force-push. Always pass per-subprocess env (never mutate global process.env).
  const pushEnv = options.env ?? checkEnv;
  const pushRes = await runCommand("git", ["push", "-u", remote, branch], {
    cwd,
    env: pushEnv,
    timeoutMs: options.timeoutMs ?? 60_000,
  });
  if (pushRes.exitCode !== 0 || pushRes.timedOut) {
    let errText = (pushRes.stderr.trim() || pushRes.stdout.trim() || (pushRes.timedOut ? "git push timed out." : `exit ${pushRes.exitCode}`));
    if (options.redactSecrets) {
      for (const secret of options.redactSecrets) {
        if (secret) errText = errText.split(secret).join("[REDACTED]");
      }
    }
    errText = errText.replace(/AUTHORIZATION:\s*basic\s+\S+/gi, "AUTHORIZATION: [REDACTED]");
    throw new Error(`git push failed: ${errText}`);
  }
  return { pushed: true, branch, remote };
}
