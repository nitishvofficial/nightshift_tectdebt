import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  OmegaRuntime,
  ToolRegistry,
  approvalStep,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowRunCheckpoint,
  workflowRunEvidence,
  workflowToMermaid,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import { createFixPlan } from "../../agents/planner.js";
import {
  createUnavailableSonarReanalysis,
  evaluateVerifiedFixChain,
  persistVerifiedFixChain,
  runRepositoryTests,
  verifyGitDiff,
} from "../../agents/quality-guardian.js";
import { AuditLogger, sanitizeId } from "../../core/audit.js";
import { buildGitPushEnv } from "../../core/env.js";
import { withRepoLock } from "../../core/persistence.js";
import { PerRunWorkflowStore } from "../../core/run-store.js";
import { analyzeIssues } from "../../core/risk-engine.js";
import type { SonarVerificationMode } from "../../core/config.js";
import type {
  FixPlan,
  GitDiffInspection,
  Issue,
  PullRequestResult,
  RiskAnalysisResult,
  RiskAssessment,
  SonarReanalysisResult,
  TestExecutionResult,
  TirionExecutionResult,
  VerifiedFixChain,
} from "../../core/types.js";
import { writeMorningReport, type MorningReportData } from "../../reports/morning-report.js";
import { captureGitBaseline, commitBranchChanges, pushIsolatedBranch } from "../github/git.js";
import {
  createOrFindProvisionalPullRequest,
  createOrFindPullRequest,
  finalizeProvisionalPullRequest,
} from "../github/pull-request.js";
import { SonarQubeClient } from "../sonarqube/client.js";
import { TirionWorker } from "../tirion/worker.js";

export interface MaintenanceDependencies {
  scanIssues: (repoPath: string) => Promise<Issue[]>;
  captureBaseline?: (repoPath: string) => Promise<{ branch: string; commit: string; clean: boolean }>;
  runTirion: (repoPath: string, issue: Issue, plan: FixPlan) => Promise<TirionExecutionResult>;
  runTests: (repoPath: string) => Promise<TestExecutionResult>;
  runBuild?: (repoPath: string) => Promise<TestExecutionResult>;
  inspectDiff: (repoPath: string, baseBranch: string, allowedFiles: readonly string[]) => Promise<GitDiffInspection>;
  reanalyzeSonar: (repoPath: string, issueId: string, branch?: string) => Promise<SonarReanalysisResult>;
  reanalyzeSonarPullRequest?: (
    repoPath: string,
    issueId: string,
    target: {
      pullRequestKey: string | number;
      sourceBranch: string;
      baseBranch: string;
      expectedFiles?: readonly string[];
      beforeIssueIds?: readonly string[];
    }
  ) => Promise<SonarReanalysisResult>;
  createProvisionalPullRequest?: (
    branch: string,
    baseBranch: string,
    issueId: string,
    plan: FixPlan,
    checks: {
      tirionSucceeded: boolean;
      gitDiffValid: boolean;
      testsPassed: boolean;
      buildPassed: boolean;
      requiresApproval: boolean;
    }
  ) => Promise<PullRequestResult>;
  finalizePullRequest?: (
    prNumber: number,
    branch: string,
    baseBranch: string,
    chain: VerifiedFixChain
  ) => Promise<PullRequestResult>;
  persistEvidence?: (directory: string, chain: VerifiedFixChain) => Promise<string>;
  commitChanges: (
    repoPath: string,
    branch: string,
    message: string,
    files: readonly string[],
    baseBranch: string,
    allowedFiles?: readonly string[]
  ) => Promise<{ committed: boolean; commitSha?: string; reason?: string }>;
  pushBranch?: (
    repoPath: string,
    branch: string,
    baseBranch: string
  ) => Promise<{ pushed: boolean; branch: string; remote: string }>;
  createPullRequest: (
    branch: string,
    baseBranch: string,
    plan: FixPlan,
    chain: VerifiedFixChain
  ) => Promise<PullRequestResult>;
}

export interface MaintenanceRunContext {
  runId: string;
  repoPath: string;
  baseBranch: string;
  runsDir: string;
  reportsDir: string;
  minConfidence?: number;
  maxSeverityRank?: number;
  allowedRules?: readonly string[];
  requireApprovalForHighRisk?: boolean;
  approved?: boolean;
  /** Explicit SonarCloud verification mode ("branch" or "pull_request"). Never silently switches. */
  verificationMode?: SonarVerificationMode;
  /** Optional candidate ID to execute exclusively (still must pass deterministic risk selection). */
  targetIssueId?: string;
  /** Optional pre-scanned issues supplied by a campaign orchestrator to avoid duplicate API scans. */
  preScannedIssues?: Issue[];
  /** Internal flag set by campaign orchestration when it already holds the repo lock. */
  lockHeld?: boolean;
  /** Optional hook invoked after a stage completes (used to simulate crash/interruption in recovery tests). */
  afterStageHook?: (stage: string) => Promise<void> | void;
}

export interface MaintenanceExecutionResult {
  runId: string;
  record: WorkflowRunRecord;
  runOutput: AgentWorkflowRunOutput;
  reportPaths: { markdownPath: string; jsonPath: string };
  report: MorningReportData;
  mermaid: string;
  storePath: string;
  auditPath: string;
}

