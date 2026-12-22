import type { Issue, IssueSeverity, IssueType, SonarReanalysisResult } from "../../core/types.js";
import { runCommand } from "../../core/process.js";

export interface SonarQubeClientOptions {
  baseUrl: string;
  token?: string;
  projectKey: string;
  organization?: string;
  scannerCommand?: string;
  fetchImpl?: typeof fetch;
  pageSize?: number;
  maxPages?: number;
}

interface RawSonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  component: string;
  line?: number;
  textRange?: { startLine?: number };
  effort?: string;
  tags?: string[];
  status?: string;
}

interface RawSonarSearchResponse {
  total: number;
  p: number;
  ps: number;
  issues: RawSonarIssue[];
}

function normalizeSeverity(value: string): IssueSeverity {
  const upper = value.toUpperCase();
  if (upper === "INFO" || upper === "MINOR" || upper === "MAJOR" || upper === "CRITICAL" || upper === "BLOCKER") {
    return upper;
  }
  return "MAJOR";
}

function normalizeType(value: string): IssueType {
  const upper = value.toUpperCase();
  if (upper === "BUG" || upper === "VULNERABILITY" || upper === "CODE_SMELL" || upper === "SECURITY_HOTSPOT") {
    return upper;
  }
  return "CODE_SMELL";
}

function extractFilePath(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (component.startsWith(prefix)) {
    return component.slice(prefix.length);
  }
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

function estimateConfidence(raw: RawSonarIssue): number {
  const type = normalizeType(raw.type);
  const sev = normalizeSeverity(raw.severity);
  if (type === "CODE_SMELL" && (sev === "INFO" || sev === "MINOR")) {
    return 0.94;
  }
  if (type === "CODE_SMELL") {
    return 0.82;
  }
  return 0.75;
}

export function mapSonarIssue(raw: RawSonarIssue, projectKey: string): Issue {
  const filePath = extractFilePath(raw.component, projectKey);
  const line = raw.line ?? raw.textRange?.startLine;
  return {
    id: raw.key,
    title: raw.message,
    message: raw.message,
    severity: normalizeSeverity(raw.severity),
    type: normalizeType(raw.type),
    confidence: estimateConfidence(raw),
    filePath,
    line,
    rule: raw.rule,
    effort: raw.effort,
    tags: raw.tags,
    component: raw.component,
    status: raw.status,
  };
}

export class SonarQubeClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly projectKey: string;
  private readonly organization?: string;
  private readonly scannerCommand: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pageSize: number;
  private readonly maxPages: number;

  constructor(options: SonarQubeClientOptions) {
    if (!options.projectKey) {
      throw new Error("SonarQube projectKey is required.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.projectKey = options.projectKey;
    this.organization = options.organization;
    this.scannerCommand = options.scannerCommand ?? "sonar-scanner";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pageSize = Math.min(Math.max(options.pageSize ?? 100, 1), 500);
    this.maxPages = Math.max(options.maxPages ?? 20, 1);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.token) {
      const encoded = Buffer.from(`${this.token}:`, "utf8").toString("base64");
      headers.Authorization = `Basic ${encoded}`;
    }
    return headers;
  }

  async fetchIssues(params?: { resolved?: boolean; types?: readonly IssueType[] }): Promise<Issue[]> {
    const collected: Issue[] = [];
    const resolved = params?.resolved ?? false;

    for (let page = 1; page <= this.maxPages; page++) {
      const url = new URL(`${this.baseUrl}/api/issues/search`);
      url.searchParams.set("componentKeys", this.projectKey);
      url.searchParams.set("resolved", String(resolved));
      url.searchParams.set("ps", String(this.pageSize));
      url.searchParams.set("p", String(page));
      if (this.organization) {
        url.searchParams.set("organization", this.organization);
      }
      if (params?.types && params.types.length > 0) {
        url.searchParams.set("types", params.types.join(","));
      }

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `SonarQube API request failed (${response.status} ${response.statusText}): ${body.slice(0, 300)}`
        );
      }

      const data = (await response.json()) as RawSonarSearchResponse;
      if (!Array.isArray(data.issues)) {
        throw new Error("SonarQube API returned an unexpected payload: missing issues array.");
      }

      for (const raw of data.issues) {
        collected.push(mapSonarIssue(raw, this.projectKey));
      }

      if (collected.length >= data.total || data.issues.length < this.pageSize) {
        break;
      }
    }

    return collected;
  }

  async checkIssueStatus(issueId: string): Promise<{ found: boolean; status?: string; resolved: boolean }> {
    const url = new URL(`${this.baseUrl}/api/issues/search`);
    url.searchParams.set("issues", issueId);
    url.searchParams.set("componentKeys", this.projectKey);
    if (this.organization) {
      url.searchParams.set("organization", this.organization);
    }

    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`SonarQube issue check failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const data = (await response.json()) as RawSonarSearchResponse;
    const match = data.issues?.find((item) => item.key === issueId);
    if (!match) {
      return { found: false, resolved: false };
    }
    const status = match.status ?? "OPEN";
    const resolved = status === "RESOLVED" || status === "CLOSED";
    return { found: true, status, resolved };
  }

  async triggerReanalysis(cwd: string, issueId: string, branch?: string): Promise<SonarReanalysisResult> {
    const checkedAt = new Date().toISOString();
    const args = [
      `-Dsonar.projectKey=${this.projectKey}`,
      `-Dsonar.host.url=${this.baseUrl}`,
    ];
    if (this.organization) {
      args.push(`-Dsonar.organization=${this.organization}`);
    }
    if (branch) {
      args.push(`-Dsonar.branch.name=${branch}`);
    }

    try {
      const cmdResult = await runCommand(this.scannerCommand, args, {
        cwd,
        timeoutMs: 180_000,
        env: {
          ...process.env,
          ...(this.token ? { SONAR_TOKEN: this.token } : {}),
        },
      });

      if (cmdResult.exitCode !== 0 || cmdResult.timedOut) {
        return {
          triggered: false,
          resolved: false,
          issueId,
          commandOutput: (cmdResult.stdout + "\n" + cmdResult.stderr).trim().slice(0, 2000),
          error: cmdResult.timedOut
            ? "sonar-scanner timed out."
            : `sonar-scanner exited with code ${cmdResult.exitCode}.`,
          checkedAt,
        };
      }

      const status = await this.checkIssueStatus(issueId);
      return {
        triggered: true,
        resolved: status.resolved,
        issueId,
        remainingStatus: status.status,
        commandOutput: cmdResult.stdout.trim().slice(0, 2000),
        checkedAt,
      };
    } catch (error) {
      return {
        triggered: false,
        resolved: false,
        issueId,
        error: error instanceof Error ? error.message : String(error),
        checkedAt,
      };
    }
  }
}
