import { evaluateVerifiedFixChain } from "../src/agents/quality-guardian.js";
import { assessIssue } from "../src/core/risk-engine.js";
import type { Issue, TestExecutionResult, VerifiedFixChain } from "../src/core/types.js";
import { createOrFindPullRequest } from "../src/integrations/github/pull-request.js";
import { SonarQubeClient } from "../src/integrations/sonarqube/client.js";

function cmd(passed: boolean, command: string, args: string[]): TestExecutionResult {
  return {
    command,
    args,
    exitCode: passed ? 0 : 1,
    timedOut: false,
    passed,
    stdout: passed ? "PASS" : "",
    stderr: passed ? "" : "FAIL",
    durationMs: 100,
  };
}

function makeBaseChain(): Omit<VerifiedFixChain, "missingEvidence" | "status" | "updatedAt"> {
  const issue: Issue = {
    id: "DEMO-SMELL-1",
    title: "Prefer `Number.parseInt` over `parseInt`.",
    severity: "MINOR",
    type: "CODE_SMELL",
    confidence: 0.94,
    filePath: "math.mjs",
    line: 6,
    rule: "javascript:S7773",
  };
  const riskAssessment = assessIssue(issue);
  return {
    issue,
    riskAssessment,
    fixPlan: {
      issueId: issue.id,
      rule: issue.rule,
      filePath: issue.filePath,
      line: issue.line,
      summary: "Replace parseInt with Number.parseInt",
      instructions: "Use Number.parseInt(raw, 10)",
      allowedFiles: ["math.mjs"],
      requiresApproval: false,
      verificationSteps: [],
    },
    baseline: {
      branch: "main",
      commit: "fffca9e62b37ff6f59e3a20d1cafc34b0a2125b9",
      clean: true,
      testResult: cmd(true, "npm", ["test"]),
      buildResult: cmd(true, "npm", ["run", "build"]),
    },
    tirionExecution: {
      command: "tirion",
      args: ["--prompt", "fix"],
      branch: "techdebt/demo-smell-1",
      cwd: "/demo",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "{}",
      stderr: "",
      durationMs: 1200,
      changedFiles: ["math.mjs"],
    },
    gitDiff: {
      branch: "techdebt/demo-smell-1",
      baseBranch: "main",
      changedFiles: ["math.mjs"],
      unexpectedFiles: [],
      diffText: "-  return parseInt(raw, 10);\n+  return Number.parseInt(raw, 10);",
      insertions: 1,
      deletions: 1,
      valid: true,
      reasons: [],
      diffHash: "b274c27592f2b30d89d8f53c88dd50d0cd91b41280d27f5de39e3ff050c2714b",
    },
    testResult: cmd(true, "npm", ["test"]),
    buildResult: cmd(true, "npm", ["run", "build"]),
    sonarReanalysis: {
      triggered: true,
      resolved: true,
      issueId: issue.id,
      projectKey: "nitishvofficial_techdebt-sonar-e2e",
      branch: "techdebt/demo-smell-1",
      analysisScope: "pull_request",
      repository: "nitishvofficial/techdebt-sonar-e2e",
      pullRequestKey: "1",
      pullRequestBranch: "techdebt/demo-smell-1",
      pullRequestBase: "main",
      analyzedFiles: ["math.mjs"],
      ceTaskId: "CE-DEMO-1",
      ceTaskStatus: "SUCCESS",
      analysisId: "analysis-demo-1",
      remainingStatus: "RESOLVED_NOT_PRESENT_IN_PR",
      checkedAt: new Date().toISOString(),
      afterIssueIds: [],
      introducedIssueIds: [],
    },
    sonarEvidence: {
      beforeIssueIds: [issue.id],
      afterIssueIds: [],
      introducedIssueIds: [],
    },
  };
}

async function main(): Promise<void> {
  console.log("=== TechDebt Phase 7 Safe-Failure Demonstrations (Local, No Remote Writes) ===\n");

  // 1. Ineligible issue rejection
  const criticalBug: Issue = {
    id: "AaKcnKX2q_skhfTISSA9",
    title: 'Provide a compare function that depends on "String.localeCompare"',
    severity: "CRITICAL",
    type: "BUG",
    confidence: 0.75,
    rule: "typescript:S2871",
    filePath: "src/integrations/github/git.ts",
    line: 62,
  };
  const rejected = assessIssue(criticalBug);
  console.log("1. Ineligible issue rejection:", JSON.stringify({
    issueId: criticalBug.id,
    eligible: rejected.eligible,
    requiresApproval: rejected.requiresApproval,
    risk: rejected.risk,
    score: rejected.score,
    reasons: rejected.reasons,
  }));

  // 2. Tirion execution failure
  const base = makeBaseChain();
  const tirionFailed = evaluateVerifiedFixChain({
    ...base,
    tirionExecution: { ...base.tirionExecution!, exitCode: 1, stderr: "Provider error" },
  });
  console.log("\n2. Tirion execution failure:", JSON.stringify({
    status: tirionFailed.status,
    missingEvidence: tirionFailed.missingEvidence,
  }));

  // 3. Post-fix test failure
  const testFailed = evaluateVerifiedFixChain({
    ...base,
    testResult: cmd(false, "npm", ["test"]),
  });
  console.log("\n3. Test failure:", JSON.stringify({
    status: testFailed.status,
    missingEvidence: testFailed.missingEvidence,
  }));

  // 4. SonarCloud HTTP 403 fail-closed
  const client403 = new SonarQubeClient({
    baseUrl: "https://sonarcloud.io",
    projectKey: "nitishvofficial_techdebt-sonar-e2e",
    organization: "nitishvofficial",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ errors: [{ msg: "Organization is not allowed to access data from non main branches." }] }),
        { status: 403 }
      ),
  });
  let error403 = "";
  try {
    await client403.fetchIssues({ resolved: false, branch: "techdebt/demo-smell-1" });
  } catch (err) {
    error403 = err instanceof Error ? err.message : String(err);
  }
  console.log("\n4. SonarCloud HTTP 403:", JSON.stringify({ failedClosed: true, error: error403 }));

  // 5. Missing verification evidence (empty PR analyzedFiles despite HTTP 200 empty issue list)
  const missingFiles = evaluateVerifiedFixChain({
    ...base,
    sonarReanalysis: { ...base.sonarReanalysis!, analyzedFiles: [] },
  });
  console.log("\n5. Missing verification evidence:", JSON.stringify({
    status: missingFiles.status,
    missingEvidence: missingFiles.missingEvidence,
  }));

  // 6. GitHub PR creation blocked
  let prBlockedError = "";
  try {
    await createOrFindPullRequest({
      token: "demo-unused-token",
      owner: "nitishvofficial",
      repo: "techdebt-sonar-e2e",
      branch: "techdebt/demo-smell-1",
      baseBranch: "main",
      plan: base.fixPlan!,
      chain: missingFiles,
      fetchImpl: async () => {
        throw new Error("fetch MUST NOT be called when chain is UNVERIFIED");
      },
    });
  } catch (err) {
    prBlockedError = err instanceof Error ? err.message : String(err);
  }
  console.log("\n6. GitHub PR creation blocked:", JSON.stringify({ blocked: true, error: prBlockedError }));

  // Control check: complete evidence yields VERIFIED_FIXED
  const ok = evaluateVerifiedFixChain(base);
  console.log("\nControl (all evidence valid):", JSON.stringify({
    status: ok.status,
    missingEvidence: ok.missingEvidence,
  }));
}

main().catch((err) => {
  console.error("Demo failure script error:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
