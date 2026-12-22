import { readFile } from "node:fs/promises";
import path from "node:path";
import { AuditLogger, sanitizeId } from "../core/audit.js";
import { readJsonValidated, withRepoLock, writeFileAtomic } from "../core/persistence.js";
import { analyzeIssues, type RiskPolicyOptions } from "../core/risk-engine.js";
import type { SonarVerificationMode } from "../core/config.js";
import type { Issue, RiskAnalysisResult, RiskLevel, VerifiedFixChain } from "../core/types.js";
import { writeMorningReport, type MorningReportData } from "../reports/morning-report.js";
import {
  TechDebtOrchestrator,
  type MaintenanceDependencies,
  type MaintenanceExecutionResult,
} from "../integrations/omega/orchestrator.js";

export interface CampaignOptions extends RiskPolicyOptions {
  campaignId: string;
  repoPath: string;
  baseBranch: string;
  runsDir: string;
  reportsDir: string;
  requireApprovalForHighRisk?: boolean;
  approved?: boolean;
  verificationMode?: SonarVerificationMode;
  /** Maximum transient retry attempts for scanning SonarCloud. Default: 2. */
  maxScanRetries?: number;
  /** Optional list of already-completed issue IDs to enforce duplicate task prevention. */
  skipIssueIds?: readonly string[];
  /** Optional hook executed before returning each issue result (useful for recovery tests). */
  onIssueComplete?: (issueId: string, result: CampaignIssueOutcome) => Promise<void> | void;
}

export interface CampaignIssueOutcome {
  issueId: string;
  runId: string;
  status: string;
  verified: boolean;
  skippedDuplicate?: boolean;
  prUrl?: string;
  branch?: string;
  error?: string;
  chain?: VerifiedFixChain;
}

export interface CampaignState {
  campaignId: string;
  scanTimestamp: string;
  completedIssueIds: string[];
  updatedAt: string;
}

export interface CampaignResult {
  campaignId: string;
  status: "COMPLETED_VERIFIED" | "PARTIAL_SUCCESS" | "NO_ELIGIBLE_ISSUES" | "ALL_FAILED_OR_BLOCKED";
  scanTimestamp: string;
  discoveredCount: number;
  selectedCount: number;
  rejectedCount: number;
  riskBreakdown: Record<RiskLevel, number>;
  outcomes: CampaignIssueOutcome[];
  analysis: RiskAnalysisResult;
  report: MorningReportData;
  reportPaths: { markdownPath: string; jsonPath: string };
  statePath: string;
}

export function isTransientError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("authentication") ||
    msg.includes("permission") ||
    msg.includes("protected branch") ||
    msg.includes("not eligible") ||
    msg.includes("approval") ||
    msg.includes("malformed")
  ) {
    return false;
  }
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("eai_again") ||
    msg.includes("fetch failed") ||
    msg.includes("429") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504")
  );
}

export async function retryTransient<T>(
  operation: () => Promise<T>,
  maxRetries = 2,
  delayMs = 50
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !isTransientError(error)) {
        throw error;
      }
      attempt++;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
  }
}

function buildRiskBreakdown(analysis: RiskAnalysisResult): Record<RiskLevel, number> {
  const breakdown: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const assessment of analysis.assessments) {
    breakdown[assessment.risk] = (breakdown[assessment.risk] ?? 0) + 1;
  }
  return breakdown;
}

function isCampaignState(value: unknown): value is CampaignState {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.campaignId === "string" &&
    typeof obj.scanTimestamp === "string" &&
    Array.isArray(obj.completedIssueIds) &&
    obj.completedIssueIds.every((id) => typeof id === "string") &&
    typeof obj.updatedAt === "string"
  );
}

async function readCampaignState(statePath: string): Promise<CampaignState | undefined> {
  return readJsonValidated(statePath, isCampaignState);
}

