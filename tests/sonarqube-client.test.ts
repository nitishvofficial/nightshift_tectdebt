import { describe, expect, it, vi } from "vitest";
import { SonarQubeClient, mapSonarIssue } from "../src/integrations/sonarqube/client.js";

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
});
