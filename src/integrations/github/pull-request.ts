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
  evidenceRef?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function sanitizeErrorMessage(message: string, token?: string): string {
  if (!token) return message;
  return message.split(token).join("[REDACTED]");
}

function parseWorkerSummary(stdout?: string): { rootCause?: string; proposedFix?: string } {
  if (!stdout) return {};
  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    return {
      rootCause: typeof parsed.rootCause === "string" && parsed.rootCause.trim() ? parsed.rootCause.trim() : undefined,
      proposedFix:
        typeof parsed.proposedFix === "string" && parsed.proposedFix.trim()
          ? parsed.proposedFix.trim()
          : undefined,
    };
  } catch {
    return {};
  }
}

export function defaultEvidenceRef(issueId: string): string {
  const safeId = issueId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "issue";
  return `${safeId}-verified-fix-chain.json`;
}

export function validateChainForPullRequest(
  chain: VerifiedFixChain,
  expected?: { repository?: string; branch?: string; baseBranch?: string }
): void {
  if (chain.status !== "VERIFIED_FIXED") {
    throw new Error(
      `Refusing to create PR for chain status "${chain.status}". Only VERIFIED_FIXED chains may open pull requests.`
    );
  }
  if (!chain.riskAssessment.eligible || chain.riskAssessment.requiresApproval || chain.fixPlan?.requiresApproval) {
    throw new Error("Refusing to create PR: issue is ineligible or requires human approval.");
  }
  if (chain.missingEvidence.length > 0) {
    throw new Error(
      `Refusing to create PR: missing required evidence (${chain.missingEvidence.join(", ")}).`
    );
  }
  if (!chain.baseline?.branch || !chain.baseline.commit || !chain.baseline.clean || !chain.baseline.testResult?.passed) {
    throw new Error("Refusing to create PR: passing pre-fix baseline evidence is required.");
  }
  if (chain.baseline.buildResult && !chain.baseline.buildResult.passed) {
    throw new Error("Refusing to create PR: pre-fix baseline build failed.");
  }
  if (!chain.tirionExecution || chain.tirionExecution.exitCode !== 0 || chain.tirionExecution.timedOut) {
    throw new Error("Refusing to create PR: successful Tirion execution evidence is required.");
  }
  if (!chain.gitDiff?.valid) {
    throw new Error("Refusing to create PR: valid Git diff evidence is required.");
  }
  if (!chain.testResult?.passed) {
    throw new Error("Refusing to create PR: passing post-fix test evidence is required.");
  }
  if (!chain.buildResult?.passed) {
    throw new Error("Refusing to create PR: passing TypeScript build evidence is required.");
  }
  if (!chain.sonarReanalysis?.triggered || !chain.sonarReanalysis.resolved) {
    throw new Error("Refusing to create PR: SonarQube reanalysis evidence confirming resolution is required.");
  }
  if (chain.sonarReanalysis.ceTaskStatus !== "SUCCESS" || !chain.sonarReanalysis.analysisId) {
    throw new Error("Refusing to create PR: successful SonarCloud Compute Engine task with analysisId is required.");
  }
  if (
    !chain.sonarReanalysis.projectKey ||
    !chain.sonarReanalysis.branch ||
    chain.sonarReanalysis.branch !== chain.tirionExecution.branch
  ) {
    throw new Error("Refusing to create PR: branch-scoped SonarCloud verification must match the repair branch.");
  }
  if (chain.failureReason && chain.failureReason.trim().length > 0) {
    throw new Error(`Refusing to create PR: unresolved failure reason (${chain.failureReason.trim()}).`);
  }
  if (!Array.isArray(chain.sonarReanalysis.afterIssueIds)) {
    throw new Error("Refusing to create PR: post-fix SonarCloud branch issue snapshot is required.");
  }
  if (!Array.isArray(chain.sonarEvidence?.beforeIssueIds)) {
    throw new Error("Refusing to create PR: baseline SonarCloud issue snapshot is required.");
  }
  {
    const beforeSet = new Set(chain.sonarEvidence.beforeIssueIds);
    const recomputed = chain.sonarReanalysis.afterIssueIds.filter((id) => !beforeSet.has(id));
    const reported = [
      ...(chain.sonarReanalysis.introducedIssueIds ?? []),
      ...(chain.sonarEvidence.introducedIssueIds ?? []),
    ];
    const allIntroduced = [...new Set([...recomputed, ...reported])];
    if (allIntroduced.length > 0) {
      throw new Error(
        `Refusing to create PR: newly introduced SonarQube issues detected (${allIntroduced.join(", ")}).`
      );
    }
  }
  if (chain.sonarReanalysis.analysisScope === "pull_request") {
    if (!chain.sonarReanalysis.repository || !chain.sonarReanalysis.pullRequestKey) {
      throw new Error("Refusing to create PR: SonarCloud PR repository and key are required.");
    }
    if (expected?.repository && chain.sonarReanalysis.repository !== expected.repository) {
      throw new Error(
        `Refusing to create PR: SonarCloud repository mismatch (expected "${expected.repository}", got "${chain.sonarReanalysis.repository}").`
      );
    }
    if (
      !chain.sonarReanalysis.pullRequestBranch ||
      chain.sonarReanalysis.pullRequestBranch !== chain.tirionExecution.branch ||
      (expected?.branch && chain.sonarReanalysis.pullRequestBranch !== expected.branch)
    ) {
      throw new Error("Refusing to create PR: SonarCloud PR source branch does not match repair branch.");
    }
    if (
      !chain.sonarReanalysis.pullRequestBase ||
      chain.sonarReanalysis.pullRequestBase !== chain.gitDiff.baseBranch ||
      (expected?.baseBranch && chain.sonarReanalysis.pullRequestBase !== expected.baseBranch)
    ) {
      throw new Error("Refusing to create PR: SonarCloud PR target branch does not match base branch.");
    }
    if (!Array.isArray(chain.sonarReanalysis.analyzedFiles) || chain.sonarReanalysis.analyzedFiles.length === 0) {
      throw new Error("Refusing to create PR: SonarCloud PR analyzed file proof is required.");
    }
    const analyzedSet = new Set(chain.sonarReanalysis.analyzedFiles.map((f) => f.replace(/\\/g, "/")));
    const missing = chain.gitDiff.changedFiles
      .map((f) => f.replace(/\\/g, "/"))
      .filter((f) => !analyzedSet.has(f));
    if (missing.length > 0) {
      throw new Error(
        `Refusing to create PR: SonarCloud PR analysis did not cover changed file(s): ${missing.join(", ")}.`
      );
    }
  }
  if (chain.sonarEvidence?.introducedIssueIds && chain.sonarEvidence.introducedIssueIds.length > 0) {
    throw new Error(
      `Refusing to create PR: newly introduced SonarQube issues detected (${chain.sonarEvidence.introducedIssueIds.join(", ")}).`
    );
  }
}

