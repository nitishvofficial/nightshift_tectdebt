import type {
  FixCandidate,
  Issue,
  IssueSeverity,
  RiskAnalysisResult,
  RiskAssessment,
  RiskLevel,
} from "./types.js";

export type { Issue, FixCandidate, RiskAssessment, RiskAnalysisResult, RiskLevel };

const SEVERITY_RANK: Record<IssueSeverity, number> = {
  INFO: 0,
  MINOR: 1,
  MAJOR: 2,
  CRITICAL: 3,
  BLOCKER: 4,
};

const DESTRUCTIVE_RULE_KEYWORDS = [
  "delete",
  "remove-file",
  "drop",
  "security",
  "injection",
  "xss",
  "csrf",
  "ssrf",
  "auth",
  "crypto",
  "password",
  "secret",
  "credential",
  "sql",
  "command",
  "eval",
  "exec",
  "migration",
];

const DESTRUCTIVE_TITLE_KEYWORDS = [
  "sql injection",
  "xss",
  "command injection",
  "hardcoded password",
  "hardcoded secret",
  "authentication",
  "authorization",
  "csrf",
  "ssrf",
  "path traversal",
  "prototype pollution",
  "drop table",
  "delete database",
  "destructive",
];

export interface RiskPolicyOptions {
  /** Minimum confidence score (0..1) required for autonomous selection. Default: 0.9 */
  minConfidence?: number;
  /** Maximum severity rank allowed for autonomous selection (0=INFO, 1=MINOR, 2=MAJOR...). Default: 1 (MINOR) */
  maxSeverityRank?: number;
  /** Optional allowlist of SonarQube rule IDs. When non-empty, only listed rules are eligible. */
  allowedRules?: readonly string[];
}

export function classifyRisk(issue: Issue): RiskLevel {
  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT") {
    return "CRITICAL";
  }

  const rank = SEVERITY_RANK[issue.severity];
  if (issue.type === "BUG") {
    return rank >= 3 ? "CRITICAL" : "HIGH";
  }

  if (rank >= 4) return "CRITICAL";
  if (rank >= 3) return "HIGH";
  if (rank === 2) return "MEDIUM";
  return "LOW";
}

function riskScore(issue: Issue): number {
  const severity = SEVERITY_RANK[issue.severity] * 20;
  const type = issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT" ? 50 : issue.type === "BUG" ? 20 : 0;
  return severity + type;
}

function hasDestructiveIndicator(issue: Issue): string | undefined {
  const ruleText = (issue.rule ?? "").toLowerCase();
  const titleText = `${issue.title} ${issue.message ?? ""}`.toLowerCase();

  for (const kw of DESTRUCTIVE_RULE_KEYWORDS) {
    if (ruleText.includes(kw)) {
      return `Rule "${issue.rule}" matches restricted keyword "${kw}"`;
    }
  }

  for (const kw of DESTRUCTIVE_TITLE_KEYWORDS) {
    if (titleText.includes(kw)) {
      return `Issue description matches restricted keyword "${kw}"`;
    }
  }

  if (issue.tags?.some((tag) => ["security", "cwe", "owasp", "destructive", "breaking"].includes(tag.toLowerCase()))) {
    return "Issue carries a restricted tag (security/cwe/owasp/destructive/breaking)";
  }

  return undefined;
}

export function assessIssue(issue: Issue, options: RiskPolicyOptions = {}): RiskAssessment {
  const minConfidence = options.minConfidence ?? 0.9;
  const maxSeverityRank = options.maxSeverityRank ?? 1;
  const risk = classifyRisk(issue);
  const score = riskScore(issue);
  const reasons: string[] = [];
  const scoreReason = `Risk score ${score}/130: ${issue.severity} severity contributes ${SEVERITY_RANK[issue.severity] * 20}; ${issue.type} type contributes ${issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT" ? 50 : issue.type === "BUG" ? 20 : 0}.`;

  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT") {
    reasons.push(`Rejected: issue type ${issue.type} is excluded from autonomous fixes.`);
  } else if (issue.type !== "CODE_SMELL") {
    reasons.push(`Rejected: only CODE_SMELL issues are eligible for autonomous fixes (got ${issue.type}).`);
  }

  const rank = SEVERITY_RANK[issue.severity];
  if (rank > maxSeverityRank) {
    reasons.push(
      `Rejected: severity ${issue.severity} exceeds maximum allowed autonomous severity.`
    );
  }

  if (!Number.isFinite(issue.confidence) || issue.confidence < minConfidence) {
    reasons.push(
      `Rejected: confidence ${Number.isFinite(issue.confidence) ? issue.confidence.toFixed(2) : "invalid"} is below threshold ${minConfidence.toFixed(2)}.`
    );
  }

  const destructiveReason = hasDestructiveIndicator(issue);
  if (destructiveReason) {
    reasons.push(`Rejected: ${destructiveReason}.`);
  }

  if (options.allowedRules && options.allowedRules.length > 0) {
    if (!issue.rule || !options.allowedRules.includes(issue.rule)) {
      reasons.push(`Rejected: rule "${issue.rule ?? "unknown"}" is not in allowedRules.`);
    }
  }

  const eligible = !reasons.some((reason) => reason.startsWith("Rejected:"));
  const requiresApproval = !eligible && (risk === "HIGH" || risk === "CRITICAL" || destructiveReason !== undefined);

  if (eligible) {
    reasons.push(
      `Selected: low-risk CODE_SMELL with severity ${issue.severity} and confidence ${issue.confidence.toFixed(2)}.`
    );
  }
  reasons.push(scoreReason);

  return {
    issue,
    risk,
    score,
    eligible,
    requiresApproval,
    reasons,
  };
}

export function analyzeIssues(issues: readonly Issue[], options: RiskPolicyOptions = {}): RiskAnalysisResult {
  const assessments = issues.map((issue) => assessIssue(issue, options)).sort((a, b) => b.score - a.score || a.issue.id.localeCompare(b.issue.id));
  const selected: FixCandidate[] = [];
  const rejected: RiskAssessment[] = [];

  for (const assessment of assessments) {
    if (assessment.eligible) {
      selected.push({
        ...assessment.issue,
        risk: "LOW",
        eligible: true,
        requiresApproval: false,
        reasons: assessment.reasons,
      });
    } else {
      rejected.push(assessment);
    }
  }

  return { assessments, selected, rejected };
}

export function selectSafeIssues(issues: Issue[], options: RiskPolicyOptions = {}): FixCandidate[] {
  return analyzeIssues(issues, options).selected;
}
