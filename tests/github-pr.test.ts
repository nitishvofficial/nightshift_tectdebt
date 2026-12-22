import { describe, expect, it, vi } from "vitest";
import { createOrFindPullRequest } from "../src/integrations/github/pull-request.js";
import type { FixPlan, VerifiedFixChain } from "../src/core/types.js";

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

const chain: VerifiedFixChain = {
  issue: {
    id: "SMELL-1",
    title: "Remove unused variable",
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
    eligible: true,
    requiresApproval: false,
    reasons: ["Selected: low-risk CODE_SMELL."],
  },
  fixPlan: plan,
  status: "VERIFIED_FIXED",
  missingEvidence: [],
  updatedAt: new Date().toISOString(),
};

describe("GitHub pull request integration", () => {
  it("skips PR creation cleanly when GITHUB_TOKEN is missing", async () => {
    const res = await createOrFindPullRequest({
      owner: "org",
      repo: "repo",
      branch: "techdebt/smell-1",
      baseBranch: "main",
      plan,
      chain,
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
      chain,
      fetchImpl: fetchMock,
    });

    expect(res.created).toBe(false);
    expect(res.number).toBe(7);
    expect(res.reason).toContain("Duplicate PR prevented");
    expect(res.autoMerge).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates a non-auto-merging PR with full evidence body", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ number: 12, html_url: "https://github.com/org/repo/pull/12", title: "fix" }),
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
      chain,
      fetchImpl: fetchMock,
    });

    expect(res.created).toBe(true);
    expect(res.number).toBe(12);
    expect(res.autoMerge).toBe(false);
    const body = JSON.parse((fetchMock.mock.calls[1]?.[1]?.body as string) ?? "{}");
    expect(body.body).toContain("SMELL-1");
    expect(body.body).toContain("never auto-merged");
  });
});
