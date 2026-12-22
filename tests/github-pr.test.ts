import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/core/process.js";
import type { FixPlan, TestExecutionResult, VerifiedFixChain, VerifiedFixStatus } from "../src/core/types.js";
import {
  commitBranchChanges,
  ensureIsolatedBranch,
  pushIsolatedBranch,
} from "../src/integrations/github/git.js";
import {
  createOrFindProvisionalPullRequest,
  createOrFindPullRequest,
  finalizeProvisionalPullRequest,
} from "../src/integrations/github/pull-request.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const plan: FixPlan = {
  issueId: "SMELL-1",
  rule: "typescript:S1481",
  filePath: "src/a.ts",
  line: 3,
  summary: "Remove unused variable.",
  instructions: "Remove unused variable.",
  allowedFiles: ["src/a.ts"],
  requiresApproval: false,
  verificationSteps: [],
};

function passingCmd(command = "npm", args = ["test"]): TestExecutionResult {
  return {
    command,
    args,
    exitCode: 0,
    timedOut: false,
    passed: true,
    stdout: "PASS",
    stderr: "",
    durationMs: 120,
  };
}

function makeVerifiedChain(overrides: Partial<VerifiedFixChain> = {}): VerifiedFixChain {
  return {
    issue: {
      id: "SMELL-1",
      title: "Remove unused variable",
      message: "Remove the unused local variable 'x'.",
      severity: "MINOR",
      type: "CODE_SMELL",
      confidence: 0.97,
      filePath: "src/a.ts",
      line: 3,
      rule: "typescript:S1481",
    },
    riskAssessment: {
      issue: {
        id: "SMELL-1",
        title: "Remove unused variable",
        severity: "MINOR",
        type: "CODE_SMELL",
        confidence: 0.97,
      },
      risk: "LOW",
      score: 20,
      eligible: true,
      requiresApproval: false,
      reasons: ["Selected: low-risk CODE_SMELL."],
    },
    fixPlan: plan,
    baseline: {
      branch: "main",
      commit: "1111222233334444555566667777888899990000",
      clean: true,
      testResult: passingCmd("npm", ["test"]),
      buildResult: passingCmd("npm", ["run", "build"]),
    },
    workerIdentity: {
      command: "tirion",
      model: "gpt-4-1",
    },
    tirionExecution: {
      command: "tirion",
      args: ["--prompt", "fix SMELL-1"],
      branch: "techdebt/smell-1",
      cwd: "/repo",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        rootCause: "Variable 'x' was declared but never read.",
        filesChanged: ["src/a.ts"],
        proposedFix: "Deleted the unused declaration of 'x'.",
        tests: ["tests/a.test.ts"],
        testResults: "PASSED",
        remainingRisks: "None",
      }),
      stderr: "",
      durationMs: 420,
      changedFiles: ["src/a.ts"],
    },
    gitDiff: {
      branch: "techdebt/smell-1",
      baseBranch: "main",
      changedFiles: ["src/a.ts"],
      unexpectedFiles: [],
      diffText: "-const x = 1;",
      insertions: 0,
      deletions: 1,
      valid: true,
      reasons: [],
      diffHash: "d".repeat(64),
    },
    testResult: passingCmd("npm", ["test"]),
    buildResult: passingCmd("npm", ["run", "build"]),
    sonarReanalysis: {
      triggered: true,
      resolved: true,
      issueId: "SMELL-1",
      projectKey: "org_repo",
      branch: "techdebt/smell-1",
      ceTaskId: "CE-TASK-1",
      ceTaskStatus: "SUCCESS",
      analysisId: "analysis-123",
      remainingStatus: "RESOLVED",
      checkedAt: new Date().toISOString(),
      afterIssueIds: ["OTHER-2"],
    },
    sonarEvidence: {
      beforeIssueIds: ["SMELL-1", "OTHER-2"],
      afterIssueIds: ["OTHER-2"],
      introducedIssueIds: [],
    },
    status: "VERIFIED_FIXED",
    missingEvidence: [],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("GitHub pull request integration", () => {
  it("skips PR creation cleanly when GITHUB_TOKEN is missing", async () => {
    const res = await createOrFindPullRequest({
      owner: "org",
      repo: "repo",
      branch: "techdebt/smell-1",
      baseBranch: "main",
      plan,
      chain: makeVerifiedChain(),
    });
    expect(res.created).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.autoMerge).toBe(false);
  });

  it("prevents duplicate open pull requests for the same branch", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ number: 7, html_url: "https://github.com/org/repo/pull/7", title: "Existing PR" }]),
        { status: 200 }
      )
    );

    const res = await createOrFindPullRequest({
      token: "ghp_test",
      owner: "org",
      repo: "repo",
      branch: "techdebt/smell-1",
      baseBranch: "main",
      plan,
      chain: makeVerifiedChain(),
      fetchImpl: fetchMock,
    });

    expect(res.created).toBe(false);
    expect(res.number).toBe(7);
    expect(res.reason).toContain("Duplicate PR prevented");
    expect(res.autoMerge).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates a non-auto-merging PR with full evidence body and fix(sonar) title", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            number: 12,
            html_url: "https://github.com/org/repo/pull/12",
            title: "fix(sonar): resolve SMELL-1",
          }),
          { status: 201 }
        )
      );

    const res = await createOrFindPullRequest({
      token: "ghp_test",
      owner: "org",
      repo: "repo",
      branch: "techdebt/smell-1",
      baseBranch: "main",
      plan,
      chain: makeVerifiedChain(),
      evidenceRef: "SMELL-1-verified-fix-chain.json",
      fetchImpl: fetchMock,
    });

    expect(res.created).toBe(true);
    expect(res.number).toBe(12);
    expect(res.autoMerge).toBe(false);

    const payload = JSON.parse((fetchMock.mock.calls[1]?.[1]?.body as string) ?? "{}");
    expect(payload.title).toBe("fix(sonar): resolve SMELL-1");
    expect(payload.draft).toBe(false);
    expect(payload.body).toContain("SMELL-1");
    expect(payload.body).toContain("never auto-merged");
    expect(payload.body).toContain("Variable 'x' was declared but never read.");
    expect(payload.body).toContain("Deleted the unused declaration of 'x'.");
    expect(payload.body).toContain("`src/a.ts`");
    expect(payload.body).toContain("111122223333");
    expect(payload.body).toContain("Post-Fix Tests:** PASS");
    expect(payload.body).toContain("TypeScript Build:** PASS");
    expect(payload.body).toContain(
      "Sonar Before/After:** RESOLVED [CE: SUCCESS, analysis: `analysis-123`, branch: `techdebt/smell-1`] (before: 2, after: 1, introduced: 0)"
    );
    expect(payload.body).toContain("d".repeat(64));
    expect(payload.body).toContain("SMELL-1-verified-fix-chain.json");
  });

  it("rejects FAILED, UNVERIFIED, PENDING_APPROVAL, REJECTED, and INTERRUPTED chains", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const statuses: VerifiedFixStatus[] = [
      "FAILED",
      "UNVERIFIED",
      "PENDING_APPROVAL",
      "REJECTED",
      "INTERRUPTED",
    ];

    for (const status of statuses) {
      await expect(
        createOrFindPullRequest({
          token: "ghp_test",
          owner: "org",
          repo: "repo",
          branch: "techdebt/smell-1",
          baseBranch: "main",
          plan,
          chain: makeVerifiedChain({ status }),
          fetchImpl: fetchMock,
        })
      ).rejects.toThrow(`Refusing to create PR for chain status "${status}"`);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks PR creation when tests failed, Sonar evidence is missing, or human approval is required", async () => {
    const fetchMock = vi.fn<typeof fetch>();

    await expect(
      createOrFindPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain({
          testResult: { ...passingCmd(), exitCode: 1, passed: false },
        }),
        fetchImpl: fetchMock,
      })
    ).rejects.toThrow("passing post-fix test evidence is required");

    await expect(
      createOrFindPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain({ sonarReanalysis: undefined }),
        fetchImpl: fetchMock,
      })
    ).rejects.toThrow("SonarQube reanalysis evidence confirming resolution is required");

    const approvalChain = makeVerifiedChain();
    await expect(
      createOrFindPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: {
          ...approvalChain,
          riskAssessment: { ...approvalChain.riskAssessment, requiresApproval: true },
        },
        fetchImpl: fetchMock,
      })
    ).rejects.toThrow("requires human approval");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("handles authentication failures, rate limits, API failures, and network errors without leaking tokens", async () => {
    const secret = "ghp_super_secret_token_value";

    const authMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ message: `Bad credentials ${secret}` }), { status: 401 })
    );
    await expect(
      createOrFindPullRequest({
        token: secret,
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain(),
        fetchImpl: authMock,
      })
    ).rejects.toSatisfy(
      (err: Error) => err.message.includes("authentication failed") && !err.message.includes(secret)
    );

    const rateMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response("rate limited", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "retry-after": "60" },
      })
    );
    await expect(
      createOrFindPullRequest({
        token: secret,
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain(),
        fetchImpl: rateMock,
      })
    ).rejects.toThrow("rate limit exceeded");

    const apiFailMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(`Server error ${secret}`, { status: 500 }));
    await expect(
      createOrFindPullRequest({
        token: secret,
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain(),
        fetchImpl: apiFailMock,
      })
    ).rejects.toSatisfy(
      (err: Error) => err.message.includes("500") && !err.message.includes(secret)
    );

    const netMock = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(`ECONNRESET ${secret}`));
    await expect(
      createOrFindPullRequest({
        token: secret,
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: makeVerifiedChain(),
        fetchImpl: netMock,
      })
    ).rejects.toSatisfy(
      (err: Error) => err.message.includes("network error") && !err.message.includes(secret)
    );
  });

  it("excludes unrelated staged and unstaged changes from commits and refuses protected pushes", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "techdebt-commit-scope-"));
    tempDirs.push(repo);

    await runCommand("git", ["init", "-b", "main"], { cwd: repo });
    await runCommand("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    await runCommand("git", ["config", "user.name", "Test User"], { cwd: repo });

    await writeFile(path.join(repo, "target.ts"), "const x = 1;\nexport const y = 2;\n", "utf8");
    await writeFile(path.join(repo, "unrelated.ts"), "export const keep = 1;\n", "utf8");
    await runCommand("git", ["add", "."], { cwd: repo });
    await runCommand("git", ["commit", "-m", "initial"], { cwd: repo });

    await expect(pushIsolatedBranch(repo, "main", "main")).rejects.toThrow("protected branch");

    await ensureIsolatedBranch(repo, "techdebt/smell-1", "main");
    await writeFile(path.join(repo, "target.ts"), "export const y = 2;\n", "utf8");
    await writeFile(path.join(repo, "unrelated.ts"), "export const keep = 2;\n", "utf8");
    await runCommand("git", ["add", "unrelated.ts"], { cwd: repo });
    await writeFile(path.join(repo, "untracked.txt"), "do not commit\n", "utf8");

    await expect(
      commitBranchChanges(repo, "techdebt/smell-1", "fix(sonar): resolve SMELL-1", ["unrelated.ts"], "main", [
        "target.ts",
      ])
    ).rejects.toThrow("unauthorized files: unrelated.ts");

    const committed = await commitBranchChanges(
      repo,
      "techdebt/smell-1",
      "fix(sonar): resolve SMELL-1",
      ["target.ts"],
      "main",
      ["target.ts"]
    );
    expect(committed.committed).toBe(true);

    const filesInCommit = await runCommand("git", ["show", "--name-only", "--pretty=", "HEAD"], { cwd: repo });
    expect(filesInCommit.stdout.trim()).toBe("target.ts");

    const stillStaged = await runCommand("git", ["diff", "--cached", "--name-only"], { cwd: repo });
    expect(stillStaged.stdout.trim()).toBe("unrelated.ts");

    const duplicate = await commitBranchChanges(
      repo,
      "techdebt/smell-1",
      "fix(sonar): resolve SMELL-1",
      ["target.ts"],
      "main",
      ["target.ts"]
    );
    expect(duplicate.committed).toBe(false);
    expect(duplicate.reason).toContain("Duplicate commit prevented");
  });

  it("blocks PR creation when PR-scoped SonarCloud evidence lacks analyzed files or mismatches repository", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const base = makeVerifiedChain();

    await expect(
      createOrFindPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: {
          ...base,
          sonarReanalysis: {
            ...base.sonarReanalysis!,
            analysisScope: "pull_request",
            repository: "other/repo",
            pullRequestKey: "1",
            pullRequestBranch: "techdebt/smell-1",
            pullRequestBase: "main",
            analyzedFiles: ["src/a.ts"],
          },
        },
        fetchImpl: fetchMock,
      })
    ).rejects.toThrow("repository mismatch");

    await expect(
      createOrFindPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        plan,
        chain: {
          ...base,
          sonarReanalysis: {
            ...base.sonarReanalysis!,
            analysisScope: "pull_request",
            repository: "org/repo",
            pullRequestKey: "1",
            pullRequestBranch: "techdebt/smell-1",
            pullRequestBase: "main",
            analyzedFiles: [],
          },
        },
        fetchImpl: fetchMock,
      })
    ).rejects.toThrow("analyzed file proof is required");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("manages the provisional draft PR lifecycle safely for verified and unverified outcomes", async () => {
    await expect(
      createOrFindProvisionalPullRequest({
        token: "ghp_test",
        owner: "org",
        repo: "repo",
        branch: "techdebt/smell-1",
        baseBranch: "main",
        issueId: "SMELL-1",
        plan,
        tirionSucceeded: true,
        gitDiffValid: true,
        testsPassed: false,
        buildPassed: true,
        requiresApproval: false,
      })
    ).rejects.toThrow("must all pass first");

    const createFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            number: 21,
            html_url: "https://github.com/org/repo/pull/21",
            title: "[PROVISIONAL - UNVERIFIED] fix(sonar): resolve SMELL-1",
          }),
          { status: 201 }
        )
      );

    const provisional = await createOrFindProvisionalPullRequest({
      token: "ghp_test",
      owner: "org",
      repo: "repo",
      branch: "techdebt/smell-1",
      baseBranch: "main",
      issueId: "SMELL-1",
      plan,
      tirionSucceeded: true,
      gitDiffValid: true,
      testsPassed: true,
      buildPassed: true,
      requiresApproval: false,
      fetchImpl: createFetch,
    });
    expect(provisional.draft).toBe(true);
    expect(provisional.provisional).toBe(true);
    expect(provisional.verificationState).toBe("PROVISIONAL");
    expect(provisional.autoMerge).toBe(false);
    const createPayload = JSON.parse((createFetch.mock.calls[1]?.[1]?.body as string) ?? "{}");
    expect(createPayload.draft).toBe(true);
    expect(createPayload.title).toContain("PROVISIONAL - UNVERIFIED");

    // Finalizing an UNVERIFIED chain must keep draft status and NOT call markPullRequestReadyForReview.
    const unverifiedChain = makeVerifiedChain({
      status: "UNVERIFIED",
      missingEvidence: ["SonarCloud PR analyzed files proof"],
    });
    const unverifiedFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          number: 21,
          html_url: "https://github.com/org/repo/pull/21",
          title: "[UNVERIFIED - DO NOT MERGE] fix(sonar): resolve SMELL-1",
          draft: true,
          node_id: "PR_node_21",
        }),
        { status: 200 }
      )
    );
    const stayedDraft = await finalizeProvisionalPullRequest({
      token: "ghp_test",
      owner: "org",
      repo: "repo",
      prNumber: 21,
      branch: "techdebt/smell-1",
      baseBranch: "main",
      chain: unverifiedChain,
      fetchImpl: unverifiedFetch,
    });
    expect(stayedDraft.draft).toBe(true);
    expect(stayedDraft.verificationState).toBe("UNVERIFIED");
    expect(unverifiedFetch).toHaveBeenCalledTimes(1);

    // Finalizing a VERIFIED_FIXED chain updates title/body and marks ready for review via GraphQL.
    const verifiedChain = makeVerifiedChain({
      sonarReanalysis: {
        triggered: true,
        resolved: true,
        issueId: "SMELL-1",
        projectKey: "org_repo",
        branch: "techdebt/smell-1",
        analysisScope: "pull_request",
        repository: "org/repo",
        pullRequestKey: "21",
        pullRequestBranch: "techdebt/smell-1",
        pullRequestBase: "main",
        analyzedFiles: ["src/a.ts"],
        ceTaskId: "CE-21",
        ceTaskStatus: "SUCCESS",
        analysisId: "an-21",
        checkedAt: new Date().toISOString(),
        afterIssueIds: [],
      },
    });
    const promoteFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            number: 21,
            html_url: "https://github.com/org/repo/pull/21",
            title: "fix(sonar): resolve SMELL-1",
            draft: true,
            node_id: "PR_node_21",
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
          }),
          { status: 200 }
        )
      );
    const promoted = await finalizeProvisionalPullRequest({
      token: "ghp_test",
      owner: "org",
      repo: "repo",
      prNumber: 21,
      branch: "techdebt/smell-1",
      baseBranch: "main",
      chain: verifiedChain,
      fetchImpl: promoteFetch,
    });
    expect(promoted.draft).toBe(false);
    expect(promoted.provisional).toBe(false);
    expect(promoted.verificationState).toBe("VERIFIED_FIXED");
    expect(promoted.autoMerge).toBe(false);
    expect(promoteFetch).toHaveBeenCalledTimes(2);
  });
});
