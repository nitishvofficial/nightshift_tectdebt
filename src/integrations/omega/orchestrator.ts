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
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import path from "node:path";
import { createFixPlan } from "../../agents/planner.js";
import {
  createUnavailableSonarReanalysis,
  evaluateVerifiedFixChain,
  runRepositoryTests,
  verifyGitDiff,
} from "../../agents/quality-guardian.js";
import { AuditLogger, sanitizeId } from "../../core/audit.js";
import { analyzeIssues } from "../../core/risk-engine.js";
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
import { commitBranchChanges } from "../github/git.js";
import { createOrFindPullRequest } from "../github/pull-request.js";
import { SonarQubeClient } from "../sonarqube/client.js";
import { TirionWorker } from "../tirion/worker.js";

export interface MaintenanceDependencies {
  scanIssues: (repoPath: string) => Promise<Issue[]>;
  runTirion: (repoPath: string, issue: Issue, plan: FixPlan) => Promise<TirionExecutionResult>;
  runTests: (repoPath: string) => Promise<TestExecutionResult>;
  inspectDiff: (repoPath: string, baseBranch: string, allowedFiles: readonly string[]) => Promise<GitDiffInspection>;
  reanalyzeSonar: (repoPath: string, issueId: string, branch?: string) => Promise<SonarReanalysisResult>;
  commitChanges: (
    repoPath: string,
    branch: string,
    message: string,
    files: readonly string[],
    baseBranch: string
  ) => Promise<{ committed: boolean; commitSha?: string; reason?: string }>;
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
    runTirion: async (repoPath, issue, plan) => tirion.execute(repoPath, issue, plan),
    runTests: async (repoPath) =>
      runRepositoryTests(repoPath, options.testCommand, options.testTimeoutMs),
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
    commitChanges: async (repoPath, branch, message, files, baseBranch) =>
      commitBranchChanges(repoPath, branch, message, files, baseBranch),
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
  tirionExecution?: TirionExecutionResult;
  testResult?: TestExecutionResult;
  gitDiff?: GitDiffInspection;
  sonarReanalysis?: SonarReanalysisResult;
  verifiedChain?: VerifiedFixChain;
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
      const issues = await deps.scanIssues(ctx.repoPath);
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

