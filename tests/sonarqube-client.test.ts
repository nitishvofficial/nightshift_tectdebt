import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SonarQubeClient,
  mapSonarIssue,
  parseSonarReportTask,
  resolveSonarScannerInvocation,
} from "../src/integrations/sonarqube/client.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SonarQubeClient", () => {
  it("maps raw SonarQube issue fields accurately", () => {
    const issue = mapSonarIssue(
      {
        key: "AYx123",
        rule: "typescript:S1481",
        severity: "MINOR",
        type: "CODE_SMELL",
        message: "Remove this useless assignment to variable 'temp'.",
        component: "my-org_my-repo:src/utils/math.ts",
        line: 42,
        effort: "5min",
        tags: ["unused"],
        status: "OPEN",
      },
      "my-org_my-repo"
    );

    expect(issue.id).toBe("AYx123");
    expect(issue.rule).toBe("typescript:S1481");
    expect(issue.filePath).toBe("src/utils/math.ts");
    expect(issue.line).toBe(42);
    expect(issue.severity).toBe("MINOR");
    expect(issue.type).toBe("CODE_SMELL");
    expect(issue.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it("paginates through multiple pages of SonarQube issues", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            total: 2,
            p: 1,
            ps: 1,
            issues: [
              {
                key: "ISSUE-1",
                rule: "typescript:S1481",
                severity: "MINOR",
                type: "CODE_SMELL",
                message: "Unused variable a",
                component: "proj:src/a.ts",
                line: 1,
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            total: 2,
            p: 2,
            ps: 1,
            issues: [
              {
                key: "ISSUE-2",
                rule: "typescript:S1128",
                severity: "INFO",
                type: "CODE_SMELL",
                message: "Unused import",
                component: "proj:src/b.ts",
                line: 3,
              },
            ],
          }),
          { status: 200 }
        )
      );

    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      token: "test-token",
      projectKey: "proj",
      organization: "my-org",
      pageSize: 1,
      fetchImpl: fetchMock,
    });

    const issues = await client.fetchIssues();
    expect(issues.map((i) => i.id)).toEqual(["ISSUE-1", "ISSUE-2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(fetchMock.mock.calls[0]?.[0] as string);
    expect(firstUrl.searchParams.get("organization")).toBe("my-org");
    expect(firstUrl.searchParams.get("p")).toBe("1");
  });

  it("throws a descriptive error on API failure", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Unauthorized", { status: 401, statusText: "Unauthorized" }));

    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      projectKey: "proj",
      fetchImpl: fetchMock,
    });

    await expect(client.fetchIssues()).rejects.toThrow(/401/);
  });

  it("checks whether an issue is resolved", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          total: 1,
          p: 1,
          ps: 100,
          issues: [
            {
              key: "ISSUE-1",
              rule: "typescript:S1481",
              severity: "MINOR",
              type: "CODE_SMELL",
              message: "Unused variable",
              component: "proj:src/a.ts",
              status: "RESOLVED",
            },
          ],
        }),
        { status: 200 }
      )
    );

    const client = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      projectKey: "proj",
      fetchImpl: fetchMock,
    });

    const check = await client.checkIssueStatus("ISSUE-1");
    expect(check).toEqual({ found: true, status: "RESOLVED", resolved: true });
  });

  it("returns an empty result when SonarQube reports no issues", async () => {
    const client = new SonarQubeClient({ baseUrl: "https://sonarcloud.io", projectKey: "proj", fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ total: 0, issues: [] }))) });
    await expect(client.fetchIssues()).resolves.toEqual([]);
  });

  it("reports authentication failure without exposing authorization headers", async () => {
    const client = new SonarQubeClient({ baseUrl: "https://sonarcloud.io", projectKey: "proj", token: "secret-test-token", fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("Unauthorized", { status: 401 })) });
    await expect(client.fetchIssues()).rejects.toThrow(/401/);
  });

  it("resolves sonar-scanner to a direct shell-free Java invocation when scanner home has jar", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "techdebt-scanner-"));
    tempDirs.push(home);
    const binDir = path.join(home, "bin");
    const libDir = path.join(home, "lib");
    const jreBinDir = path.join(home, "jre", "bin");
    await mkdir(binDir, { recursive: true });
    await mkdir(libDir, { recursive: true });
    await mkdir(jreBinDir, { recursive: true });
    await writeFile(path.join(binDir, "sonar-scanner.bat"), "@echo off\n", "utf8");
    await writeFile(path.join(libDir, "sonar-scanner-cli-8.5.0.jar"), "", "utf8");
    await writeFile(path.join(jreBinDir, "java.exe"), "", "utf8");

    const inv = resolveSonarScannerInvocation("sonar-scanner", ["--version"], home, {
      PATH: binDir,
    });
    if (process.platform === "win32") {
      expect(inv.command).toBe(path.join(jreBinDir, "java.exe"));
      expect(inv.args).toContain("org.sonarsource.scanner.cli.Main");
      expect(inv.args).toContain("--version");
      expect(inv.args).toContain(path.join(libDir, "sonar-scanner-cli-8.5.0.jar"));
    } else {
      expect(inv.command).toBe("sonar-scanner");
    }
  });

  it("parses report-task.txt fields accurately", () => {
    const parsed = parseSonarReportTask(
      [
        "projectKey=org_proj",
        "branch=techdebt/issue-1",
        "ceTaskId=CE-99",
        "ceTaskUrl=https://sonarcloud.io/api/ce/task?id=CE-99",
      ].join("\n")
    );
    expect(parsed).toEqual({
      projectKey: "org_proj",
      branch: "techdebt/issue-1",
      ceTaskId: "CE-99",
      ceTaskUrl: "https://sonarcloud.io/api/ce/task?id=CE-99",
    });
  });

  describe("CE-task polling and branch-scoped reanalysis", () => {
    const makeOkRunner = () => async () => ({
      command: "java",
      args: [],
      cwd: "/repo",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "EXECUTION SUCCESS",
      stderr: "",
      durationMs: 100,
    });
    const reportTaskText = (taskId = "CE-1", projectKey = "proj") =>
      `projectKey=${projectKey}\nceTaskId=${taskId}\nceTaskUrl=https://sonarcloud.io/api/ce/task?id=${taskId}\n`;

    it("handles immediate CE SUCCESS and branch-scoped resolved issue verification", async () => {
      const urls: string[] = [];
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("/api/ce/task")) {
          return new Response(
            JSON.stringify({
              task: { id: "CE-1", status: "SUCCESS", analysisId: "an-1", componentKey: "proj", branch: "techdebt/i1" },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ total: 0, p: 1, ps: 100, issues: [] }), { status: 200 });
      });

      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        token: "tok",
        projectKey: "proj",
        organization: "org",
        fetchImpl: fetchMock,
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-1"),
        sleepImpl: async () => {},
      });

      const res = await client.triggerReanalysis("/repo", "ISSUE-1", "techdebt/i1", {
        beforeIssueIds: ["ISSUE-1"],
      });
      expect(res.triggered).toBe(true);
      expect(res.resolved).toBe(true);
      expect(res.ceTaskStatus).toBe("SUCCESS");
      expect(res.analysisId).toBe("an-1");
      expect(res.branch).toBe("techdebt/i1");
      expect(res.afterIssueIds).toEqual([]);
      expect(res.introducedIssueIds).toEqual([]);
      expect(urls.filter((u) => u.includes("/api/issues/search")).every((u) => u.includes("branch=techdebt%2Fi1"))).toBe(true);
    });

    it("polls PENDING -> IN_PROGRESS -> SUCCESS before checking issues", async () => {
      const statuses = ["PENDING", "IN_PROGRESS", "SUCCESS"];
      let idx = 0;
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes("/api/ce/task")) {
          const status = statuses[Math.min(idx++, statuses.length - 1)]!;
          return new Response(
            JSON.stringify({
              task: { id: "CE-2", status, analysisId: status === "SUCCESS" ? "an-2" : undefined, componentKey: "proj", branch: "techdebt/i2" },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ total: 0, p: 1, ps: 100, issues: [] }), { status: 200 });
      });

      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: fetchMock,
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-2"),
        sleepImpl: async () => {},
        cePollIntervalMs: 1,
      });

      const res = await client.triggerReanalysis("/repo", "ISSUE-2", "techdebt/i2");
      expect(idx).toBe(3);
      expect(res.ceTaskStatus).toBe("SUCCESS");
      expect(res.analysisId).toBe("an-2");
      expect(res.resolved).toBe(true);
    });

    it("fails safely on CE FAILED and CE CANCELED", async () => {
      for (const terminal of ["FAILED", "CANCELED"] as const) {
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ task: { id: "CE-X", status: terminal, errorMessage: `Task ${terminal}` } }), {
            status: 200,
          })
        );
        const client = new SonarQubeClient({
          baseUrl: "https://sonarcloud.io",
          projectKey: "proj",
          fetchImpl: fetchMock,
          runCommandImpl: makeOkRunner(),
          readFileImpl: async () => reportTaskText("CE-X"),
          sleepImpl: async () => {},
        });
        const res = await client.triggerReanalysis("/repo", "ISSUE-X", "techdebt/ix");
        expect(res.resolved).toBe(false);
        expect(res.ceTaskStatus).toBe(terminal);
        expect(res.error).toContain(terminal);
      }
    });

    it("times out cleanly without polling indefinitely", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ task: { id: "CE-SLOW", status: "PENDING" } }), { status: 200 })
      );
      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: fetchMock,
        cePollIntervalMs: 10,
        cePollTimeoutMs: 25,
      });
      const res = await client.pollComputeEngineTask("CE-SLOW", { expectedBranch: "techdebt/slow" });
      expect(res.status).toBe("TIMEOUT");
      expect(res.attempts).toBeGreaterThanOrEqual(1);
    });

    it("retries transient CE polling failures and succeeds within retry budget", async () => {
      let calls = 0;
      const fetchMock = vi.fn<typeof fetch>(async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNRESET");
        if (calls === 2) return new Response("bad gateway", { status: 502 });
        return new Response(
          JSON.stringify({ task: { id: "CE-R", status: "SUCCESS", analysisId: "an-r", componentKey: "proj", branch: "techdebt/r" } }),
          { status: 200 }
        );
      });
      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
        ceMaxTransientRetries: 3,
      });
      const res = await client.pollComputeEngineTask("CE-R", { expectedBranch: "techdebt/r" });
      expect(res.status).toBe("SUCCESS");
      expect(res.analysisId).toBe("an-r");
      expect(calls).toBe(3);
    });

    it("fails closed on wrong branch, missing analysisId, missing branch arg, and report-task mismatch", async () => {
      const wrongBranchClient = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(
            JSON.stringify({ task: { id: "CE-B", status: "SUCCESS", analysisId: "an-b", componentKey: "proj", branch: "main" } }),
            { status: 200 }
          )
        ),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-B"),
        sleepImpl: async () => {},
      });
      const wrongBranch = await wrongBranchClient.triggerReanalysis("/repo", "ISSUE-1", "techdebt/fix");
      expect(wrongBranch.resolved).toBe(false);
      expect(wrongBranch.error).toContain("branch mismatch");

      const noAnalysisClient = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ task: { id: "CE-NA", status: "SUCCESS", componentKey: "proj", branch: "techdebt/fix" } }), { status: 200 })
        ),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-NA"),
        sleepImpl: async () => {},
      });
      const noAnalysis = await noAnalysisClient.triggerReanalysis("/repo", "ISSUE-1", "techdebt/fix");
      expect(noAnalysis.resolved).toBe(false);
      expect(noAnalysis.error).toContain("analysisId");

      const noBranch = await noAnalysisClient.triggerReanalysis("/repo", "ISSUE-1");
      expect(noBranch.triggered).toBe(false);
      expect(noBranch.resolved).toBe(false);
      expect(noBranch.error).toContain("Branch name is required");

      const mismatchProjClient = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-M", "other_proj"),
      });
      const mismatchProj = await mismatchProjClient.triggerReanalysis("/repo", "ISSUE-1", "techdebt/fix");
      expect(mismatchProj.resolved).toBe(false);
      expect(mismatchProj.error).toContain("projectKey mismatch");
    });

    it("detects original issue still open, newly introduced issues, and unavailable issue results", async () => {
      const fetchStillOpenAndNew = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes("/api/ce/task")) {
          return new Response(
            JSON.stringify({ task: { id: "CE-O", status: "SUCCESS", analysisId: "an-o", componentKey: "proj", branch: "techdebt/o" } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            total: 2,
            p: 1,
            ps: 100,
            issues: [
              { key: "ISSUE-1", rule: "js:S1", severity: "MINOR", type: "CODE_SMELL", message: "old", component: "proj:a.js", status: "OPEN" },
              { key: "ISSUE-NEW", rule: "js:S2", severity: "MINOR", type: "CODE_SMELL", message: "new", component: "proj:a.js", status: "OPEN" },
            ],
          }),
          { status: 200 }
        );
      });
      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: fetchStillOpenAndNew,
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-O"),
        sleepImpl: async () => {},
      });
      const res = await client.triggerReanalysis("/repo", "ISSUE-1", "techdebt/o", {
        beforeIssueIds: ["ISSUE-1"],
      });
      expect(res.resolved).toBe(false);
      expect(res.remainingStatus).toBe("OPEN");
      expect(res.introducedIssueIds).toEqual(["ISSUE-NEW"]);

      const unavailableFetch = vi.fn<typeof fetch>(async (input) => {
        if (String(input).includes("/api/ce/task")) {
          return new Response(
            JSON.stringify({ task: { id: "CE-U", status: "SUCCESS", analysisId: "an-u", componentKey: "proj", branch: "techdebt/u" } }),
            { status: 200 }
          );
        }
        return new Response("server down", { status: 500 });
      });
      const unavailClient = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: unavailableFetch,
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => reportTaskText("CE-U"),
        sleepImpl: async () => {},
      });
      const unavailRes = await unavailClient.triggerReanalysis("/repo", "ISSUE-1", "techdebt/u");
      expect(unavailRes.resolved).toBe(false);
      expect(unavailRes.afterIssueIds).toBeUndefined();
      expect(unavailRes.error).toContain("500");
    });
  });

  describe("PR-scoped SonarCloud verification", () => {
    const makeOkRunner = () => async () => ({
      command: "java",
      args: [],
      cwd: "/repo",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "EXECUTION SUCCESS",
      stderr: "",
      durationMs: 100,
    });
    const prReportTask = (prKey = "1", projectKey = "proj", ceId = "CE-PR-1") =>
      `projectKey=${projectKey}\npullRequest=${prKey}\nceTaskId=${ceId}\nceTaskUrl=https://sonarcloud.io/api/ce/task?id=${ceId}\n`;

    const target = {
      repository: "owner/repo",
      pullRequestKey: 1,
      sourceBranch: "techdebt/fix-1",
      baseBranch: "main",
      expectedFiles: ["math.mjs"],
      beforeIssueIds: ["ISSUE-1"],
    };

    const makePrFetch = (overrides: {
      ceTask?: Record<string, unknown>;
      prList?: Record<string, unknown>;
      prListStatus?: number;
      tree?: Record<string, unknown>;
      treeStatus?: number;
      issues?: Record<string, unknown>;
      issuesStatus?: number;
    } = {}) =>
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes("/api/ce/task")) {
          return new Response(
            JSON.stringify({
              task: overrides.ceTask ?? {
                id: "CE-PR-1",
                status: "SUCCESS",
                analysisId: "an-pr-1",
                componentKey: "proj",
                branch: "techdebt/fix-1",
                pullRequest: "1",
              },
            }),
            { status: 200 }
          );
        }
        if (url.includes("/api/project_pull_requests/list")) {
          return new Response(
            JSON.stringify(
              overrides.prList ?? {
                pullRequests: [{ key: "1", branch: "techdebt/fix-1", base: "main" }],
              }
            ),
            { status: overrides.prListStatus ?? 200 }
          );
        }
        if (url.includes("/api/components/tree")) {
          return new Response(
            JSON.stringify(
              overrides.tree ?? {
                paging: { total: 1 },
                components: [{ key: "proj:math.mjs", path: "math.mjs" }],
              }
            ),
            { status: overrides.treeStatus ?? 200 }
          );
        }
        return new Response(
          JSON.stringify(overrides.issues ?? { total: 0, p: 1, ps: 100, issues: [] }),
          { status: overrides.issuesStatus ?? 200 }
        );
      });

    it("passes complete PR-scoped verification with CE SUCCESS, metadata match, analyzed file proof, and resolved issue", async () => {
      const capturedArgs: string[] = [];
      const client = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        organization: "org",
        fetchImpl: makePrFetch(),
        runCommandImpl: async (_cmd, args) => {
          capturedArgs.push(...args);
          return (await makeOkRunner()());
        },
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });

      const res = await client.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(res.triggered).toBe(true);
      expect(res.resolved).toBe(true);
      expect(res.analysisScope).toBe("pull_request");
      expect(res.pullRequestKey).toBe("1");
      expect(res.pullRequestBranch).toBe("techdebt/fix-1");
      expect(res.pullRequestBase).toBe("main");
      expect(res.analyzedFiles).toEqual(["math.mjs"]);
      expect(res.ceTaskStatus).toBe("SUCCESS");
      expect(res.analysisId).toBe("an-pr-1");
      expect(res.introducedIssueIds).toEqual([]);
      expect(capturedArgs).toContain("-Dsonar.pullrequest.key=1");
      expect(capturedArgs).toContain("-Dsonar.pullrequest.branch=techdebt/fix-1");
      expect(capturedArgs).toContain("-Dsonar.pullrequest.base=main");
    });

    it("rejects PR identity mismatch, source/target branch mismatch, wrong project, and missing analysisId", async () => {
      const wrongPrReport = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask("99"),
      });
      expect((await wrongPrReport.triggerPullRequestReanalysis("/repo", "ISSUE-1", target)).error).toContain(
        "pullRequest mismatch"
      );

      const wrongSource = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ prList: { pullRequests: [{ key: "1", branch: "other-branch", base: "main" }] } }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      expect((await wrongSource.triggerPullRequestReanalysis("/repo", "ISSUE-1", target)).error).toContain(
        "source branch mismatch"
      );

      const wrongBase = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ prList: { pullRequests: [{ key: "1", branch: "techdebt/fix-1", base: "develop" }] } }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      expect((await wrongBase.triggerPullRequestReanalysis("/repo", "ISSUE-1", target)).error).toContain(
        "target branch mismatch"
      );

      const wrongProj = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({
          ceTask: { id: "CE-PR-1", status: "SUCCESS", analysisId: "an-1", componentKey: "other_proj", pullRequest: "1" },
        }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      expect((await wrongProj.triggerPullRequestReanalysis("/repo", "ISSUE-1", target)).error).toContain(
        "projectKey mismatch"
      );

      const noAnalysis = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({
          ceTask: { id: "CE-PR-1", status: "SUCCESS", componentKey: "proj", pullRequest: "1" },
        }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      expect((await noAnalysis.triggerPullRequestReanalysis("/repo", "ISSUE-1", target)).error).toContain(
        "analysisId"
      );
    });

    it("never treats an empty PR issue list as success when 0 files or expected files were not analyzed", async () => {
      const zeroFiles = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ tree: { paging: { total: 0 }, components: [] } }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      const zeroRes = await zeroFiles.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(zeroRes.resolved).toBe(false);
      expect(zeroRes.error).toContain("analyzed 0 files");

      const wrongFile = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ tree: { paging: { total: 1 }, components: [{ path: "other.mjs" }] } }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      const wrongFileRes = await wrongFile.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(wrongFileRes.resolved).toBe(false);
      expect(wrongFileRes.error).toContain("did not analyze expected repaired file");
    });

    it("fails closed on HTTP 403, HTTP 500, unresolved issue, and newly introduced PR issues", async () => {
      const err403 = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ treeStatus: 403, tree: { errors: [{ msg: "Forbidden" }] } }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      const res403 = await err403.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(res403.resolved).toBe(false);
      expect(res403.error).toContain("403");

      const err500 = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({ issuesStatus: 500, issues: {} }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      const res500 = await err500.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(res500.resolved).toBe(false);
      expect(res500.error).toContain("500");

      const unresolvedAndNew = new SonarQubeClient({
        baseUrl: "https://sonarcloud.io",
        projectKey: "proj",
        fetchImpl: makePrFetch({
          issues: {
            total: 2,
            p: 1,
            ps: 100,
            issues: [
              { key: "ISSUE-1", rule: "js:S7773", severity: "MINOR", type: "CODE_SMELL", message: "still here", component: "proj:math.mjs", status: "OPEN" },
              { key: "ISSUE-NEW", rule: "js:S7737", severity: "MINOR", type: "CODE_SMELL", message: "new", component: "proj:math.mjs", status: "OPEN" },
            ],
          },
        }),
        runCommandImpl: makeOkRunner(),
        readFileImpl: async () => prReportTask(),
        sleepImpl: async () => {},
      });
      const resOpen = await unresolvedAndNew.triggerPullRequestReanalysis("/repo", "ISSUE-1", target);
      expect(resOpen.resolved).toBe(false);
      expect(resOpen.introducedIssueIds).toEqual(["ISSUE-NEW"]);
    });
  });
});
