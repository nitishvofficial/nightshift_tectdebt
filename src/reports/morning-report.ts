import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RiskAnalysisResult, VerifiedFixChain } from "../core/types.js";
import { sanitizeId } from "../core/audit.js";

export interface MorningReportData {
  runId: string;
  workflowId: string;
  status: string;
  generatedAt: string;
  repository: string;
  baseBranch: string;
  discoveredCount: number;
  selectedCount: number;
  rejectedCount: number;
  analysis: RiskAnalysisResult;
  fixChains: VerifiedFixChain[];
  interruptedOrFailed: Array<{ stage: string; reason: string }>;
  mermaidDiagram?: string;
}

export function renderMorningReportMarkdown(data: MorningReportData): string {
  const lines: string[] = [
    "# TechDebt Morning Maintenance Report",
    "",
    `> **Tagline:** Your codebase gets healthier while your team sleeps.`,
    "",
    `- **Run ID:** \`${data.runId}\``,
    `- **Workflow:** \`${data.workflowId}\``,
    `- **Status:** \`${data.status}\``,
    `- **Repository:** \`${data.repository}\` (base: \`${data.baseBranch}\`)`,
    `- **Generated At:** ${data.generatedAt}`,
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Issues Discovered | ${data.discoveredCount} |`,
    `| Issues Selected (Safe) | ${data.selectedCount} |`,
    `| Issues Rejected | ${data.rejectedCount} |`,
    `| Fixes Attempted | ${data.fixChains.filter((c) => Boolean(c.tirionExecution)).length} |`,
    `| Verified Fixes | ${data.fixChains.filter((c) => c.status === "VERIFIED_FIXED").length} |`,
    `| Failed / Interrupted Operations | ${data.interruptedOrFailed.length} |`,
    "",
  ];

  lines.push("## Selected Issues", "");
  if (data.analysis.selected.length === 0) {
    lines.push("No low-risk, high-confidence code smells were eligible for autonomous fixing.", "");
  } else {
    for (const item of data.analysis.selected) {
      lines.push(
        `- **${item.id}** (\`${item.rule ?? "unknown"}\`, ${item.severity}, confidence ${item.confidence.toFixed(2)}): ${item.title}`,
        `  - Location: \`${item.filePath ?? "unknown"}${item.line ? `:${item.line}` : ""}\``,
        `  - Reason: ${item.reasons.join(" ")}`
      );
    }
    lines.push("");
  }

  lines.push("## Rejected Issues", "");
  if (data.analysis.rejected.length === 0) {
    lines.push("None.", "");
  } else {
    for (const rej of data.analysis.rejected) {
      lines.push(
        `- **${rej.issue.id}** (${rej.issue.type}, ${rej.issue.severity}, risk ${rej.risk}${rej.requiresApproval ? ", approval required" : ""}): ${rej.issue.title}`,
        `  - Reasons: ${rej.reasons.join(" ")}`
      );
    }
    lines.push("");
  }

  lines.push("## Verified Fix Chain Evidence", "");
  if (data.fixChains.length === 0) {
    lines.push("No fixes were attempted in this run.", "");
  } else {
    for (const chain of data.fixChains) {
      lines.push(
        `### Issue \`${chain.issue.id}\` — Status: \`${chain.status}\``,
        "",
        "| Stage | Result | Details |",
        "| --- | --- | --- |",
        `| 1. SonarQube Issue | PRESENT | \`${chain.issue.rule ?? "unknown"}\` at \`${chain.issue.filePath ?? "unknown"}${chain.issue.line ? `:${chain.issue.line}` : ""}\` |`,
        `| 2. Risk Assessment | ${chain.riskAssessment.eligible ? "ELIGIBLE" : "BLOCKED"} | Risk: ${chain.riskAssessment.risk} |`,
        `| 3. Fix Plan | ${chain.fixPlan ? "CREATED" : "MISSING"} | ${chain.fixPlan?.summary ?? "—"} |`,
        `| 4. Tirion Execution | ${chain.tirionExecution ? (chain.tirionExecution.exitCode === 0 && !chain.tirionExecution.timedOut ? "PASS" : "FAIL") : "MISSING"} | Branch: \`${chain.tirionExecution?.branch ?? "—"}\`, exit: ${chain.tirionExecution?.exitCode ?? "—"} |`,
        `| 5. Git Diff | ${chain.gitDiff ? (chain.gitDiff.valid ? "VALID" : "INVALID") : "MISSING"} | Files: ${chain.gitDiff?.changedFiles.join(", ") || "—"} (+${chain.gitDiff?.insertions ?? 0}/-${chain.gitDiff?.deletions ?? 0}) |`,
        `| 6. Tests Executed | ${chain.testResult ? (chain.testResult.passed ? "PASS" : "FAIL") : "MISSING"} | \`${chain.testResult?.command ?? "—"}\` (${chain.testResult?.durationMs ?? 0}ms) |`,
        `| 7. SonarQube Reanalysis | ${chain.sonarReanalysis ? (chain.sonarReanalysis.resolved ? "RESOLVED" : "NOT RESOLVED") : "MISSING"} | ${chain.sonarReanalysis?.error ?? chain.sonarReanalysis?.remainingStatus ?? "—"} |`,
        `| 8. Pull Request | ${chain.pullRequest?.url ? "OPENED" : chain.pullRequest?.skipped ? "SKIPPED" : "NONE"} | ${chain.pullRequest?.url ? `[PR #${chain.pullRequest.number}](${chain.pullRequest.url})` : (chain.pullRequest?.reason ?? "—")} (autoMerge: false) |`,
        ""
      );

      if (chain.missingEvidence.length > 0) {
        lines.push("**Missing / Failed Evidence (No evidence, no success):**");
        for (const missing of chain.missingEvidence) {
          lines.push(`- ${missing}`);
        }
        lines.push("");
      }
    }
  }

  lines.push("## Failed or Interrupted Operations", "");
  if (data.interruptedOrFailed.length === 0) {
    lines.push("None.", "");
  } else {
    for (const op of data.interruptedOrFailed) {
      lines.push(`- **${op.stage}:** ${op.reason}`);
    }
    lines.push("");
  }

  if (data.mermaidDiagram) {
    lines.push("## Omega Workflow Graph", "", "```mermaid", data.mermaidDiagram.trim(), "```", "");
  }

  return lines.join("\n");
}

export async function writeMorningReport(
  reportsDir: string,
  data: MorningReportData
): Promise<{ markdownPath: string; jsonPath: string }> {
  await mkdir(reportsDir, { recursive: true });
  const baseName = `${sanitizeId(data.runId)}-morning-report`;
  const markdownPath = path.join(reportsDir, `${baseName}.md`);
  const jsonPath = path.join(reportsDir, `${baseName}.json`);

  await writeFile(markdownPath, renderMorningReportMarkdown(data), "utf8");
  await writeFile(jsonPath, JSON.stringify(data, null, 2), "utf8");

  return { markdownPath, jsonPath };
}
