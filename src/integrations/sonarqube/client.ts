import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  Issue,
  IssueSeverity,
  IssueType,
  SonarCeTaskStatus,
  SonarReanalysisResult,
} from "../../core/types.js";
import { buildSonarScannerEnv } from "../../core/env.js";
import { runCommand, type CommandResult } from "../../core/process.js";

export function findSonarScannerHome(scannerCommand: string, envPath = process.env.PATH ?? ""): string | undefined {
  const candidates: string[] = [];
  if (path.isAbsolute(scannerCommand) || scannerCommand.includes("\\") || scannerCommand.includes("/")) {
    candidates.push(scannerCommand);
  } else {
    for (const dir of envPath.split(path.delimiter)) {
      if (!dir.trim()) continue;
      candidates.push(path.join(dir.trim(), scannerCommand));
      if (process.platform === "win32" && !scannerCommand.toLowerCase().endsWith(".bat")) {
        candidates.push(path.join(dir.trim(), `${scannerCommand}.bat`));
      }
    }
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return path.resolve(path.dirname(candidate), "..");
    }
  }
  return undefined;
}

/**
 * Resolves SonarScanner CLI to a direct shell-free invocation.
 * On Windows Node 24, spawning `.bat` files with `shell: false` throws EINVAL,
 * so this invokes the bundled/system Java runtime against the scanner CLI JAR directly.
 */
export function resolveSonarScannerInvocation(
  scannerCommand: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } {
  if (process.platform !== "win32") {
    return { command: scannerCommand, args: [...args] };
  }

  const scannerHome = findSonarScannerHome(scannerCommand, env.PATH ?? env.Path ?? "");
  if (!scannerHome) {
    return { command: scannerCommand, args: [...args] };
  }

  const libDir = path.join(scannerHome, "lib");
  if (!existsSync(libDir)) {
    return { command: scannerCommand, args: [...args] };
  }
  const jarFile = readdirSync(libDir).find((name) => /^sonar-scanner-cli-.*\.jar$/i.test(name));
  if (!jarFile) {
    return { command: scannerCommand, args: [...args] };
  }

  const embeddedJava = path.join(scannerHome, "jre", "bin", "java.exe");
  const javaHomeExec = env.JAVA_HOME ? path.join(env.JAVA_HOME, "bin", "java.exe") : undefined;
  const javaExec = existsSync(embeddedJava)
    ? embeddedJava
    : javaHomeExec && existsSync(javaHomeExec)
      ? javaHomeExec
      : "java";

  return {
    command: javaExec,
    args: [
      "-Djava.awt.headless=true",
      "-Djdk.http.auth.tunneling.disabledSchemes=",
      "-cp",
      path.join(libDir, jarFile),
      `-Dscanner.home=${scannerHome}`,
      `-Dproject.home=${path.resolve(cwd)}`,
      "org.sonarsource.scanner.cli.Main",
      ...args,
    ],
  };
}

export interface SonarReportTask {
  projectKey?: string;
  branch?: string;
  pullRequest?: string;
  ceTaskId?: string;
  ceTaskUrl?: string;
}

export function parseSonarReportTask(content: string): SonarReportTask {
  const fields: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return {
    projectKey: fields.projectKey || undefined,
    branch: fields.branch || undefined,
    pullRequest: fields.pullRequest || undefined,
    ceTaskId: fields.ceTaskId || undefined,
    ceTaskUrl: fields.ceTaskUrl || undefined,
  };
}

export interface SonarCeTaskPollResult {
  status: SonarCeTaskStatus;
  ceTaskId: string;
  analysisId?: string;
  componentKey?: string;
  branch?: string;
  pullRequest?: string;
  error?: string;
  attempts: number;
}

export interface SonarPullRequestMetadata {
  key: string;
  branch?: string;
  base?: string;
  commit?: string;
  analysisDate?: string;
}

export interface SonarPullRequestTarget {
  repository: string;
  pullRequestKey: string | number;
  sourceBranch: string;
  baseBranch: string;
  expectedFiles?: readonly string[];
  beforeIssueIds?: readonly string[];
}

