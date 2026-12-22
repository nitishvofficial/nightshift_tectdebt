import type { FixPlan, Issue, RiskAssessment } from "../core/types.js";

export function createFixPlan(issue: Issue, assessment: RiskAssessment): FixPlan {
  const allowedFiles = issue.filePath ? [issue.filePath.replace(/\\/g, "/")] : [];
  const location = issue.filePath
    ? `${issue.filePath}${issue.line ? `:${issue.line}` : ""}`
    : "unknown location";

  const summary = `Apply a minimal, safe fix for ${issue.type} (${issue.severity}) "${issue.title}" at ${location}.`;
  const instructions = [
    `Inspect ${location} and address SonarQube rule ${issue.rule ?? issue.id}: ${issue.message ?? issue.title}.`,
    "Keep the change strictly minimal and localized to the allowed file(s).",
    "Do not change public APIs, behavior, or unrelated files.",
    "Ensure existing tests continue to pass.",
  ].join(" ");

  return {
    issueId: issue.id,
    rule: issue.rule,
    filePath: issue.filePath,
    line: issue.line,
    summary,
    instructions,
    allowedFiles,
    requiresApproval: assessment.requiresApproval,
    verificationSteps: [
      "Run repository test suite",
      "Inspect Git diff against base branch and confirm only allowed files changed",
      "Trigger SonarQube reanalysis and confirm original issue is RESOLVED",
      "Create non-auto-merging GitHub pull request with full evidence",
    ],
  };
}