function toJson<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function createTechDebtWorkflow(tools: {
  scanRepo: ReturnType<typeof tool>;
  analyzeDebt: ReturnType<typeof tool>;
  selectIssues: ReturnType<typeof tool>;
  planFix: ReturnType<typeof tool>;
  executeTirion: ReturnType<typeof tool>;
  runTests: ReturnType<typeof tool>;
  inspectDiff: ReturnType<typeof tool>;
  reanalyzeSonar: ReturnType<typeof tool>;
  verifyResult: ReturnType<typeof tool>;
  generateReport: ReturnType<typeof tool>;
}): AgentWorkflow {
  const defined = defineWorkflow({
    id: "techdebt-maintenance",
    name: "TechDebt Autonomous Maintenance Workflow",
    description: "11-stage durable maintenance workflow backed by Omega Core checkpoints.",
    steps: [
      inputStep("input", { label: "Input" }),
      toolStep("scan_repository", tools.scanRepo, { label: "1. Scan Repository" }),
      toolStep("analyze_debt", tools.analyzeDebt, { label: "2. Analyze Technical Debt" }),
      toolStep("select_issues", tools.selectIssues, { label: "3. Select Eligible Issues" }),
      toolStep("plan_fix", tools.planFix, { label: "4. Plan Fix" }),
      approvalStep("approval_gate", {
        label: "5. Approval Gate",
        approvalId: "techdebt-high-risk-approval",
        reason: "Human approval required before applying non-low-risk changes.",
        required: true,
      }),
      toolStep("execute_tirion", tools.executeTirion, { label: "6. Execute Tirion Worker" }),
      toolStep("run_tests", tools.runTests, { label: "7. Run Tests" }),
      toolStep("inspect_diff", tools.inspectDiff, { label: "8. Inspect Git Diff" }),
      toolStep("reanalyze_sonar", tools.reanalyzeSonar, { label: "9. SonarQube Reanalysis" }),
      toolStep("verify_result", tools.verifyResult, { label: "10. Verify Fix Chain & PR" }),
      toolStep("generate_report", tools.generateReport, { label: "11. Generate Morning Report" }),
      outputStep("output", { label: "Output" }),
    ],
    edges: [
      workflowEdge("input", "scan_repository"),
      workflowEdge("scan_repository", "analyze_debt"),
      workflowEdge("analyze_debt", "select_issues"),
      workflowEdge("select_issues", "plan_fix"),
      workflowEdge("plan_fix", "approval_gate", {
        kind: "branch",
        label: "requiresApproval",
        condition: { path: "output.content.requiresApproval", equals: true },
      }),
      workflowEdge("plan_fix", "execute_tirion", {
        kind: "branch",
        label: "lowRiskAuto",
        condition: { path: "output.content.requiresApproval", equals: false },
      }),
      workflowEdge("plan_fix", "generate_report", {
        kind: "fallback",
        label: "noEligibleIssue",
      }),
      workflowEdge("approval_gate", "execute_tirion", {
        kind: "next",
        label: "approved",
      }),
      workflowEdge("execute_tirion", "run_tests"),
      workflowEdge("run_tests", "inspect_diff"),
      workflowEdge("inspect_diff", "reanalyze_sonar"),
      workflowEdge("reanalyze_sonar", "verify_result"),
      workflowEdge("verify_result", "generate_report"),
      workflowEdge("generate_report", "output"),
    ],
  });

  return defined.workflow;
}

export function buildDefaultDependencies(options: {
  sonarClient?: SonarQubeClient;
  tirionCommand: string;
  tirionTimeoutMs: number;
  testCommand: string;
  testTimeoutMs: number;
  buildCommand?: string;
  buildTimeoutMs?: number;
  sonarVerificationMode?: SonarVerificationMode;
  githubToken?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubApiUrl?: string;
}): MaintenanceDependencies {
  const tirion = new TirionWorker({
    command: options.tirionCommand,
    timeoutMs: options.tirionTimeoutMs,
  });

  return {
    scanIssues: async () => {
      if (!options.sonarClient) {
        throw new Error(
          "SonarQube client is not configured. Set SONARQUBE_PROJECT_KEY (and SONARQUBE_TOKEN if private)."
        );
      }
      return options.sonarClient.fetchIssues({ resolved: false });
    },
    captureBaseline: async (repoPath) => captureGitBaseline(repoPath),
    runTirion: async (repoPath, issue, plan) => tirion.execute(repoPath, issue, plan),
    runTests: async (repoPath) =>
      runRepositoryTests(repoPath, options.testCommand, options.testTimeoutMs),
    runBuild: async (repoPath) =>
      runRepositoryTests(
        repoPath,
        options.buildCommand ?? "npm run build",
        options.buildTimeoutMs ?? options.testTimeoutMs
      ),
    inspectDiff: async (repoPath, baseBranch, allowedFiles) =>
      verifyGitDiff(repoPath, baseBranch, allowedFiles),
    reanalyzeSonar: async (repoPath, issueId, branch) => {
      if (!options.sonarClient) {
        return createUnavailableSonarReanalysis(
          issueId,
          "SonarQube client is not configured; reanalysis skipped."
        );
      }
      return options.sonarClient.triggerReanalysis(repoPath, issueId, branch);
    },
    reanalyzeSonarPullRequest: async (repoPath, issueId, target) => {
      if (!options.sonarClient) {
        return createUnavailableSonarReanalysis(
          issueId,
          "SonarQube client is not configured; PR-scoped reanalysis skipped."
        );
      }
      if (!options.githubOwner || !options.githubRepo) {
        return createUnavailableSonarReanalysis(
          issueId,
          "GITHUB_OWNER/GITHUB_REPO not configured; PR-scoped reanalysis cannot proceed."
        );
      }
      return options.sonarClient.triggerPullRequestReanalysis(repoPath, issueId, {
        repository: `${options.githubOwner}/${options.githubRepo}`,
        ...target,
      });
    },
    createProvisionalPullRequest: async (branch, baseBranch, issueId, plan, checks) => {
      if (!options.githubOwner || !options.githubRepo) {
        return {
          created: false,
          skipped: true,
          reason: "GITHUB_OWNER/GITHUB_REPO not configured; provisional PR skipped.",
          branch,
          baseBranch,
          autoMerge: false,
          provisional: true,
          draft: true,
          verificationState: "PROVISIONAL",
        };
      }
      return createOrFindProvisionalPullRequest({
        apiUrl: options.githubApiUrl,
        token: options.githubToken,
        owner: options.githubOwner,
        repo: options.githubRepo,
        branch,
        baseBranch,
        issueId,
        plan,
        ...checks,
      });
    },
    finalizePullRequest: async (prNumber, branch, baseBranch, chain) => {
      if (!options.githubOwner || !options.githubRepo || !options.githubToken) {
        throw new Error("GITHUB_OWNER, GITHUB_REPO, and GITHUB_TOKEN are required to finalize a provisional PR.");
      }
      return finalizeProvisionalPullRequest({
        apiUrl: options.githubApiUrl,
        token: options.githubToken,
        owner: options.githubOwner,
        repo: options.githubRepo,
        prNumber,
        branch,
        baseBranch,
        chain,
      });
    },
    persistEvidence: async (directory, chain) => persistVerifiedFixChain(directory, chain),
    commitChanges: async (repoPath, branch, message, files, baseBranch, allowedFiles) =>
      commitBranchChanges(repoPath, branch, message, files, baseBranch, allowedFiles),
    pushBranch:
      options.githubToken && options.githubOwner && options.githubRepo
        ? async (repoPath, branch, baseBranch) =>
            pushIsolatedBranch(repoPath, branch, baseBranch, "origin", {
              env: buildGitPushEnv(process.env, options.githubToken),
              redactSecrets: options.githubToken ? [options.githubToken] : undefined,
            })
        : undefined,
    createPullRequest: async (branch, baseBranch, plan, chain) => {
      if (!options.githubOwner || !options.githubRepo) {
        return {
          created: false,
          skipped: true,
          reason: "GITHUB_OWNER/GITHUB_REPO not configured; PR creation skipped.",
          branch,
          baseBranch,
          autoMerge: false,
        };
      }
      return createOrFindPullRequest({
        apiUrl: options.githubApiUrl,
        token: options.githubToken,
        owner: options.githubOwner,
        repo: options.githubRepo,
        branch,
        baseBranch,
        plan,
        chain,
      });
    },
  };
}