async function writeCampaignState(statePath: string, state: CampaignState): Promise<void> {
  await writeFileAtomic(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function hasVerifiedEvidenceFile(reportsDir: string, issueId: string): Promise<boolean> {
  const safeId = issueId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "issue";
  const filePath = path.resolve(reportsDir, `${safeId}-verified-fix-chain.json`);
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as VerifiedFixChain;
    return parsed.status === "VERIFIED_FIXED" && !parsed.failureReason;
  } catch {
    return false;
  }
}

/**
 * Orchestrates a complete multi-issue autonomous maintenance campaign.
 * Each eligible issue runs inside its own isolated Omega workflow run,
 * dedicated branch, independent tests/build/diff/Sonar verification, and PR.
 * Rejected issues are never dispatched to Tirion.
 */
export async function runMaintenanceCampaign(
  options: CampaignOptions,
  deps: MaintenanceDependencies
): Promise<CampaignResult> {
  return withRepoLock(
    options.runsDir,
    options.repoPath,
    { runId: options.campaignId, operation: "campaign" },
    () => executeMaintenanceCampaignLocked(options, deps)
  );
}

async function executeMaintenanceCampaignLocked(
  options: CampaignOptions,
  deps: MaintenanceDependencies
): Promise<CampaignResult> {
  const audit = new AuditLogger(options.runsDir, options.campaignId);
  const statePath = path.join(options.runsDir, `${sanitizeId(options.campaignId)}.campaign.json`);
  const existingState = await readCampaignState(statePath);
  const completedSet = new Set<string>([
    ...(existingState?.completedIssueIds ?? []),
    ...(options.skipIssueIds ?? []),
  ]);

  const scanTimestamp = existingState?.scanTimestamp ?? new Date().toISOString();
  await audit.log({
    runId: options.campaignId,
    stage: "campaign_scan",
    action: "scan",
    status: "started",
  });

  let issues: Issue[];
  try {
    issues = await retryTransient(() => deps.scanIssues(options.repoPath), options.maxScanRetries ?? 2);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await audit.log({
      runId: options.campaignId,
      stage: "campaign_scan",
      action: "scan",
      status: "failed",
      detail: { reason },
    });
    const emptyAnalysis: RiskAnalysisResult = { assessments: [], selected: [], rejected: [] };
    const report: MorningReportData = {
      runId: options.campaignId,
      workflowId: "techdebt-maintenance-campaign",
      status: "ALL_FAILED_OR_BLOCKED",
      generatedAt: new Date().toISOString(),
      scanTimestamp,
      repository: options.repoPath,
      baseBranch: options.baseBranch,
      discoveredCount: 0,
      selectedCount: 0,
      rejectedCount: 0,
      riskBreakdown: buildRiskBreakdown(emptyAnalysis),
      analysis: emptyAnalysis,
      fixChains: [],
      interruptedOrFailed: [{ stage: "campaign_scan", reason }],
    };
    const reportPaths = await writeMorningReport(options.reportsDir, report);
    return {
      campaignId: options.campaignId,
      status: "ALL_FAILED_OR_BLOCKED",
      scanTimestamp,
      discoveredCount: 0,
      selectedCount: 0,
      rejectedCount: 0,
      riskBreakdown: report.riskBreakdown!,
      outcomes: [],
      analysis: emptyAnalysis,
      report,
      reportPaths,
      statePath,
    };
  }

  const analysis = analyzeIssues(issues, {
    minConfidence: options.minConfidence,
    maxSeverityRank: options.maxSeverityRank,
    allowedRules: options.allowedRules,
  });
  const riskBreakdown = buildRiskBreakdown(analysis);

  await audit.log({
    runId: options.campaignId,
    stage: "campaign_scan",
    action: "analyze",
    status: "succeeded",
    detail: {
      discovered: issues.length,
      selected: analysis.selected.length,
      rejected: analysis.rejected.length,
      riskBreakdown,
    },
  });

  const orchestrator = new TechDebtOrchestrator(options.runsDir);
  const outcomes: CampaignIssueOutcome[] = [];
  const fixChains: VerifiedFixChain[] = [];
  const interruptedOrFailed: Array<{ stage: string; reason: string }> = [];
  const seenInCampaign = new Set<string>();

  for (const candidate of analysis.selected) {
    if (seenInCampaign.has(candidate.id)) {
      continue;
    }
    seenInCampaign.add(candidate.id);

    const runId = `${sanitizeId(options.campaignId)}-${sanitizeId(candidate.id)}`;
    const alreadyVerified =
      completedSet.has(candidate.id) || (await hasVerifiedEvidenceFile(options.reportsDir, candidate.id));

    if (alreadyVerified) {
      const outcome: CampaignIssueOutcome = {
        issueId: candidate.id,
        runId,
        status: "SKIPPED_DUPLICATE",
        verified: false,
        skippedDuplicate: true,
      };
      outcomes.push(outcome);
      await audit.log({
        runId: options.campaignId,
        stage: "campaign_issue",
        action: "skip_duplicate",
        status: "skipped",
        detail: { issueId: candidate.id },
      });
      continue;
    }

    let execResult: MaintenanceExecutionResult | undefined;
    try {
      execResult = await orchestrator.run(
        {
          runId,
          repoPath: options.repoPath,
          baseBranch: options.baseBranch,
          runsDir: options.runsDir,
          reportsDir: options.reportsDir,
          minConfidence: options.minConfidence,
          maxSeverityRank: options.maxSeverityRank,
          allowedRules: options.allowedRules,
          requireApprovalForHighRisk: options.requireApprovalForHighRisk,
          approved: options.approved,
          verificationMode: options.verificationMode,
          targetIssueId: candidate.id,
          preScannedIssues: issues,
          lockHeld: true,
        },
        deps
      );

      const chain = execResult.report.fixChains[0];
      if (chain) {
        fixChains.push(chain);
      }
      for (const item of execResult.report.interruptedOrFailed) {
        interruptedOrFailed.push({ stage: `${candidate.id}:${item.stage}`, reason: item.reason });
      }

      const verified = chain?.status === "VERIFIED_FIXED" && !chain.failureReason;
      const outcome: CampaignIssueOutcome = {
        issueId: candidate.id,
        runId,
        status: chain?.failureReason ? "FAILED" : (chain?.status ?? execResult.runOutput.status.toUpperCase()),
        verified,
        prUrl: chain?.pullRequest?.url,
        branch: chain?.tirionExecution?.branch,
        error: chain?.failureReason,
        chain,
      };
      outcomes.push(outcome);

      if (verified) {
        completedSet.add(candidate.id);
        await writeCampaignState(statePath, {
          campaignId: options.campaignId,
          scanTimestamp,
          completedIssueIds: [...completedSet],
          updatedAt: new Date().toISOString(),
        });
      }

      if (options.onIssueComplete) {
        await options.onIssueComplete(candidate.id, outcome);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      interruptedOrFailed.push({ stage: `${candidate.id}:workflow`, reason });
      const outcome: CampaignIssueOutcome = {
        issueId: candidate.id,
        runId,
        status: "FAILED",
        verified: false,
        error: reason,
      };
      outcomes.push(outcome);
      await audit.log({
        runId: options.campaignId,
        stage: "campaign_issue",
        action: "execute",
        status: "failed",
        detail: { issueId: candidate.id, reason },
      });
    }
  }

  const actionable = outcomes.filter((o) => !o.skippedDuplicate);
  const verifiedCount = actionable.filter((o) => o.verified).length;
  let status: CampaignResult["status"];
  if (analysis.selected.length === 0) {
    status = "NO_ELIGIBLE_ISSUES";
  } else if (actionable.length > 0 && verifiedCount === actionable.length) {
    status = "COMPLETED_VERIFIED";
  } else if (verifiedCount > 0) {
    status = "PARTIAL_SUCCESS";
  } else {
    status = "ALL_FAILED_OR_BLOCKED";
  }

  await writeCampaignState(statePath, {
    campaignId: options.campaignId,
    scanTimestamp,
    completedIssueIds: [...completedSet],
    updatedAt: new Date().toISOString(),
  });

  const report: MorningReportData = {
    runId: options.campaignId,
    workflowId: "techdebt-maintenance-campaign",
    status,
    generatedAt: new Date().toISOString(),
    scanTimestamp,
    repository: options.repoPath,
    baseBranch: options.baseBranch,
    discoveredCount: issues.length,
    selectedCount: analysis.selected.length,
    rejectedCount: analysis.rejected.length,
    riskBreakdown,
    analysis,
    fixChains,
    interruptedOrFailed,
  };
  const reportPaths = await writeMorningReport(options.reportsDir, report);

  return {
    campaignId: options.campaignId,
    status,
    scanTimestamp,
    discoveredCount: issues.length,
    selectedCount: analysis.selected.length,
    rejectedCount: analysis.rejected.length,
    riskBreakdown,
    outcomes,
    analysis,
    report,
    reportPaths,
    statePath,
  };
}