      const candidate = analysis.selected[0];
      if (!candidate) {
        await audit.log({
          runId: ctx.runId,
          stage: "select_issues",
          action: "select",
          status: "skipped",
          detail: { reason: "No eligible low-risk issues found." },
        });
        await hook("select_issues");
        return toJson({ selected: false, reason: "No eligible low-risk issues found." });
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
    description: "Execute the planned fix via the Tirion CLI on an isolated Git branch.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "execute_tirion", action: "execute", status: "started" });
      if (!artifacts.selectedIssue || !artifacts.fixPlan) {
        throw new Error("Cannot execute Tirion without a selected issue and fix plan.");
      }

      const result = await deps.runTirion(ctx.repoPath, artifacts.selectedIssue, artifacts.fixPlan);
      artifacts.tirionExecution = result;
      await audit.log({
        runId: ctx.runId,
        stage: "execute_tirion",
        action: "execute",
        status: result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed",
        detail: {
          branch: result.branch,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          changedFiles: result.changedFiles,
        },
      });
      await hook("execute_tirion");
      return toJson(result);
    },
  });

  const runTests = tool({
    name: "run_tests",
    description: "Run the target repository test suite.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "run_tests", action: "test", status: "started" });
      const testResult = await deps.runTests(ctx.repoPath);
      artifacts.testResult = testResult;
      await audit.log({
        runId: ctx.runId,
        stage: "run_tests",
        action: "test",
        status: testResult.passed ? "succeeded" : "failed",
        detail: { passed: testResult.passed, exitCode: testResult.exitCode, durationMs: testResult.durationMs },
      });
      await hook("run_tests");
      return toJson(testResult);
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
    description: "Trigger SonarQube reanalysis to verify the original issue is resolved.",
    inputSchema: {},
    execute: async () => {
      await audit.log({ runId: ctx.runId, stage: "reanalyze_sonar", action: "reanalyze", status: "started" });
      const issueId = artifacts.selectedIssue?.id ?? "unknown";
      const branch = artifacts.tirionExecution?.branch;
      const result = await deps.reanalyzeSonar(ctx.repoPath, issueId, branch);
      artifacts.sonarReanalysis = result;
      await audit.log({
        runId: ctx.runId,
        stage: "reanalyze_sonar",
        action: "reanalyze",
        status: result.resolved ? "succeeded" : "failed",
        detail: { triggered: result.triggered, resolved: result.resolved, error: result.error ?? null },
      });
      await hook("reanalyze_sonar");
      return toJson(result);
    },
  });

  const verifyResult = tool({
    name: "verify_result",
    description: "Evaluate the Verified Fix Chain and open a non-auto-merging PR when validated.",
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
        tirionExecution: artifacts.tirionExecution,
        gitDiff: artifacts.gitDiff,
        testResult: artifacts.testResult,
        sonarReanalysis: artifacts.sonarReanalysis,
      });

      const branch = artifacts.tirionExecution?.branch;
      if (chain.status === "VERIFIED_FIXED" && branch && artifacts.gitDiff?.valid) {
        const commitMsg = `fix(techdebt): resolve ${chain.issue.rule ?? chain.issue.id} (${chain.issue.id})`;
        await deps.commitChanges(
          ctx.repoPath,
          branch,
          commitMsg,
          artifacts.gitDiff.changedFiles,
          ctx.baseBranch
        );
        const pr = await deps.createPullRequest(branch, ctx.baseBranch, artifacts.fixPlan, chain);
        chain = { ...chain, pullRequest: pr };
      }

      artifacts.verifiedChain = chain;
      await audit.log({
        runId: ctx.runId,
        stage: "verify_result",
        action: "verify",
        status: chain.status === "VERIFIED_FIXED" ? "succeeded" : "failed",
        detail: { status: chain.status, missingEvidence: chain.missingEvidence },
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
      artifacts.tirionExecution = out as unknown as TirionExecutionResult;
    } else if (step.nodeId === "run_tests") {
      artifacts.testResult = out as unknown as TestExecutionResult;
    } else if (step.nodeId === "inspect_diff") {
      artifacts.gitDiff = out as unknown as GitDiffInspection;
    } else if (step.nodeId === "reanalyze_sonar") {
      artifacts.sonarReanalysis = out as unknown as SonarReanalysisResult;
    } else if (step.nodeId === "verify_result") {
      artifacts.verifiedChain = out as unknown as VerifiedFixChain;
    }
  }

  return artifacts;
}

export class TechDebtOrchestrator {
  private readonly storePath: string;
  private readonly store: FileWorkflowRunStore;

  constructor(private readonly runsDir: string) {
    this.storePath = path.join(runsDir, "workflow-runs.json");
    this.store = new FileWorkflowRunStore(this.storePath);
  }

  get runStorePath(): string {
    return this.storePath;
  }

  getCheckpointer() {
    return createWorkflowCheckpointer({
      store: this.store,
      durability: "sync",
      maxCheckpoints: 50,
    });
  }

  async getRunRecord(runId: string): Promise<WorkflowRunRecord | undefined> {
    return this.store.get(runId);
  }

  async listRuns(): Promise<WorkflowRunRecord[]> {
    return this.store.list();
  }

  async run(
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
        await this.store.save({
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
    const saved = await this.store.save({
      workflow,
      input: runInput,
      run: { ...runOutput, id: ctx.runId },
      streamEvents,
      metadata: { threadId: sanitizeId(ctx.runId), repoPath: ctx.repoPath, baseBranch: ctx.baseBranch },
    });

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
      interruptedOrFailed: artifacts.interruptedOrFailed,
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

    const saved = await this.store.save({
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