interface StageArtifacts {
  issues: Issue[];
  analysis?: RiskAnalysisResult;
  selectedIssue?: Issue;
  selectedAssessment?: RiskAssessment;
  fixPlan?: FixPlan;
  baseline?: VerifiedFixChain["baseline"];
  workerIdentity?: VerifiedFixChain["workerIdentity"];
  tirionExecution?: TirionExecutionResult;
  testResult?: TestExecutionResult;
  buildResult?: TestExecutionResult;
  gitDiff?: GitDiffInspection;
  sonarReanalysis?: SonarReanalysisResult;
  sonarEvidence?: VerifiedFixChain["sonarEvidence"];
  provisionalPr?: PullRequestResult;
  verifiedChain?: VerifiedFixChain;
  evidencePath?: string;
  interruptedOrFailed: Array<{ stage: string; reason: string }>;
  report?: MorningReportData;
  reportPaths?: { markdownPath: string; jsonPath: string };
}

function buildOmegaTools(
  ctx: MaintenanceRunContext,
  deps: MaintenanceDependencies,
  audit: AuditLogger,
  artifacts: StageArtifacts
) {
  const hook = async (stage: string) => {
    if (ctx.afterStageHook) {
      await ctx.afterStageHook(stage);
    }
  };

  const scanRepo = tool({
    name: "scan_repository",
    description: "Fetch technical debt issues from SonarQube Cloud for the target repository.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "scan_repository", action: "scan", status: "started" });
      const issues = ctx.preScannedIssues ?? (await deps.scanIssues(ctx.repoPath));
      artifacts.issues = issues;
      await audit.log({
        runId: ctx.runId,
        stage: "scan_repository",
        action: "scan",
        status: "succeeded",
        detail: { issueCount: issues.length },
      });
      await hook("scan_repository");
      return toJson({ issueCount: issues.length, issues });
    },
  });

  const analyzeDebt = tool({
    name: "analyze_debt",
    description: "Classify discovered issues by risk, severity, type, and confidence.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "analyze_debt", action: "analyze", status: "started" });
      const analysis = analyzeIssues(artifacts.issues, {
        minConfidence: ctx.minConfidence,
        maxSeverityRank: ctx.maxSeverityRank,
        allowedRules: ctx.allowedRules,
      });
      artifacts.analysis = analysis;
      await audit.log({
        runId: ctx.runId,
        stage: "analyze_debt",
        action: "analyze",
        status: "succeeded",
        detail: { selected: analysis.selected.length, rejected: analysis.rejected.length },
      });
      await hook("analyze_debt");
      return toJson({
        discovered: artifacts.issues.length,
        selectedCount: analysis.selected.length,
        rejectedCount: analysis.rejected.length,
        analysis,
      });
    },
  });

  const selectIssues = tool({
    name: "select_issues",
    description: "Select the highest-confidence low-risk eligible code smell for remediation.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "select_issues", action: "select", status: "started" });
      const analysis = artifacts.analysis ?? analyzeIssues(artifacts.issues);
      artifacts.analysis = analysis;

      const candidate = ctx.targetIssueId
        ? analysis.selected.find((item) => item.id === ctx.targetIssueId)
        : analysis.selected[0];
      if (!candidate) {
        const reason = ctx.targetIssueId
          ? `Requested issue "${ctx.targetIssueId}" is not eligible under deterministic risk policy.`
          : "No eligible low-risk issues found.";
        await audit.log({
          runId: ctx.runId,
          stage: "select_issues",
          action: "select",
          status: "skipped",
          detail: { reason },
        });
        await hook("select_issues");
        return toJson({ selected: false, reason });
      }

      const assessment = analysis.assessments.find((a) => a.issue.id === candidate.id)!;
      artifacts.selectedIssue = candidate;
      artifacts.selectedAssessment = assessment;

      await audit.log({
        runId: ctx.runId,
        stage: "select_issues",
        action: "select",
        status: "succeeded",
        detail: { issueId: candidate.id, rule: candidate.rule ?? null },
      });
      await hook("select_issues");
      return toJson({ selected: true, issue: candidate, assessment });
    },
  });

  const planFix = tool({
    name: "plan_fix",
    description: "Create a constrained, minimal fix plan for the selected issue.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "plan_fix", action: "plan", status: "started" });
      if (!artifacts.selectedIssue || !artifacts.selectedAssessment) {
        await audit.log({
          runId: ctx.runId,
          stage: "plan_fix",
          action: "plan",
          status: "skipped",
          detail: { reason: "No selected issue to plan." },
        });
        return toJson({ planned: false, hasPlan: false });
      }

      const plan = createFixPlan(artifacts.selectedIssue, artifacts.selectedAssessment);
      artifacts.fixPlan = plan;

      const requiresApproval = Boolean(ctx.requireApprovalForHighRisk && plan.requiresApproval && !ctx.approved);
      await audit.log({
        runId: ctx.runId,
        stage: "plan_fix",
        action: "plan",
        status: "succeeded",
        detail: { issueId: plan.issueId, requiresApproval },
      });
      await hook("plan_fix");
      return toJson({ planned: true, hasPlan: true, requiresApproval, plan });
    },
  });

  const executeTirion = tool({
    name: "execute_tirion",
    description: "Capture pre-fix baseline and execute the planned fix via the Tirion CLI on an isolated Git branch.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "execute_tirion", action: "capture_baseline", status: "started" });
      if (!artifacts.selectedIssue || !artifacts.fixPlan) {
        throw new Error("Cannot execute Tirion without a selected issue and fix plan.");
      }

      const gitBaseline = deps.captureBaseline
        ? await deps.captureBaseline(ctx.repoPath)
        : await captureGitBaseline(ctx.repoPath);
      const baselineTestResult = await deps.runTests(ctx.repoPath);
      const baselineBuildResult = deps.runBuild ? await deps.runBuild(ctx.repoPath) : undefined;
      const baseline: NonNullable<VerifiedFixChain["baseline"]> = {
        ...gitBaseline,
        testResult: baselineTestResult,
        ...(baselineBuildResult ? { buildResult: baselineBuildResult } : {}),
      };
      artifacts.baseline = baseline;

      const baselineFailures: string[] = [];
      if (!baseline.clean) baselineFailures.push("working tree is not clean");
      if (!baselineTestResult.passed) baselineFailures.push("baseline tests failed");
      if (baselineBuildResult && !baselineBuildResult.passed) baselineFailures.push("baseline build failed");

      await audit.log({
        runId: ctx.runId,
        stage: "execute_tirion",
        action: "capture_baseline",
        status: baselineFailures.length === 0 ? "succeeded" : "failed",
        detail: {
          branch: baseline.branch,
          commit: baseline.commit,
          clean: baseline.clean,
          baselineTestsPassed: baselineTestResult.passed,
          baselineBuildPassed: baselineBuildResult?.passed ?? null,
          failures: baselineFailures,
        },
      });

      if (baselineFailures.length > 0) {
        const reason = `Baseline check failed before Tirion execution: ${baselineFailures.join("; ")}.`;
        artifacts.interruptedOrFailed.push({ stage: "execute_tirion", reason });
        await audit.log({
          runId: ctx.runId,
          stage: "execute_tirion",
          action: "execute",
          status: "skipped",
          detail: { reason },
        });
        await hook("execute_tirion");
        return toJson({ skipped: true, reason, baseline });
      }

      await audit.log({ runId: ctx.runId, stage: "execute_tirion", action: "execute", status: "started" });
      const result = await deps.runTirion(ctx.repoPath, artifacts.selectedIssue, artifacts.fixPlan);
      artifacts.tirionExecution = result;
      artifacts.workerIdentity = { command: result.command };
      const workerOk = result.exitCode === 0 && !result.timedOut;
      if (!workerOk) {
        artifacts.interruptedOrFailed.push({
          stage: "execute_tirion",
          reason: result.timedOut
            ? "Tirion worker timed out."
            : `Tirion worker exited with code ${result.exitCode}.`,
        });
      }
      await audit.log({
        runId: ctx.runId,
        stage: "execute_tirion",
        action: "execute",
        status: workerOk ? "succeeded" : "failed",
        detail: {
          branch: result.branch,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          changedFiles: result.changedFiles,
        },
      });
      await hook("execute_tirion");
      return toJson({
        ...result,
        tirionExecution: result,
        baseline,
        workerIdentity: artifacts.workerIdentity,
      });
    },
  });

  const runTests = tool({
    name: "run_tests",
    description: "Run the target repository post-fix test suite and TypeScript build.",
    inputSchema: {},
    execute: async () => {
      if (!artifacts.tirionExecution) {
        const reason = "Skipped post-fix tests and build because Tirion was not executed.";
        await audit.log({
          runId: ctx.runId,
          stage: "run_tests",
          action: "test",
          status: "skipped",
          detail: { reason },
        });
        await hook("run_tests");
        return toJson({ skipped: true, reason });
      }

      await audit.log({ runId: ctx.runId, stage: "run_tests", action: "test", status: "started" });
      const testResult = await deps.runTests(ctx.repoPath);
      const buildResult = deps.runBuild ? await deps.runBuild(ctx.repoPath) : undefined;
      artifacts.testResult = testResult;
      artifacts.buildResult = buildResult;

      const testsOk = testResult.passed;
      const buildOk = buildResult ? buildResult.passed : false;
      if (!testsOk) {
        artifacts.interruptedOrFailed.push({
          stage: "run_tests",
          reason: testResult.timedOut
            ? "Post-fix tests timed out."
            : `Post-fix tests failed (exit code ${testResult.exitCode}).`,
        });
      }
      if (buildResult && !buildResult.passed) {
        artifacts.interruptedOrFailed.push({
          stage: "run_tests",
          reason: buildResult.timedOut
            ? "Post-fix TypeScript build timed out."
            : `Post-fix TypeScript build failed (exit code ${buildResult.exitCode}).`,
        });
      }

      await audit.log({
        runId: ctx.runId,
        stage: "run_tests",
        action: "test",
        status: testsOk && buildOk ? "succeeded" : "failed",
        detail: {
          passed: testsOk,
          exitCode: testResult.exitCode,
          durationMs: testResult.durationMs,
          buildPassed: buildResult?.passed ?? null,
          buildExitCode: buildResult?.exitCode ?? null,
        },
      });
      await hook("run_tests");
      return toJson({
        ...testResult,
        testResult,
        ...(buildResult ? { buildResult } : {}),
      });
    },
  });

  const inspectDiff = tool({
    name: "inspect_diff",
    description: "Inspect Git diff against base branch and reject unexpected file modifications.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "inspect_diff", action: "inspect", status: "started" });
      const allowedFiles = artifacts.fixPlan?.allowedFiles ?? [];
      const diff = await deps.inspectDiff(ctx.repoPath, ctx.baseBranch, allowedFiles);
      artifacts.gitDiff = diff;
      await audit.log({
        runId: ctx.runId,
        stage: "inspect_diff",
        action: "inspect",
        status: diff.valid ? "succeeded" : "failed",
        detail: {
          valid: diff.valid,
          changedFiles: diff.changedFiles,
          unexpectedFiles: diff.unexpectedFiles,
        },
      });
      await hook("inspect_diff");
      return toJson(diff);
    },
  });

  const reanalyzeSonar = tool({
    name: "reanalyze_sonar",
    description: "Run explicit branch-scoped or PR-scoped SonarQube reanalysis to verify the issue is resolved.",
    inputSchema: {},
    execute: async () => {
      const mode: SonarVerificationMode = ctx.verificationMode ?? "branch";
      await audit.log({
        runId: ctx.runId,
        stage: "reanalyze_sonar",
        action: "reanalyze",
        status: "started",
        detail: { mode },
      });
      const issueId = artifacts.selectedIssue?.id ?? "unknown";
      const branch = artifacts.tirionExecution?.branch;
      const beforeIssueIds = artifacts.issues.map((i) => i.id);
      let result: SonarReanalysisResult;

      if (mode === "pull_request") {
        const tirionSucceeded = Boolean(
          artifacts.tirionExecution &&
            artifacts.tirionExecution.exitCode === 0 &&
            !artifacts.tirionExecution.timedOut
        );
        const gitDiffValid = Boolean(artifacts.gitDiff?.valid);
        const testsPassed = Boolean(artifacts.testResult?.passed);
        const buildPassed = Boolean(artifacts.buildResult?.passed);
        const requiresApproval = Boolean(
          artifacts.selectedAssessment?.requiresApproval || artifacts.fixPlan?.requiresApproval
        );

        if (
          !branch ||
          !artifacts.fixPlan ||
          !tirionSucceeded ||
          !gitDiffValid ||
          !testsPassed ||
          !buildPassed ||
          requiresApproval
        ) {
          result = createUnavailableSonarReanalysis(
            issueId,
            "PR-scoped SonarCloud verification skipped: Tirion, valid diff, tests, build, and non-approval policy must all pass before creating a provisional draft PR."
          );
          result = { ...result, analysisScope: "pull_request", branch };
        } else if (!deps.createProvisionalPullRequest || !deps.reanalyzeSonarPullRequest || !deps.pushBranch) {
          result = createUnavailableSonarReanalysis(
            issueId,
            "PR-scoped verification mode is missing required push/provisional-PR/PR-analysis dependencies."
          );
          result = { ...result, analysisScope: "pull_request", branch };
        } else {
          try {
            const commitMsg = `fix(sonar): resolve ${issueId}`;
            await deps.commitChanges(
              ctx.repoPath,
              branch,
              commitMsg,
              artifacts.gitDiff!.changedFiles,
              ctx.baseBranch,
              artifacts.fixPlan.allowedFiles
            );
            await deps.pushBranch(ctx.repoPath, branch, ctx.baseBranch);
            const provisionalPr = await deps.createProvisionalPullRequest(
              branch,
              ctx.baseBranch,
              issueId,
              artifacts.fixPlan,
              { tirionSucceeded, gitDiffValid, testsPassed, buildPassed, requiresApproval }
            );
            artifacts.provisionalPr = provisionalPr;
            if (!provisionalPr.number) {
              result = createUnavailableSonarReanalysis(
                issueId,
                provisionalPr.reason ?? "Provisional draft PR was not created; PR-scoped SonarCloud analysis cannot run."
              );
              result = { ...result, analysisScope: "pull_request", branch };
            } else {
              result = await deps.reanalyzeSonarPullRequest(ctx.repoPath, issueId, {
                pullRequestKey: provisionalPr.number,
                sourceBranch: branch,
                baseBranch: ctx.baseBranch,
                expectedFiles: artifacts.gitDiff!.changedFiles,
                beforeIssueIds,
              });
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            artifacts.interruptedOrFailed.push({ stage: "reanalyze_sonar", reason });
            result = {
              ...createUnavailableSonarReanalysis(issueId, reason),
              analysisScope: "pull_request",
              branch,
            };
          }
        }
      } else {
        result = await deps.reanalyzeSonar(ctx.repoPath, issueId, branch);
      }

      const beforeSet = new Set(beforeIssueIds);
      const afterIssueIds = result.afterIssueIds;
      const introducedIssueIds =
        result.introducedIssueIds ??
        (afterIssueIds ? afterIssueIds.filter((id) => !beforeSet.has(id)) : undefined);
      const sonarEvidence: NonNullable<VerifiedFixChain["sonarEvidence"]> = {
        beforeIssueIds,
        ...(afterIssueIds ? { afterIssueIds } : {}),
        ...(introducedIssueIds ? { introducedIssueIds } : {}),
      };
      artifacts.sonarReanalysis = result;
      artifacts.sonarEvidence = sonarEvidence;
      await audit.log({
        runId: ctx.runId,
        stage: "reanalyze_sonar",
        action: "reanalyze",
        status:
          result.resolved &&
          result.ceTaskStatus === "SUCCESS" &&
          Boolean(result.analysisId) &&
          !(introducedIssueIds && introducedIssueIds.length > 0)
            ? "succeeded"
            : "failed",
        detail: {
          mode,
          triggered: result.triggered,
          resolved: result.resolved,
          analysisScope: result.analysisScope ?? mode,
          projectKey: result.projectKey ?? null,
          branch: result.branch ?? null,
          pullRequestKey: result.pullRequestKey ?? null,
          pullRequestBranch: result.pullRequestBranch ?? null,
          pullRequestBase: result.pullRequestBase ?? null,
          analyzedFilesCount: result.analyzedFiles?.length ?? null,
          ceTaskId: result.ceTaskId ?? null,
          ceTaskStatus: result.ceTaskStatus ?? null,
          analysisId: result.analysisId ?? null,
          error: result.error ?? null,
          introducedIssueCount: introducedIssueIds?.length ?? null,
        },
      });
      await hook("reanalyze_sonar");
      return toJson({
        ...result,
        sonarReanalysis: result,
        sonarEvidence,
        ...(artifacts.provisionalPr ? { provisionalPr: artifacts.provisionalPr } : {}),
      });
    },
  });

  const verifyResult = tool({
    name: "verify_result",
    description: "Evaluate the Verified Fix Chain, persist evidence, and open a non-auto-merging PR when validated.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "verify_result", action: "verify", status: "started" });
      if (!artifacts.selectedIssue || !artifacts.selectedAssessment || !artifacts.fixPlan) {
        throw new Error("Cannot verify result without issue, assessment, and fix plan.");
      }

      let chain = evaluateVerifiedFixChain({
        issue: artifacts.selectedIssue,
        riskAssessment: artifacts.selectedAssessment,
        fixPlan: artifacts.fixPlan,
        baseline: artifacts.baseline,
        workerIdentity: artifacts.workerIdentity,
        tirionExecution: artifacts.tirionExecution,
        gitDiff: artifacts.gitDiff,
        testResult: artifacts.testResult,
        buildResult: artifacts.buildResult,
        sonarReanalysis: artifacts.sonarReanalysis,
        sonarEvidence: artifacts.sonarEvidence,
      });

      let evidencePath = deps.persistEvidence
        ? await deps.persistEvidence(ctx.reportsDir, chain)
        : await persistVerifiedFixChain(ctx.reportsDir, chain);

      const branch = artifacts.tirionExecution?.branch;
      if (artifacts.provisionalPr?.number && branch && deps.finalizePullRequest) {
        try {
          const finalized = await deps.finalizePullRequest(
            artifacts.provisionalPr.number,
            branch,
            ctx.baseBranch,
            chain
          );
          chain = { ...chain, pullRequest: finalized };
        } catch (finalizeError) {
          const reason = finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
          artifacts.interruptedOrFailed.push({ stage: "finalize_pr", reason });
          chain = {
            ...chain,
            failureReason: `PR finalization failed: ${reason}`,
            pullRequest: {
              ...artifacts.provisionalPr,
              reason: `PR finalization failed: ${reason}`,
              verificationState: chain.status === "VERIFIED_FIXED" ? "VERIFIED_FIXED" : "UNVERIFIED",
            },
          };
        }
        evidencePath = deps.persistEvidence
          ? await deps.persistEvidence(ctx.reportsDir, chain)
          : await persistVerifiedFixChain(ctx.reportsDir, chain);
      } else if (chain.status === "VERIFIED_FIXED" && branch && artifacts.gitDiff?.valid) {
        const commitMsg = `fix(sonar): resolve ${chain.issue.id}`;
        try {
          await deps.commitChanges(
            ctx.repoPath,
            branch,
            commitMsg,
            artifacts.gitDiff.changedFiles,
            ctx.baseBranch,
            artifacts.fixPlan.allowedFiles
          );
          if (deps.pushBranch) {
            try {
              await deps.pushBranch(ctx.repoPath, branch, ctx.baseBranch);
            } catch (pushError) {
              const reason = pushError instanceof Error ? pushError.message : String(pushError);
              artifacts.interruptedOrFailed.push({ stage: "push_branch", reason });
              chain = {
                ...chain,
                failureReason: `Branch push failed: ${reason}`,
                pullRequest: {
                  created: false,
                  skipped: true,
                  reason: `Push failed: ${reason}`,
                  branch,
                  baseBranch: ctx.baseBranch,
                  autoMerge: false,
                },
              };
              evidencePath = deps.persistEvidence
                ? await deps.persistEvidence(ctx.reportsDir, chain)
                : await persistVerifiedFixChain(ctx.reportsDir, chain);
              artifacts.verifiedChain = chain;
              artifacts.evidencePath = evidencePath;
              await audit.log({
                runId: ctx.runId,
                stage: "verify_result",
                action: "push",
                status: "failed",
                detail: { branch, reason, evidencePath },
              });
              await hook("verify_result");
              return toJson(chain);
            }
          }
          try {
            const pr = await deps.createPullRequest(branch, ctx.baseBranch, artifacts.fixPlan, chain);
            chain = { ...chain, pullRequest: pr };
          } catch (prError) {
            const reason = prError instanceof Error ? prError.message : String(prError);
            artifacts.interruptedOrFailed.push({ stage: "create_pr", reason });
            chain = {
              ...chain,
              failureReason: `PR creation failed: ${reason}`,
              pullRequest: {
                created: false,
                skipped: true,
                reason: `PR creation failed: ${reason}`,
                branch,
                baseBranch: ctx.baseBranch,
                autoMerge: false,
              },
            };
          }
        } catch (commitError) {
          const reason = commitError instanceof Error ? commitError.message : String(commitError);
          artifacts.interruptedOrFailed.push({ stage: "commit_changes", reason });
          chain = { ...chain, failureReason: `Commit failed: ${reason}` };
        }
        evidencePath = deps.persistEvidence
          ? await deps.persistEvidence(ctx.reportsDir, chain)
          : await persistVerifiedFixChain(ctx.reportsDir, chain);
      }

      artifacts.verifiedChain = chain;
      artifacts.evidencePath = evidencePath;
      await audit.log({
        runId: ctx.runId,
        stage: "verify_result",
        action: "verify",
        status: chain.status === "VERIFIED_FIXED" ? "succeeded" : "failed",
        detail: { status: chain.status, missingEvidence: chain.missingEvidence, evidencePath },
      });
      await hook("verify_result");
      return toJson(chain);
    },
  });

  const generateReport = tool({
    name: "generate_report",
    description: "Generate the evidence-backed TechDebt Morning Maintenance Report.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "generate_report", action: "report", status: "started" });
      const analysis = artifacts.analysis ?? { assessments: [], selected: [], rejected: [] };
      const fixChains = artifacts.verifiedChain ? [artifacts.verifiedChain] : [];

      const reportData: MorningReportData = {
        runId: ctx.runId,
        workflowId: "techdebt-maintenance",
        status: artifacts.verifiedChain?.status ?? (analysis.selected.length === 0 ? "NO_ELIGIBLE_ISSUES" : "COMPLETED"),
        generatedAt: new Date().toISOString(),
        repository: ctx.repoPath,
        baseBranch: ctx.baseBranch,
        discoveredCount: artifacts.issues.length,
        selectedCount: analysis.selected.length,
        rejectedCount: analysis.rejected.length,
        analysis,
        fixChains,
        interruptedOrFailed: artifacts.interruptedOrFailed,
      };

      const reportPaths = await writeMorningReport(ctx.reportsDir, reportData);
      artifacts.report = reportData;
      artifacts.reportPaths = reportPaths;

      await audit.log({
        runId: ctx.runId,
        stage: "generate_report",
        action: "report",
        status: "succeeded",
        detail: { markdownPath: reportPaths.markdownPath, jsonPath: reportPaths.jsonPath },
      });
      await hook("generate_report");
      return toJson({ reportPaths, status: reportData.status });
    },
  });

  return {
    scanRepo,
    analyzeDebt,
    selectIssues,
    planFix,
    executeTirion,
    runTests,
    inspectDiff,
    reanalyzeSonar,
    verifyResult,
    generateReport,
  };
}

