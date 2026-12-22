import type { FixPlan, PullRequestResult, VerifiedFixChain } from "../../core/types.js";
import { isProtectedBranch } from "./git.js";

export interface GitHubPrOptions {
  apiUrl?: string;
  token?: string;
  owner: string;
  repo: string;
  branch: string;
  baseBranch: string;
  plan: FixPlan;
  chain: VerifiedFixChain;
  fetchImpl?: typeof fetch;
}

export function buildPullRequestBody(chain: VerifiedFixChain): string {
  const { issue, riskAssessment, fixPlan, gitDiff, testResult, sonarReanalysis } = chain;
  const lines: string[] = [
    "## TechDebt Autonomous Maintenance Fix",
    "",
    "> **Safety Note:** This PR was generated autonomously and is **never auto-merged**. Human review is required.",
    "",
    "### Original SonarQube Issue",
    `- **Issue ID:** \`${issue.id}\``,
    `- **Type:** ${issue.type}`,
    `- **Severity:** ${issue.severity}`,
    `- **Rule:** \`${issue.rule ?? "unknown"}\``,
    `- **Location:** \`${issue.filePath ?? "unknown"}${issue.line ? `:${issue.line}` : ""}\``,
    `- **Message:** ${issue.message ?? issue.title}`,
    "",
    "### Risk Assessment",
    `- **Risk Level:** ${riskAssessment.risk}`,
    ...riskAssessment.reasons.map((r) => `- ${r}`),
    "",
    "### Fix Plan",
    fixPlan?.summary ?? "N/A",
    "",
    "### Verification Evidence",
    `- **Git Diff Valid:** ${gitDiff ? (gitDiff.valid ? "PASS" : "FAIL") : "MISSING"} (${gitDiff?.changedFiles.length ?? 0} file(s), +${gitDiff?.insertions ?? 0}/-${gitDiff?.deletions ?? 0})`,
    `- **Tests Executed:** ${testResult ? (testResult.passed ? "PASS" : "FAIL") : "MISSING"} (\`${testResult?.command ?? "n/a"}\`)`,
    `- **SonarQube Reanalysis:** ${sonarReanalysis ? (sonarReanalysis.resolved ? "RESOLVED" : `NOT RESOLVED (${sonarReanalysis.error ?? sonarReanalysis.remainingStatus ?? "open"})`) : "MISSING"}`,
    `- **Chain Status:** \`${chain.status}\``,
  ];

  if (chain.missingEvidence.length > 0) {
    lines.push("", "### Missing Evidence", ...chain.missingEvidence.map((item) => `- ${item}`));
  }

  return lines.join("\n");
}

export async function createOrFindPullRequest(options: GitHubPrOptions): Promise<PullRequestResult> {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  if (isProtectedBranch(options.branch, options.baseBranch)) {
    throw new Error(`Refusing to open PR from protected branch "${options.branch}".`);
  }

  if (!options.token) {
    return {
      created: false,
      skipped: true,
      reason: "GITHUB_TOKEN is not configured; PR creation skipped.",
      branch: options.branch,
      baseBranch: options.baseBranch,
      autoMerge: false,
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  // Idempotency check: prevent duplicate PRs for the same head branch
  const existingUrl = `${apiUrl}/repos/${options.owner}/${options.repo}/pulls?state=open&head=${encodeURIComponent(`${options.owner}:${options.branch}`)}`;
  const existingRes = await fetchImpl(existingUrl, { method: "GET", headers });
  if (existingRes.ok) {
    const existing = (await existingRes.json()) as Array<{ number: number; html_url: string; title: string }>;
    if (existing.length > 0 && existing[0]) {
      return {
        created: false,
        skipped: true,
        reason: "Duplicate PR prevented: an open pull request already exists for this branch.",
        number: existing[0].number,
        url: existing[0].html_url,
        branch: options.branch,
        baseBranch: options.baseBranch,
        title: existing[0].title,
        autoMerge: false,
      };
    }
  }

  const title = `fix(techdebt): resolve ${options.chain.issue.rule ?? options.chain.issue.id} (${options.chain.issue.id})`;
  const createRes = await fetchImpl(`${apiUrl}/repos/${options.owner}/${options.repo}/pulls`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title,
      head: options.branch,
      base: options.baseBranch,
      body: buildPullRequestBody(options.chain),
      draft: options.chain.status !== "VERIFIED_FIXED",
    }),
  });

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => "");
    throw new Error(`GitHub PR creation failed (${createRes.status}): ${text.slice(0, 300)}`);
  }

  const created = (await createRes.json()) as { number: number; html_url: string; title: string };
  return {
    created: true,
    number: created.number,
    url: created.html_url,
    branch: options.branch,
    baseBranch: options.baseBranch,
    title: created.title,
    autoMerge: false,
  };
}
