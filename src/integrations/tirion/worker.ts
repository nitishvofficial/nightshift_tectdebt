import { resolveRepoPath } from "../../core/config.js";
import { runCommand, type CommandResult } from "../../core/process.js";
import type { FixPlan, Issue, TirionExecutionResult } from "../../core/types.js";
import { ensureIsolatedBranch, listChangedFiles } from "../github/git.js";

export interface TirionWorkerOptions {
  command?: string;
  timeoutMs?: number;
  baseBranch?: string;
  runner?: (command: string, args: readonly string[], cwd: string, timeoutMs: number) => Promise<CommandResult>;
}

export function buildTirionPrompt(issue: Issue, plan: FixPlan): string {
  return [
    `Fix SonarQube issue ${issue.id}${issue.rule ? ` (${issue.rule})` : ""}.`,
    `File: ${issue.filePath ?? "unspecified"}${issue.line ? `:${issue.line}` : ""}`,
    `Severity: ${issue.severity} | Type: ${issue.type}`,
    `Problem: ${issue.message ?? issue.title}`,
    `Plan: ${plan.instructions}`,
    `Allowed files: ${plan.allowedFiles.length > 0 ? plan.allowedFiles.join(", ") : "issue target file only"}`,
    "Do not modify unrelated files, do not commit directly to main, and preserve existing behavior.",
  ].join("\n");
}

export function branchNameForIssue(issueId: string): string {
  const safe = issueId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `techdebt/${safe || "issue"}`;
}

export class TirionWorker {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly baseBranch: string;
  private readonly runner?: TirionWorkerOptions["runner"];

  constructor(options: TirionWorkerOptions = {}) {
    this.command = options.command ?? "tirion";
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.baseBranch = options.baseBranch ?? "main";
    this.runner = options.runner;
  }

  async execute(repoPath: string, issue: Issue, plan: FixPlan): Promise<TirionExecutionResult> {
    if (issue.filePath) {
      // Security check: ensure target file is strictly inside target repo
      resolveRepoPath(repoPath, issue.filePath);
    }

    const branch = branchNameForIssue(issue.id);
    await ensureIsolatedBranch(repoPath, branch, this.baseBranch);

    const prompt = buildTirionPrompt(issue, plan);
    const args = ["--task", prompt];

    const cmdResult = this.runner
      ? await this.runner(this.command, args, repoPath, this.timeoutMs)
      : await runCommand(this.command, args, {
          cwd: repoPath,
          timeoutMs: this.timeoutMs,
        });

    const changedFiles = await listChangedFiles(repoPath, this.baseBranch);

    return {
      command: cmdResult.command,
      args: cmdResult.args,
      branch,
      cwd: repoPath,
      exitCode: cmdResult.exitCode,
      signal: cmdResult.signal,
      timedOut: cmdResult.timedOut,
      stdout: cmdResult.stdout,
      stderr: cmdResult.stderr,
      durationMs: cmdResult.durationMs,
      changedFiles,
    };
  }
}