function hydrateArtifactsFromSteps(steps: readonly { nodeId: string; status: string; output?: unknown }[]): StageArtifacts {
  const artifacts: StageArtifacts = {
    issues: [],
    interruptedOrFailed: [],
  };

  for (const step of steps) {
    if (step.status !== "succeeded" || !step.output || typeof step.output !== "object") {
      if (step.status === "failed") {
        artifacts.interruptedOrFailed.push({
          stage: step.nodeId,
          reason: "Step failed in previous attempt before resume.",
        });
      }
      continue;
    }

    const rawOut = step.output as Record<string, unknown>;
    const out =
      rawOut.ok !== undefined && rawOut.content && typeof rawOut.content === "object"
        ? (rawOut.content as Record<string, unknown>)
        : rawOut;
    if (step.nodeId === "scan_repository" && Array.isArray(out.issues)) {
      artifacts.issues = out.issues as Issue[];
    } else if (step.nodeId === "analyze_debt" && out.analysis) {
      artifacts.analysis = out.analysis as RiskAnalysisResult;
    } else if (step.nodeId === "select_issues" && out.selected) {
      artifacts.selectedIssue = out.issue as Issue;
      artifacts.selectedAssessment = out.assessment as RiskAssessment;
    } else if (step.nodeId === "plan_fix" && out.plan) {
      artifacts.fixPlan = out.plan as FixPlan;
    } else if (step.nodeId === "execute_tirion") {
      if (out.tirionExecution && typeof out.tirionExecution === "object") {
        artifacts.tirionExecution = out.tirionExecution as TirionExecutionResult;
      } else if ("command" in out && "exitCode" in out) {
        artifacts.tirionExecution = out as unknown as TirionExecutionResult;
      }
      if (out.baseline && typeof out.baseline === "object") {
        artifacts.baseline = out.baseline as VerifiedFixChain["baseline"];
      }
      if (out.workerIdentity && typeof out.workerIdentity === "object") {
        artifacts.workerIdentity = out.workerIdentity as VerifiedFixChain["workerIdentity"];
      }
    } else if (step.nodeId === "run_tests") {
      if (out.testResult && typeof out.testResult === "object") {
        artifacts.testResult = out.testResult as TestExecutionResult;
      } else if ("passed" in out && "exitCode" in out) {
        artifacts.testResult = out as unknown as TestExecutionResult;
      }
      if (out.buildResult && typeof out.buildResult === "object") {
        artifacts.buildResult = out.buildResult as TestExecutionResult;
      }
    } else if (step.nodeId === "inspect_diff") {
      artifacts.gitDiff = out as unknown as GitDiffInspection;
    } else if (step.nodeId === "reanalyze_sonar") {
      if (out.sonarReanalysis && typeof out.sonarReanalysis === "object") {
        artifacts.sonarReanalysis = out.sonarReanalysis as SonarReanalysisResult;
      } else {
        artifacts.sonarReanalysis = out as unknown as SonarReanalysisResult;
      }
      if (out.sonarEvidence && typeof out.sonarEvidence === "object") {
        artifacts.sonarEvidence = out.sonarEvidence as VerifiedFixChain["sonarEvidence"];
      }
      if (out.provisionalPr && typeof out.provisionalPr === "object") {
        artifacts.provisionalPr = out.provisionalPr as PullRequestResult;
      }
    } else if (step.nodeId === "verify_result") {
      artifacts.verifiedChain = out as unknown as VerifiedFixChain;
    }
  }

  return artifacts;
}