export function buildPullRequestBody(chain: VerifiedFixChain, evidenceRef?: string): string {
  const { issue, riskAssessment, fixPlan, baseline, tirionExecution, gitDiff, testResult, buildResult, sonarReanalysis, sonarEvidence } = chain;
  const workerSummary = parseWorkerSummary(tirionExecution?.stdout);
  const reportRef = evidenceRef ?? defaultEvidenceRef(issue.id);

  const lines: string[] = [
    "## TechDebt Autonomous Maintenance Fix",
    "",
    "> **Safety Note:** This PR was generated autonomously and is **never auto-merged**. Human review is required.",
    "",
    "### Original SonarCloud Issue",
    `- **Issue ID:** \`${issue.id}\``,
    `- **Type:** ${issue.type}`,
    `- **Severity:** ${issue.severity}`,
    `- **Rule:** \`${issue.rule ?? "unknown"}\``,
    `- **Location:** \`${issue.filePath ?? "unknown"}${issue.line ? `:${issue.line}` : ""}\``,
    `- **Message:** ${issue.message ?? issue.title}`,
    "",
    "### Root Cause",
    workerSummary.rootCause ?? "Not provided by worker.",
    "",
    "### Fix Summary",
    workerSummary.proposedFix ?? fixPlan?.summary ?? "N/A",
    "",
    "### Changed Files",
    ...(gitDiff && gitDiff.changedFiles.length > 0
      ? gitDiff.changedFiles.map((file) => `- \`${file}\``)
      : ["- None"]),
    `- **Diff Stats:** +${gitDiff?.insertions ?? 0}/-${gitDiff?.deletions ?? 0}`,
    `- **Diff Hash (SHA-256):** \`${gitDiff?.diffHash ?? "unavailable"}\``,
    "",
    "### Risk Assessment",
    `- **Risk Level:** ${riskAssessment.risk} (score: ${riskAssessment.score})`,
    ...riskAssessment.reasons.map((r) => `- ${r}`),
    "",
    "### Verification Evidence",
    `- **Pre-Fix Baseline:** ${baseline ? `${baseline.clean && baseline.testResult?.passed ? "PASS" : "FAIL"} (branch: \`${baseline.branch}\`, commit: \`${baseline.commit.slice(0, 12)}\`, clean: ${baseline.clean}, tests: ${baseline.testResult ? (baseline.testResult.passed ? "PASS" : "FAIL") : "MISSING"}${baseline.buildResult ? `, build: ${baseline.buildResult.passed ? "PASS" : "FAIL"}` : ""})` : "MISSING"}`,
    `- **Post-Fix Tests:** ${testResult ? `${testResult.passed ? "PASS" : "FAIL"} (\`${testResult.command} ${testResult.args.join(" ")}\`, exit: ${testResult.exitCode}, ${testResult.durationMs}ms)` : "MISSING"}`,
    `- **TypeScript Build:** ${buildResult ? `${buildResult.passed ? "PASS" : "FAIL"} (\`${buildResult.command} ${buildResult.args.join(" ")}\`, exit: ${buildResult.exitCode}, ${buildResult.durationMs}ms)` : "MISSING"}`,
    `- **Sonar Before/After:** ${sonarReanalysis ? `${sonarReanalysis.resolved ? "RESOLVED" : `NOT RESOLVED (${sonarReanalysis.error ?? sonarReanalysis.remainingStatus ?? "open"})`}${sonarReanalysis.ceTaskStatus ? ` [CE: ${sonarReanalysis.ceTaskStatus}, analysis: \`${sonarReanalysis.analysisId ?? "missing"}\`, ${sonarReanalysis.analysisScope === "pull_request" ? `PR #${sonarReanalysis.pullRequestKey ?? "?"} (${sonarReanalysis.pullRequestBranch ?? "?"} → ${sonarReanalysis.pullRequestBase ?? "?"}), files: ${sonarReanalysis.analyzedFiles?.length ?? 0}` : `branch: \`${sonarReanalysis.branch ?? "unknown"}\``}]` : ""}${sonarEvidence ? ` (before: ${sonarEvidence.beforeIssueIds.length}, after: ${sonarEvidence.afterIssueIds?.length ?? "n/a"}, introduced: ${sonarEvidence.introducedIssueIds?.length ?? "n/a"})` : ""}` : "MISSING"}`,
    `- **Git Diff Valid:** ${gitDiff ? (gitDiff.valid ? "PASS" : "FAIL") : "MISSING"}`,
    `- **Verified Fix Chain Status:** \`${chain.status}\``,
    `- **Verified Fix Chain Report:** \`${reportRef}\``,
  ];

  if (chain.missingEvidence.length > 0) {
    lines.push("", "### Missing Evidence", ...chain.missingEvidence.map((item) => `- ${item}`));
  }

  return lines.join("\n");
}

function classifyGitHubError(action: string, response: Response, bodyText: string, token?: string): Error {
  const safeBody = sanitizeErrorMessage(bodyText, token).slice(0, 300);
  if (response.status === 401) {
    return new Error(`GitHub authentication failed during ${action} (401). Check GITHUB_TOKEN.`);
  }
  const remaining = response.headers.get("x-ratelimit-remaining");
  if (response.status === 429 || (response.status === 403 && remaining === "0")) {
    const retryAfter = response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset");
    const suffix = retryAfter ? ` Retry hint: ${retryAfter}.` : "";
    return new Error(`GitHub API rate limit exceeded during ${action} (${response.status}).${suffix}`);
  }
  if (response.status === 403) {
    return new Error(`GitHub permission denied during ${action} (403): ${safeBody}`);
  }
  return new Error(`GitHub ${action} failed (${response.status}): ${safeBody}`);
}

export async function createOrFindPullRequest(options: GitHubPrOptions): Promise<PullRequestResult> {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  if (!options.owner.trim() || !options.repo.trim()) {
    throw new Error("GitHub owner and repo are required.");
  }
  if (isProtectedBranch(options.branch, options.baseBranch)) {
    throw new Error(`Refusing to open PR from protected branch "${options.branch}".`);
  }

  // Strictly refuse PR creation unless the chain is VERIFIED_FIXED with complete evidence.
  validateChainForPullRequest(options.chain, {
    repository: `${options.owner}/${options.repo}`,
    branch: options.branch,
    baseBranch: options.baseBranch,
  });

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

  // Idempotency check: prevent duplicate PRs for the same head branch (fail closed on API errors).
  const existingUrl = `${apiUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls?state=open&head=${encodeURIComponent(`${options.owner}:${options.branch}`)}`;
  let existingRes: Response;
  try {
    existingRes = await fetchImpl(existingUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitHub network error during duplicate PR check: ${sanitizeErrorMessage(msg, options.token)}`);
  }

  if (!existingRes.ok) {
    const text = await existingRes.text().catch(() => "");
    throw classifyGitHubError("duplicate PR check", existingRes, text, options.token);
  }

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

  const title = `fix(sonar): resolve ${options.chain.issue.id}`;
  let createRes: Response;
  try {
    createRes = await fetchImpl(
      `${apiUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`,
      {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          title,
          head: options.branch,
          base: options.baseBranch,
          body: buildPullRequestBody(options.chain, options.evidenceRef),
          draft: false,
        }),
      }
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitHub network error during PR creation: ${sanitizeErrorMessage(msg, options.token)}`);
  }

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => "");
    throw classifyGitHubError("PR creation", createRes, text, options.token);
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
    provisional: false,
    draft: false,
    verificationState: "VERIFIED_FIXED",
  };
}

export interface ProvisionalPrOptions {
  apiUrl?: string;
  token?: string;
  owner: string;
  repo: string;
  branch: string;
  baseBranch: string;
  issueId: string;
  plan: FixPlan;
  gitDiffValid: boolean;
  testsPassed: boolean;
  buildPassed: boolean;
  tirionSucceeded: boolean;
  requiresApproval: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Opens or reuses an explicit PROVISIONAL DRAFT PR so SonarCloud PR-scoped analysis
 * can run before final Verified Fix Chain evaluation.
 * Never claims the fix is verified and never creates a non-draft PR.
 */
export async function createOrFindProvisionalPullRequest(
  options: ProvisionalPrOptions
): Promise<PullRequestResult> {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  if (!options.owner.trim() || !options.repo.trim()) {
    throw new Error("GitHub owner and repo are required for provisional PR creation.");
  }
  if (isProtectedBranch(options.branch, options.baseBranch)) {
    throw new Error(`Refusing to open provisional PR from protected branch "${options.branch}".`);
  }
  if (options.requiresApproval || options.plan.requiresApproval) {
    throw new Error("Refusing to open provisional PR: human approval is required.");
  }
  if (!options.tirionSucceeded || !options.gitDiffValid || !options.testsPassed || !options.buildPassed) {
    throw new Error(
      "Refusing to open provisional PR: Tirion execution, valid Git diff, independent tests, and build must all pass first."
    );
  }
  if (!options.token) {
    return {
      created: false,
      skipped: true,
      reason: "GITHUB_TOKEN is not configured; provisional PR skipped.",
      branch: options.branch,
      baseBranch: options.baseBranch,
      autoMerge: false,
      provisional: true,
      draft: true,
      verificationState: "PROVISIONAL",
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const existingUrl = `${apiUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls?state=open&head=${encodeURIComponent(`${options.owner}:${options.branch}`)}`;
  let existingRes: Response;
  try {
    existingRes = await fetchImpl(existingUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitHub network error during provisional PR lookup: ${sanitizeErrorMessage(msg, options.token)}`);
  }
  if (!existingRes.ok) {
    const text = await existingRes.text().catch(() => "");
    throw classifyGitHubError("provisional PR lookup", existingRes, text, options.token);
  }

  const existing = (await existingRes.json()) as Array<{
    number: number;
    html_url: string;
    title: string;
    draft?: boolean;
  }>;
  if (existing.length > 0 && existing[0]) {
    return {
      created: false,
      skipped: true,
      reason: "Reusing existing open pull request for provisional SonarCloud PR verification.",
      number: existing[0].number,
      url: existing[0].html_url,
      branch: options.branch,
      baseBranch: options.baseBranch,
      title: existing[0].title,
      autoMerge: false,
      provisional: Boolean(existing[0].draft),
      draft: Boolean(existing[0].draft),
      verificationState: existing[0].draft ? "PROVISIONAL" : "UNVERIFIED",
    };
  }

  const title = `[PROVISIONAL - UNVERIFIED] fix(sonar): resolve ${options.issueId}`;
  const body = [
    "> **PROVISIONAL VERIFICATION DRAFT — DO NOT MERGE.**",
    "> This draft PR exists solely to run PR-scoped SonarCloud verification before final Verified Fix Chain evaluation.",
    "> It is **not** a verified fix and will **never** be auto-merged.",
    "",
    `- **Issue ID:** \`${options.issueId}\``,
    `- **Verification State:** \`PROVISIONAL\``,
    `- **Pre-checks Passed:** Tirion=PASS, Diff=VALID, Tests=PASS, Build=PASS`,
    `- **SonarCloud PR Analysis:** PENDING`,
  ].join("\n");

  let createRes: Response;
  try {
    createRes = await fetchImpl(
      `${apiUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`,
      {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          title,
          head: options.branch,
          base: options.baseBranch,
          body,
          draft: true,
        }),
      }
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitHub network error during provisional PR creation: ${sanitizeErrorMessage(msg, options.token)}`);
  }
  if (!createRes.ok) {
    const text = await createRes.text().catch(() => "");
    throw classifyGitHubError("provisional PR creation", createRes, text, options.token);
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
    provisional: true,
    draft: true,
    verificationState: "PROVISIONAL",
  };
}

export interface FinalizePrOptions {
  apiUrl?: string;
  token: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  baseBranch: string;
  chain: VerifiedFixChain;
  evidenceRef?: string;
  timeoutMs?: number;
  maxPromotionRetries?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Updates a provisional draft PR after Verified Fix Chain evaluation completes.
 * - If chain is VERIFIED_FIXED (and passes validateChainForPullRequest): updates title/body with full evidence
 *   and promotes via GitHub GraphQL markPullRequestReadyForReview (never auto-merged).
 * - Fails closed if node_id is missing/invalid, PR is closed/merged, GraphQL errors, or PR remains draft.
 * - Otherwise: keeps the PR as DRAFT with explicit UNVERIFIED / DO NOT MERGE status and missing evidence.
 */
export async function finalizeProvisionalPullRequest(
  options: FinalizePrOptions
): Promise<PullRequestResult> {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxPromotionRetries = Math.max(options.maxPromotionRetries ?? 1, 0);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  let isVerified = false;
  if (options.chain.status === "VERIFIED_FIXED" && !options.chain.failureReason?.trim()) {
    validateChainForPullRequest(options.chain, {
      repository: `${options.owner}/${options.repo}`,
      branch: options.branch,
      baseBranch: options.baseBranch,
    });
    isVerified = true;
  }

  const title = isVerified
    ? `fix(sonar): resolve ${options.chain.issue.id}`
    : `[UNVERIFIED - DO NOT MERGE] fix(sonar): resolve ${options.chain.issue.id}`;
  const body = isVerified
    ? buildPullRequestBody(options.chain, options.evidenceRef)
    : [
        "> **UNVERIFIED — DO NOT MERGE.**",
        "> PR-scoped verification did not reach `VERIFIED_FIXED`. This PR remains a **draft**.",
        "",
        buildPullRequestBody(options.chain, options.evidenceRef),
      ].join("\n");

  let patchRes: Response;
  try {
    patchRes = await fetchImpl(
      `${apiUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls/${options.prNumber}`,
      {
        method: "PATCH",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({ title, body }),
      }
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`GitHub network error during PR finalization: ${sanitizeErrorMessage(msg, options.token)}`);
  }
  if (!patchRes.ok) {
    const text = await patchRes.text().catch(() => "");
    throw classifyGitHubError("PR finalization update", patchRes, text, options.token);
  }
  const updated = (await patchRes.json()) as {
    number: number;
    html_url: string;
    title: string;
    state?: string;
    merged?: boolean;
    draft?: boolean;
    node_id?: string;
    auto_merge?: unknown;
  };

  if (updated.state && updated.state.toLowerCase() !== "open") {
    throw new Error(`PR #${options.prNumber} is no longer open (state: "${updated.state}").`);
  }
  if (updated.merged === true) {
    throw new Error(`PR #${options.prNumber} is unexpectedly already merged.`);
  }
  if (updated.auto_merge) {
    throw new Error(`PR #${options.prNumber} unexpectedly has auto-merge enabled.`);
  }

  let finalDraft = Boolean(updated.draft);
  if (isVerified && updated.draft) {
    if (!updated.node_id || !/^[A-Za-z0-9_=-]{4,}$/.test(updated.node_id)) {
      throw new Error(
        `Cannot promote provisional PR #${options.prNumber}: valid GitHub GraphQL node_id is missing.`
      );
    }

    const graphqlUrl = apiUrl.endsWith("/api/v3")
      ? apiUrl.replace(/\/api\/v3$/, "/api/graphql")
      : `${apiUrl}/graphql`;

    let lastError: Error | undefined;
    let promoted = false;
    for (let attempt = 0; attempt <= maxPromotionRetries; attempt++) {
      try {
        const gqlRes = await fetchImpl(graphqlUrl, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({
            query:
              "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft state merged } } }",
            variables: { id: updated.node_id },
          }),
        });
        if (!gqlRes.ok) {
          const text = await gqlRes.text().catch(() => "");
          const err = classifyGitHubError("PR mark-ready mutation", gqlRes, text, options.token);
          if ((gqlRes.status === 502 || gqlRes.status === 503 || gqlRes.status === 504) && attempt < maxPromotionRetries) {
            lastError = err;
            continue;
          }
          throw err;
        }
        const gqlData = (await gqlRes.json()) as {
          data?: {
            markPullRequestReadyForReview?: {
              pullRequest?: { isDraft?: boolean; state?: string; merged?: boolean };
            };
          };
          errors?: Array<{ message?: string }>;
        };
        if (gqlData.errors && gqlData.errors.length > 0) {
          throw new Error(
            `GitHub markPullRequestReadyForReview failed: ${sanitizeErrorMessage(gqlData.errors[0]?.message ?? "unknown", options.token)}`
          );
        }
        const prState = gqlData.data?.markPullRequestReadyForReview?.pullRequest;
        if (!prState) {
          throw new Error("GitHub markPullRequestReadyForReview returned no pullRequest payload.");
        }
        if (prState.merged === true) {
          throw new Error(`PR #${options.prNumber} was unexpectedly merged during promotion.`);
        }
        if (prState.state && prState.state.toUpperCase() !== "OPEN") {
          throw new Error(`PR #${options.prNumber} is not open after promotion (state: "${prState.state}").`);
        }
        if (prState.isDraft !== false) {
          throw new Error(`PR #${options.prNumber} remained a draft after markPullRequestReadyForReview.`);
        }
        finalDraft = false;
        promoted = true;
        break;
      } catch (error) {
        const rawErr = error instanceof Error ? error : new Error(String(error));
        const safeMsg = sanitizeErrorMessage(rawErr.message, options.token);
        lastError = safeMsg === rawErr.message ? rawErr : new Error(safeMsg);
        const msg = lastError.message.toLowerCase();
        const transient =
          rawErr.name === "TimeoutError" ||
          rawErr.name === "AbortError" ||
          msg.includes("timeout") ||
          msg.includes("network") ||
          msg.includes("econnreset") ||
          msg.includes("fetch failed");
        if (!transient || attempt >= maxPromotionRetries) {
          throw lastError;
        }
      }
    }
    if (!promoted) {
      throw lastError ?? new Error(`PR #${options.prNumber} promotion did not succeed.`);
    }
  }

  return {
    created: false,
    number: updated.number,
    url: updated.html_url,
    branch: options.branch,
    baseBranch: options.baseBranch,
    title: updated.title,
    autoMerge: false,
    provisional: !isVerified,
    draft: finalDraft,
    verificationState: isVerified ? "VERIFIED_FIXED" : "UNVERIFIED",
  };
}