export interface SonarQubeClientOptions {
  baseUrl: string;
  token?: string;
  projectKey: string;
  organization?: string;
  scannerCommand?: string;
  fetchImpl?: typeof fetch;
  runCommandImpl?: (command: string, args: readonly string[], cwd: string) => Promise<CommandResult>;
  readFileImpl?: (filePath: string) => Promise<string>;
  sleepImpl?: (ms: number) => Promise<void>;
  pageSize?: number;
  maxPages?: number;
  cePollIntervalMs?: number;
  cePollTimeoutMs?: number;
  ceMaxTransientRetries?: number;
  requestTimeoutMs?: number;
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

interface RawSonarCeTaskResponse {
  task?: {
    id?: string;
    status?: string;
    analysisId?: string;
    componentKey?: string;
    branch?: string;
    pullRequest?: string;
    errorMessage?: string;
  };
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

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function sanitizeSecret(message: string, token?: string): string {
  if (!token) return message;
  return message.split(token).join("[REDACTED]");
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
  private readonly runCommandImpl?: SonarQubeClientOptions["runCommandImpl"];
  private readonly readFileImpl: (filePath: string) => Promise<string>;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly cePollIntervalMs: number;
  private readonly cePollTimeoutMs: number;
  private readonly ceMaxTransientRetries: number;
  private readonly requestTimeoutMs: number;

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
    this.runCommandImpl = options.runCommandImpl;
    this.readFileImpl = options.readFileImpl ?? ((filePath) => readFile(filePath, "utf8"));
    this.sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pageSize = Math.min(Math.max(options.pageSize ?? 100, 1), 500);
    this.maxPages = Math.max(options.maxPages ?? 20, 1);
    this.cePollIntervalMs = Math.max(options.cePollIntervalMs ?? 3_000, 0);
    this.cePollTimeoutMs = Math.max(options.cePollTimeoutMs ?? 120_000, 1);
    this.ceMaxTransientRetries = Math.max(options.ceMaxTransientRetries ?? 3, 0);
    this.requestTimeoutMs = Math.max(options.requestTimeoutMs ?? 30_000, 100);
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

  async fetchIssues(params?: {
    resolved?: boolean;
    types?: readonly IssueType[];
    branch?: string;
    pullRequest?: string;
  }): Promise<Issue[]> {
    if (params?.branch && params?.pullRequest) {
      throw new Error("Specify either branch or pullRequest when querying SonarQube issues, not both.");
    }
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
      if (params?.pullRequest) {
        url.searchParams.set("pullRequest", params.pullRequest);
      } else if (params?.branch) {
        url.searchParams.set("branch", params.branch);
      }
      if (params?.types && params.types.length > 0) {
        url.searchParams.set("types", params.types.join(","));
      }

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      if (!response.ok) {
        const body = sanitizeSecret(await response.text().catch(() => ""), this.token);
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

  async checkIssueStatus(
    issueId: string,
    scope?: string | { branch?: string; pullRequest?: string }
  ): Promise<{ found: boolean; status?: string; resolved: boolean }> {
    const branch = typeof scope === "string" ? scope : scope?.branch;
    const pullRequest = typeof scope === "object" ? scope?.pullRequest : undefined;
    if (branch && pullRequest) {
      throw new Error("Specify either branch or pullRequest when checking issue status, not both.");
    }
    const url = new URL(`${this.baseUrl}/api/issues/search`);
    url.searchParams.set("issues", issueId);
    url.searchParams.set("componentKeys", this.projectKey);
    if (this.organization) {
      url.searchParams.set("organization", this.organization);
    }
    if (pullRequest) {
      url.searchParams.set("pullRequest", pullRequest);
    } else if (branch) {
      url.searchParams.set("branch", branch);
    }

    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      const body = sanitizeSecret(await response.text().catch(() => ""), this.token);
      throw new Error(`SonarQube issue check failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const data = (await response.json()) as RawSonarSearchResponse;
    if (!Array.isArray(data.issues)) {
      throw new Error("SonarQube issue check returned an unexpected payload: missing issues array.");
    }
    const match = data.issues.find((item) => item.key === issueId);
    if (!match) {
      return { found: false, resolved: false };
    }
    const status = match.status ?? "OPEN";
    const resolved = status === "RESOLVED" || status === "CLOSED";
    return { found: true, status, resolved };
  }

  async fetchPullRequestMetadata(pullRequestKey: string): Promise<SonarPullRequestMetadata | undefined> {
    const url = new URL(`${this.baseUrl}/api/project_pull_requests/list`);
    url.searchParams.set("project", this.projectKey);
    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      const body = sanitizeSecret(await response.text().catch(() => ""), this.token);
      throw new Error(`SonarCloud PR list API failed (${response.status}): ${body.slice(0, 300)}`);
    }
    const data = (await response.json()) as {
      pullRequests?: Array<{
        key?: string;
        branch?: string;
        base?: string;
        commit?: { sha?: string };
        analysisDate?: string;
      }>;
    };
    const match = data.pullRequests?.find((pr) => String(pr.key) === String(pullRequestKey));
    if (!match || !match.key) return undefined;
    return {
      key: String(match.key),
      branch: match.branch,
      base: match.base,
      commit: match.commit?.sha,
      analysisDate: match.analysisDate,
    };
  }

  async fetchPullRequestAnalyzedFiles(pullRequestKey: string): Promise<string[]> {
    const files: string[] = [];
    for (let page = 1; page <= this.maxPages; page++) {
      const url = new URL(`${this.baseUrl}/api/components/tree`);
      url.searchParams.set("component", this.projectKey);
      url.searchParams.set("pullRequest", pullRequestKey);
      url.searchParams.set("qualifiers", "FIL");
      url.searchParams.set("ps", String(this.pageSize));
      url.searchParams.set("p", String(page));

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!response.ok) {
        const body = sanitizeSecret(await response.text().catch(() => ""), this.token);
        throw new Error(`SonarCloud PR component tree failed (${response.status}): ${body.slice(0, 300)}`);
      }
      const data = (await response.json()) as {
        paging?: { total?: number };
        components?: Array<{ path?: string; key?: string }>;
      };
      if (!Array.isArray(data.components)) {
        throw new Error("SonarCloud PR component tree returned an invalid payload: missing components array.");
      }
      for (const comp of data.components) {
        if (comp.path) files.push(comp.path.replace(/\\/g, "/"));
      }
      const total = data.paging?.total ?? files.length;
      if (files.length >= total || data.components.length < this.pageSize) break;
    }
    return [...new Set(files)].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Polls a SonarCloud Compute Engine task until it reaches a terminal state.
   * Retries bounded transient network/HTTP errors and never polls indefinitely.
   */
  async pollComputeEngineTask(
    ceTaskId: string,
    options?: { expectedBranch?: string; expectedPullRequest?: string; ceTaskUrl?: string }
  ): Promise<SonarCeTaskPollResult> {
    if (!ceTaskId.trim()) {
      return {
        status: "FAILED",
        ceTaskId,
        error: "Compute Engine task ID is missing.",
        attempts: 0,
      };
    }

    const url = options?.ceTaskUrl?.startsWith(`${this.baseUrl}/`)
      ? options.ceTaskUrl
      : `${this.baseUrl}/api/ce/task?id=${encodeURIComponent(ceTaskId)}`;
    const deadline = Date.now() + this.cePollTimeoutMs;
    let attempts = 0;
    let consecutiveTransientErrors = 0;

    for (;;) {
      attempts++;
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers: this.buildHeaders(),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });

        if (!response.ok) {
          const body = sanitizeSecret(await response.text().catch(() => ""), this.token);
          if (isTransientHttpStatus(response.status) && consecutiveTransientErrors < this.ceMaxTransientRetries) {
            consecutiveTransientErrors++;
          } else {
            return {
              status: "FAILED",
              ceTaskId,
              error: `SonarCloud CE task API failed (${response.status}): ${body.slice(0, 200)}`,
              attempts,
            };
          }
        } else {
          consecutiveTransientErrors = 0;
          const data = (await response.json()) as RawSonarCeTaskResponse;
          const task = data.task;
          if (!task || !task.status) {
            return {
              status: "FAILED",
              ceTaskId,
              error: "SonarCloud CE task API returned an invalid payload: missing task status.",
              attempts,
            };
          }

          const rawStatus = task.status.toUpperCase();
          if (rawStatus === "FAILED" || rawStatus === "CANCELED") {
            return {
              status: rawStatus,
              ceTaskId: task.id ?? ceTaskId,
              analysisId: task.analysisId,
              componentKey: task.componentKey,
              branch: task.branch,
              error: task.errorMessage ?? `Compute Engine task ended with status ${rawStatus}.`,
              attempts,
            };
          }

          if (rawStatus === "SUCCESS") {
            if (task.componentKey && task.componentKey !== this.projectKey) {
              return {
                status: "FAILED",
                ceTaskId: task.id ?? ceTaskId,
                analysisId: task.analysisId,
                componentKey: task.componentKey,
                branch: task.branch,
                pullRequest: task.pullRequest,
                error: `CE task projectKey mismatch: expected "${this.projectKey}", got "${task.componentKey}".`,
                attempts,
              };
            }
            if (options?.expectedPullRequest && task.pullRequest && String(task.pullRequest) !== String(options.expectedPullRequest)) {
              return {
                status: "FAILED",
                ceTaskId: task.id ?? ceTaskId,
                analysisId: task.analysisId,
                componentKey: task.componentKey,
                branch: task.branch,
                pullRequest: task.pullRequest,
                error: `CE task pullRequest mismatch: expected "${options.expectedPullRequest}", got "${task.pullRequest}".`,
                attempts,
              };
            }
            if (options?.expectedBranch && task.branch && task.branch !== options.expectedBranch) {
              return {
                status: "FAILED",
                ceTaskId: task.id ?? ceTaskId,
                analysisId: task.analysisId,
                componentKey: task.componentKey,
                branch: task.branch,
                pullRequest: task.pullRequest,
                error: `CE task branch mismatch: expected "${options.expectedBranch}", got "${task.branch}".`,
                attempts,
              };
            }
            if (!task.analysisId) {
              return {
                status: "FAILED",
                ceTaskId: task.id ?? ceTaskId,
                componentKey: task.componentKey,
                branch: task.branch,
                pullRequest: task.pullRequest,
                error: "Compute Engine task succeeded without returning an analysisId.",
                attempts,
              };
            }
            return {
              status: "SUCCESS",
              ceTaskId: task.id ?? ceTaskId,
              analysisId: task.analysisId,
              componentKey: task.componentKey ?? this.projectKey,
              branch: task.branch ?? options?.expectedBranch,
              pullRequest: task.pullRequest ?? options?.expectedPullRequest,
              attempts,
            };
          }

          if (rawStatus !== "PENDING" && rawStatus !== "IN_PROGRESS") {
            return {
              status: "FAILED",
              ceTaskId: task.id ?? ceTaskId,
              error: `Unexpected Compute Engine task status "${task.status}".`,
              attempts,
            };
          }
        }
      } catch (error) {
        const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.token);
        if (consecutiveTransientErrors < this.ceMaxTransientRetries) {
          consecutiveTransientErrors++;
        } else {
          return {
            status: "FAILED",
            ceTaskId,
            error: `SonarCloud CE task polling error: ${msg}`,
            attempts,
          };
        }
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          status: "TIMEOUT",
          ceTaskId,
          error: `Timed out waiting for SonarCloud CE task "${ceTaskId}" after ${this.cePollTimeoutMs}ms.`,
          attempts,
        };
      }
      if (this.cePollIntervalMs > 0) {
        await this.sleepImpl(Math.min(this.cePollIntervalMs, remainingMs));
      } else {
        await this.sleepImpl(0);
      }
    }
  }

  async triggerReanalysis(
    cwd: string,
    issueId: string,
    branch?: string,
    options?: { beforeIssueIds?: readonly string[] }
  ): Promise<SonarReanalysisResult> {
    const checkedAt = new Date().toISOString();
    const targetBranch = branch?.trim();
    if (!targetBranch) {
      return {
        triggered: false,
        resolved: false,
        issueId,
        projectKey: this.projectKey,
        error: "Branch name is required for race-free branch-scoped SonarCloud verification.",
        checkedAt,
      };
    }

    const args = [
      `-Dsonar.projectKey=${this.projectKey}`,
      `-Dsonar.host.url=${this.baseUrl}`,
    ];
    if (this.organization) {
      args.push(`-Dsonar.organization=${this.organization}`);
    }
    args.push(`-Dsonar.branch.name=${targetBranch}`);

    try {
      const invocation = resolveSonarScannerInvocation(this.scannerCommand, args, cwd);
      const cmdResult = this.runCommandImpl
        ? await this.runCommandImpl(invocation.command, invocation.args, cwd)
        : await runCommand(invocation.command, invocation.args, {
            cwd,
            timeoutMs: 180_000,
            env: buildSonarScannerEnv(process.env, this.token),
          });

      const sanitizedStdout = sanitizeSecret(cmdResult.stdout, this.token).trim().slice(0, 2000);
      const sanitizedOutput = sanitizeSecret(`${cmdResult.stdout}\n${cmdResult.stderr}`, this.token)
        .trim()
        .slice(0, 2000);

      if (cmdResult.exitCode !== 0 || cmdResult.timedOut) {
        return {
          triggered: false,
          resolved: false,
          issueId,
          projectKey: this.projectKey,
          branch: targetBranch,
          commandOutput: sanitizedOutput,
          error: cmdResult.timedOut
            ? "sonar-scanner timed out."
            : `sonar-scanner exited with code ${cmdResult.exitCode}.`,
          checkedAt,
        };
      }

      const reportTaskPath = path.join(cwd, ".scannerwork", "report-task.txt");
      let reportTask: SonarReportTask;
      try {
        reportTask = parseSonarReportTask(await this.readFileImpl(reportTaskPath));
      } catch (error) {
        const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.token);
        return {
          triggered: true,
          resolved: false,
          issueId,
          projectKey: this.projectKey,
          branch: targetBranch,
          commandOutput: sanitizedStdout,
          error: `Unable to read SonarScanner report-task.txt for CE task polling: ${msg}`,
          checkedAt,
        };
      }

      if (reportTask.projectKey && reportTask.projectKey !== this.projectKey) {
        return {
          triggered: true,
          resolved: false,
          issueId,
          projectKey: reportTask.projectKey,
          branch: targetBranch,
          commandOutput: sanitizedStdout,
          error: `report-task.txt projectKey mismatch: expected "${this.projectKey}", got "${reportTask.projectKey}".`,
          checkedAt,
        };
      }
      if (!reportTask.ceTaskId) {
        return {
          triggered: true,
          resolved: false,
          issueId,
          projectKey: this.projectKey,
          branch: targetBranch,
          commandOutput: sanitizedStdout,
          error: "report-task.txt did not contain a ceTaskId.",
          checkedAt,
        };
      }

      const ceResult = await this.pollComputeEngineTask(reportTask.ceTaskId, {
        expectedBranch: targetBranch,
        ceTaskUrl: reportTask.ceTaskUrl,
      });

      if (ceResult.status !== "SUCCESS" || !ceResult.analysisId) {
        return {
          triggered: true,
          resolved: false,
          issueId,
          projectKey: ceResult.componentKey ?? this.projectKey,
          branch: ceResult.branch ?? targetBranch,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: ceResult.status,
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: ceResult.error ?? `Compute Engine task did not succeed (status: ${ceResult.status}).`,
          checkedAt,
        };
      }

      // Query branch-scoped open issues and target issue status after CE SUCCESS.
      const openIssues = await this.fetchIssues({ resolved: false, branch: targetBranch });
      const afterIssueIds = openIssues.map((i) => i.id);
      const stillOpen = openIssues.find((i) => i.id === issueId);
      const targetCheck = await this.checkIssueStatus(issueId, targetBranch);

      const resolved =
        !stillOpen && (!targetCheck.found || targetCheck.resolved);
      const remainingStatus = stillOpen
        ? (stillOpen.status ?? "OPEN")
        : targetCheck.found
          ? targetCheck.status
          : "RESOLVED_NOT_PRESENT";

      const beforeSet = options?.beforeIssueIds ? new Set(options.beforeIssueIds) : undefined;
      const introducedIssueIds = beforeSet
        ? afterIssueIds.filter((id) => !beforeSet.has(id))
        : undefined;

      return {
        triggered: true,
        resolved,
        issueId,
        projectKey: ceResult.componentKey ?? this.projectKey,
        branch: ceResult.branch ?? targetBranch,
        analysisScope: "branch",
        ceTaskId: ceResult.ceTaskId,
        ceTaskStatus: "SUCCESS",
        analysisId: ceResult.analysisId,
        remainingStatus,
        commandOutput: sanitizedStdout,
        checkedAt,
        afterIssueIds,
        ...(introducedIssueIds ? { introducedIssueIds } : {}),
      };
    } catch (error) {
      return {
        triggered: false,
        resolved: false,
        issueId,
        projectKey: this.projectKey,
        branch: targetBranch,
        analysisScope: "branch",
        error: sanitizeSecret(error instanceof Error ? error.message : String(error), this.token),
        checkedAt,
      };
    }
  }

  /**
   * Executes PR-scoped SonarCloud analysis using sonar.pullrequest.{key,branch,base},
   * waits for CE SUCCESS + analysisId, verifies PR metadata and analyzed files on SonarCloud,
   * and fails closed if any identity check, file check, or issue query fails.
   * Never falls back to branch analysis or another PR.
   */
  async triggerPullRequestReanalysis(
    cwd: string,
    issueId: string,
    target: SonarPullRequestTarget
  ): Promise<SonarReanalysisResult> {
    const checkedAt = new Date().toISOString();
    const prKey = String(target.pullRequestKey ?? "").trim();
    const sourceBranch = target.sourceBranch?.trim();
    const baseBranch = target.baseBranch?.trim();
    const repository = target.repository?.trim();

    if (!/^[1-9]\d*$/.test(prKey)) {
      return {
        triggered: false,
        resolved: false,
        issueId,
        projectKey: this.projectKey,
        analysisScope: "pull_request",
        repository,
        error: `Invalid pull request key "${prKey}". Expected a positive integer PR number.`,
        checkedAt,
      };
    }
    if (!repository || !sourceBranch || !baseBranch) {
      return {
        triggered: false,
        resolved: false,
        issueId,
        projectKey: this.projectKey,
        analysisScope: "pull_request",
        repository,
        pullRequestKey: prKey,
        error: "PR-scoped SonarCloud verification requires repository, sourceBranch, and baseBranch.",
        checkedAt,
      };
    }

    const args = [
      `-Dsonar.projectKey=${this.projectKey}`,
      `-Dsonar.host.url=${this.baseUrl}`,
      `-Dsonar.pullrequest.key=${prKey}`,
      `-Dsonar.pullrequest.branch=${sourceBranch}`,
      `-Dsonar.pullrequest.base=${baseBranch}`,
    ];
    if (this.organization) {
      args.push(`-Dsonar.organization=${this.organization}`);
    }

    const baseMeta = {
      issueId,
      projectKey: this.projectKey,
      branch: sourceBranch,
      analysisScope: "pull_request" as const,
      repository,
      pullRequestKey: prKey,
      pullRequestBranch: sourceBranch,
      pullRequestBase: baseBranch,
    };

    try {
      const invocation = resolveSonarScannerInvocation(this.scannerCommand, args, cwd);
      const cmdResult = this.runCommandImpl
        ? await this.runCommandImpl(invocation.command, invocation.args, cwd)
        : await runCommand(invocation.command, invocation.args, {
            cwd,
            timeoutMs: 180_000,
            env: buildSonarScannerEnv(process.env, this.token),
          });

      const sanitizedStdout = sanitizeSecret(cmdResult.stdout, this.token).trim().slice(0, 2000);
      const sanitizedOutput = sanitizeSecret(`${cmdResult.stdout}\n${cmdResult.stderr}`, this.token)
        .trim()
        .slice(0, 2000);

      if (cmdResult.exitCode !== 0 || cmdResult.timedOut) {
        return {
          triggered: false,
          resolved: false,
          ...baseMeta,
          commandOutput: sanitizedOutput,
          error: cmdResult.timedOut
            ? "sonar-scanner timed out during PR analysis."
            : `sonar-scanner exited with code ${cmdResult.exitCode} during PR analysis.`,
          checkedAt,
        };
      }

      const reportTaskPath = path.join(cwd, ".scannerwork", "report-task.txt");
      let reportTask: SonarReportTask;
      try {
        reportTask = parseSonarReportTask(await this.readFileImpl(reportTaskPath));
      } catch (error) {
        const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.token);
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          commandOutput: sanitizedStdout,
          error: `Unable to read SonarScanner report-task.txt for PR CE polling: ${msg}`,
          checkedAt,
        };
      }

      if (reportTask.projectKey && reportTask.projectKey !== this.projectKey) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          projectKey: reportTask.projectKey,
          commandOutput: sanitizedStdout,
          error: `report-task.txt projectKey mismatch: expected "${this.projectKey}", got "${reportTask.projectKey}".`,
          checkedAt,
        };
      }
      if (reportTask.pullRequest && String(reportTask.pullRequest) !== prKey) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          pullRequestKey: String(reportTask.pullRequest),
          commandOutput: sanitizedStdout,
          error: `report-task.txt pullRequest mismatch: expected "${prKey}", got "${reportTask.pullRequest}".`,
          checkedAt,
        };
      }
      if (!reportTask.ceTaskId) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          commandOutput: sanitizedStdout,
          error: "report-task.txt did not contain a ceTaskId for PR analysis.",
          checkedAt,
        };
      }

      const ceResult = await this.pollComputeEngineTask(reportTask.ceTaskId, {
        expectedPullRequest: prKey,
        expectedBranch: sourceBranch,
        ceTaskUrl: reportTask.ceTaskUrl,
      });

      if (ceResult.status !== "SUCCESS" || !ceResult.analysisId) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          projectKey: ceResult.componentKey ?? this.projectKey,
          branch: ceResult.branch ?? sourceBranch,
          pullRequestKey: ceResult.pullRequest ?? prKey,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: ceResult.status,
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: ceResult.error ?? `PR Compute Engine task did not succeed (status: ${ceResult.status}).`,
          checkedAt,
        };
      }

      // Verify SonarCloud actually registered this exact PR with matching source and base branches.
      const prMeta = await this.fetchPullRequestMetadata(prKey);
      if (!prMeta) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: "SUCCESS",
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: `PR #${prKey} was not found in SonarCloud project pull requests after CE SUCCESS.`,
          checkedAt,
        };
      }
      if (prMeta.branch !== sourceBranch) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          pullRequestBranch: prMeta.branch,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: "SUCCESS",
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: `SonarCloud PR source branch mismatch: expected "${sourceBranch}", got "${prMeta.branch ?? "missing"}".`,
          checkedAt,
        };
      }
      if (prMeta.base !== baseBranch) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          pullRequestBase: prMeta.base,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: "SUCCESS",
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: `SonarCloud PR target branch mismatch: expected "${baseBranch}", got "${prMeta.base ?? "missing"}".`,
          checkedAt,
        };
      }