export class TechDebtOrchestrator {
  private readonly storePath: string;
  private readonly store: PerRunWorkflowStore;
  private readonly legacyStore: FileWorkflowRunStore;

  constructor(private readonly runsDir: string) {
    this.store = new PerRunWorkflowStore(runsDir);
    this.storePath = this.store.manifestPath;
    this.legacyStore = new FileWorkflowRunStore(this.store.legacyPath);
  }

  get runStorePath(): string {
    return this.storePath;
  }

  getCheckpointer() {
    return createWorkflowCheckpointer({
      store: this.legacyStore,
      durability: "sync",
      maxCheckpoints: 50,
    });
  }

  async getRunRecord(runId: string): Promise<WorkflowRunRecord | undefined> {
    return this.store.get(runId);
  }

  async listRuns(): Promise<WorkflowRunRecord[]> {
    return this.store.list({ includeArchived: true, skipCorrupt: true });
  }

  private async saveRunRecord(input: {
    workflow: AgentWorkflow;
    input: AgentWorkflowRunInput;
    run: AgentWorkflowRunOutput;
    streamEvents: JsonObject[];
    createdAt?: string;
    metadata?: Record<string, JsonValue>;
  }): Promise<WorkflowRunRecord> {
    const now = new Date().toISOString();
    const record: WorkflowRunRecord = {
      id: input.run.id,
      workflowId: input.workflow.id,
      traceId: input.run.traceId,
      status: input.run.status,
      createdAt: input.createdAt ?? input.run.startedAt ?? now,
      updatedAt: now,
      startedAt: input.run.startedAt,
      endedAt: input.run.endedAt,
      workflow: input.workflow,
      input: input.input,
      run: input.run,
      streamEvents: input.streamEvents,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    return this.store.saveRecord(record);
  }

  async run(
    ctx: MaintenanceRunContext,
    deps: MaintenanceDependencies
  ): Promise<MaintenanceExecutionResult> {
    if (ctx.lockHeld) {
      return this.executeRun(ctx, deps);
    }
    return withRepoLock(
      ctx.runsDir,
      ctx.repoPath,
      { runId: ctx.runId, operation: "run" },
      () => this.executeRun(ctx, deps)
    );
  }

  private async executeRun(
    ctx: MaintenanceRunContext,
    deps: MaintenanceDependencies
  ): Promise<MaintenanceExecutionResult> {
    const audit = new AuditLogger(ctx.runsDir, ctx.runId);
    const artifacts: StageArtifacts = { issues: [], interruptedOrFailed: [] };
    const tools = buildOmegaTools(ctx, deps, audit, artifacts);
    const workflow = createTechDebtWorkflow(tools);
    const mermaid = workflowToMermaid(workflow, { direction: "TD", includeConditions: true });

    const registry = new ToolRegistry();
    for (const def of Object.values(tools)) {
      registry.register(def);
    }

    const runtime = new OmegaRuntime({ tools: registry });
    const streamEvents: JsonObject[] = [];
    let latestCheckpoints: AgentWorkflowCheckpoint[] = [];

    const runInput = {
      input: toJson({
        runId: ctx.runId,
        repoPath: ctx.repoPath,
        baseBranch: ctx.baseBranch,
      }),
      metadata: {
        threadId: sanitizeId(ctx.runId),
        runId: ctx.runId,
      },
    };

    const runner = new AgentWorkflowRunner({
      runtime,
      journal: false,
      durability: "sync",
      onEvent: (event) => {
        streamEvents.push(toJson({
          kind: event.kind,
          timestamp: event.timestamp,
          nodeId: event.nodeId ?? null,
          superstep: event.superstep ?? null,
          error: event.error ?? null,
        }) as JsonObject);
      },
      onCheckpoint: async (checkpoint, info) => {
        latestCheckpoints = [...latestCheckpoints, checkpoint];
        await this.saveRunRecord({
          workflow,
          input: runInput,
          run: {
            id: ctx.runId,
            workflowId: info.workflowId,
            traceId: info.traceId,
            status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "failed" ? "failed" : "waiting",
            startedAt: checkpoint.createdAt,
            endedAt: checkpoint.createdAt,
            supersteps: checkpoint.superstep + 1,
            output: toJson({ phase: checkpoint.phase, completedNodeIds: checkpoint.completedNodeIds }),
            steps: [],
            checkpoints: latestCheckpoints,
          },
          streamEvents,
          metadata: { threadId: sanitizeId(ctx.runId), repoPath: ctx.repoPath, baseBranch: ctx.baseBranch },
        });
      },
    });

    const runOutput = await runner.run(workflow, runInput);
    const saved = await this.saveRunRecord({
      workflow,
      input: runInput,
      run: { ...runOutput, id: ctx.runId },
      streamEvents,
      metadata: { threadId: sanitizeId(ctx.runId), repoPath: ctx.repoPath, baseBranch: ctx.baseBranch },
    });

    const failedSteps = runOutput.steps
      .filter((s) => s.status === "failed")
      .map((s) => ({ stage: s.nodeId, reason: s.error ?? "Workflow step failed." }));
    const mergedFailures =
      artifacts.interruptedOrFailed.length > 0 ? artifacts.interruptedOrFailed : failedSteps;

    const report = artifacts.report ?? {
      runId: ctx.runId,
      workflowId: workflow.id,
      status: runOutput.status.toUpperCase(),
      generatedAt: new Date().toISOString(),
      repository: ctx.repoPath,
      baseBranch: ctx.baseBranch,
      discoveredCount: artifacts.issues.length,
      selectedCount: artifacts.analysis?.selected.length ?? 0,
      rejectedCount: artifacts.analysis?.rejected.length ?? 0,
      analysis: artifacts.analysis ?? { assessments: [], selected: [], rejected: [] },
      fixChains: artifacts.verifiedChain ? [artifacts.verifiedChain] : [],
      interruptedOrFailed: mergedFailures,
      mermaidDiagram: mermaid,
    };

    const reportPaths =
      artifacts.reportPaths ?? (await writeMorningReport(ctx.reportsDir, { ...report, mermaidDiagram: mermaid }));

    return {
      runId: ctx.runId,
      record: saved,
      runOutput,
      reportPaths,
      report,
      mermaid,
      storePath: this.storePath,
      auditPath: audit.path,
    };
  }

  async resume(
    runId: string,
    ctx: MaintenanceRunContext,
    deps: MaintenanceDependencies
  ): Promise<MaintenanceExecutionResult> {
    if (ctx.lockHeld) {
      return this.executeResume(runId, ctx, deps);
    }
    return withRepoLock(
      ctx.runsDir,
      ctx.repoPath,
      { runId, operation: "resume" },
      () => this.executeResume(runId, ctx, deps)
    );
  }

  private async executeResume(
    runId: string,
    ctx: MaintenanceRunContext,
    deps: MaintenanceDependencies
  ): Promise<MaintenanceExecutionResult> {
    const existing = await this.store.get(runId);
    if (!existing) {
      throw new Error(`No durable workflow run found for runId "${runId}" in ${this.storePath}.`);
    }

    const checkpoint = workflowRunCheckpoint(existing, "latest");
    const audit = new AuditLogger(ctx.runsDir, runId);
    await audit.log({
      runId,
      stage: "resume",
      action: "resume_from_checkpoint",
      status: "started",
      detail: { checkpointId: checkpoint.id, phase: checkpoint.phase, completedNodeIds: checkpoint.completedNodeIds },
    });

    const priorSteps = existing.run.steps.length > 0 ? existing.run.steps : [];
    const artifacts = hydrateArtifactsFromSteps(priorSteps);
    const tools = buildOmegaTools({ ...ctx, runId }, deps, audit, artifacts);
    const workflow = createTechDebtWorkflow(tools);
    const mermaid = workflowToMermaid(workflow, { direction: "TD", includeConditions: true });

    const registry = new ToolRegistry();
    for (const def of Object.values(tools)) {
      registry.register(def);
    }

    const runtime = new OmegaRuntime({ tools: registry });
    const streamEvents: JsonObject[] = [...existing.streamEvents];
    const runInput = existing.input;

    const runner = new AgentWorkflowRunner({
      runtime,
      journal: false,
      durability: "sync",
      onEvent: (event) => {
        streamEvents.push(toJson({
          kind: event.kind,
          timestamp: event.timestamp,
          nodeId: event.nodeId ?? null,
          superstep: event.superstep ?? null,
          error: event.error ?? null,
        }) as JsonObject);
      },
    });

    const resumedOutput = await runner.resume(workflow, runInput, {
      checkpoint,
      previousSteps: priorSteps,
      previousCheckpoints: existing.run.checkpoints,
      runId,
      allowGraphChange: false,
    });

    const saved = await this.saveRunRecord({
      workflow,
      input: runInput,
      run: { ...resumedOutput, id: runId },
      streamEvents,
      createdAt: existing.createdAt,
      metadata: {
        ...(existing.metadata ?? {}),
        resumedFromCheckpointId: checkpoint.id,
        threadId: sanitizeId(runId),
      },
    });

    const evidence = workflowRunEvidence(saved);
    const report = artifacts.report ?? {
      runId,
      workflowId: workflow.id,
      status: resumedOutput.status.toUpperCase(),
      generatedAt: new Date().toISOString(),
      repository: ctx.repoPath,
      baseBranch: ctx.baseBranch,
      discoveredCount: artifacts.issues.length,
      selectedCount: artifacts.analysis?.selected.length ?? 0,
      rejectedCount: artifacts.analysis?.rejected.length ?? 0,
      analysis: artifacts.analysis ?? { assessments: [], selected: [], rejected: [] },
      fixChains: artifacts.verifiedChain ? [artifacts.verifiedChain] : [],
      interruptedOrFailed: artifacts.interruptedOrFailed,
      mermaidDiagram: mermaid,
    };

    const reportPaths = await writeMorningReport(ctx.reportsDir, {
      ...report,
      mermaidDiagram: mermaid,
    });

    await audit.log({
      runId,
      stage: "resume",
      action: "resume_from_checkpoint",
      status: resumedOutput.status === "succeeded" ? "succeeded" : "failed",
      detail: { checkpointId: checkpoint.id, status: resumedOutput.status, supersteps: evidence.supersteps },
    });

    return {
      runId,
      record: saved,
      runOutput: resumedOutput,
      reportPaths,
      report,
      mermaid,
      storePath: this.storePath,
      auditPath: audit.path,
    };
  }
}