      // Confirm SonarCloud actually analyzed the PR file(s) so an empty 200 issue list cannot fake success.
      const analyzedFiles = await this.fetchPullRequestAnalyzedFiles(prKey);
      if (analyzedFiles.length === 0) {
        return {
          triggered: true,
          resolved: false,
          ...baseMeta,
          analyzedFiles,
          ceTaskId: ceResult.ceTaskId,
          ceTaskStatus: "SUCCESS",
          analysisId: ceResult.analysisId,
          commandOutput: sanitizedStdout,
          error: `SonarCloud PR #${prKey} analyzed 0 files; cannot accept empty issue list as proof of repair.`,
          checkedAt,
        };
      }

      if (target.expectedFiles && target.expectedFiles.length > 0) {
        const analyzedSet = new Set(analyzedFiles);
        const missingFiles = target.expectedFiles
          .map((f) => f.replace(/\\/g, "/"))
          .filter((f) => !analyzedSet.has(f));
        if (missingFiles.length > 0) {
          return {
            triggered: true,
            resolved: false,
            ...baseMeta,
            analyzedFiles,
            ceTaskId: ceResult.ceTaskId,
            ceTaskStatus: "SUCCESS",
            analysisId: ceResult.analysisId,
            commandOutput: sanitizedStdout,
            error: `SonarCloud PR #${prKey} did not analyze expected repaired file(s): ${missingFiles.join(", ")}.`,
            checkedAt,
          };
        }
      }

      const openIssues = await this.fetchIssues({ resolved: false, pullRequest: prKey });
      const afterIssueIds = openIssues.map((i) => i.id);
      const stillOpen = openIssues.find((i) => i.id === issueId);
      const targetCheck = await this.checkIssueStatus(issueId, { pullRequest: prKey });

      const resolved = !stillOpen && (!targetCheck.found || targetCheck.resolved);
      const remainingStatus = stillOpen
        ? (stillOpen.status ?? "OPEN")
        : targetCheck.found
          ? targetCheck.status
          : "RESOLVED_NOT_PRESENT_IN_PR";

      const beforeSet = target.beforeIssueIds ? new Set(target.beforeIssueIds) : undefined;
      const introducedIssueIds = beforeSet
        ? afterIssueIds.filter((id) => !beforeSet.has(id))
        : undefined;

      return {
        triggered: true,
        resolved,
        ...baseMeta,
        analyzedFiles,
        ceTaskId: ceResult.ceTaskId,
        ceTaskStatus: "SUCCESS",
        analysisId: ceResult.analysisId,
        remainingStatus,
        commandOutput: sanitizedStdout,
        checkedAt,
        afterIssueIds,
        ...(introducedIssueIds ? { introducedIssueIds } : {}),
      };
    } catch (error) {
      return {
        triggered: false,
        resolved: false,
        ...baseMeta,
        error: sanitizeSecret(error instanceof Error ? error.message : String(error), this.token),
        checkedAt,
      };
    }
  }
}
