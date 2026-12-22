export type IssueSeverity = "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
export type IssueType = "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";
export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface Issue {
  id: string;
  title: string;
  severity: IssueSeverity;
  type: IssueType;
  confidence: number;
  message?: string;
  filePath?: string;
  line?: number;
  rule?: string;
  effort?: string;
  tags?: string[];
  component?: string;
  status?: string;
}

export interface RiskAssessment {
  issue: Issue;
  risk: RiskLevel;
  score: number;
  eligible: boolean;
  requiresApproval: boolean;
  reasons: string[];
}

export type FixCandidate = Issue & {
  risk: "LOW";
  eligible: true;
  requiresApproval: false;
  reasons: string[];
};

export interface RiskAnalysisResult {
  assessments: RiskAssessment[];
  selected: FixCandidate[];
  rejected: RiskAssessment[];
}

export interface FixPlan {
  issueId: string;
  rule?: string;
  filePath?: string;
  line?: number;
  summary: string;
  instructions: string;
  allowedFiles: string[];
  requiresApproval: boolean;
  verificationSteps: string[];
}

export interface TirionExecutionResult {
  command: string;
  args: string[];
  branch: string;
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  changedFiles: string[];
  rateLimited?: boolean;
  retryAfterMs?: number;
  retryHint?: string;
}

export interface GitDiffInspection {
  branch: string;
  baseBranch: string;
  changedFiles: string[];
  unexpectedFiles: string[];
  diffText: string;
  insertions: number;
  deletions: number;
  valid: boolean;
  reasons: string[];
  diffHash?: string;
}

export interface TestExecutionResult {
  command: string;
  args: string[];
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type SonarCeTaskStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "SUCCESS"
  | "FAILED"
  | "CANCELED"
  | "TIMEOUT";

export type SonarAnalysisScope = "branch" | "pull_request";

export interface SonarReanalysisResult {
  triggered: boolean;
  resolved: boolean;
  issueId: string;
  projectKey?: string;
  branch?: string;
  analysisScope?: SonarAnalysisScope;
  repository?: string;
  pullRequestKey?: string;
  pullRequestBranch?: string;
  pullRequestBase?: string;
  analyzedFiles?: string[];
  ceTaskId?: string;
  ceTaskStatus?: SonarCeTaskStatus;
  analysisId?: string;
  remainingStatus?: string;
  commandOutput?: string;
  error?: string;
  checkedAt: string;
  afterIssueIds?: string[];
  introducedIssueIds?: string[];
}

export interface PullRequestResult {
  created: boolean;
  skipped?: boolean;
  reason?: string;
  number?: number;
  url?: string;
  branch: string;
  baseBranch: string;
  title?: string;
  autoMerge: false;
  provisional?: boolean;
  draft?: boolean;
  verificationState?: "PROVISIONAL" | "VERIFIED_FIXED" | "UNVERIFIED";
}

export type VerifiedFixStatus =
  | "VERIFIED_FIXED"
  | "PENDING_APPROVAL"
  | "REJECTED"
  | "FAILED"
  | "UNVERIFIED"
  | "INTERRUPTED";

export interface VerifiedFixChain {
  issue: Issue;
  riskAssessment: RiskAssessment;
  fixPlan?: FixPlan;
  tirionExecution?: TirionExecutionResult;
  gitDiff?: GitDiffInspection;
  testResult?: TestExecutionResult;
  sonarReanalysis?: SonarReanalysisResult;
  pullRequest?: PullRequestResult;
  status: VerifiedFixStatus;
  missingEvidence: string[];
  failureReason?: string;
  baseline?: {
    branch: string;
    commit: string;
    clean: boolean;
    testResult?: TestExecutionResult;
    buildResult?: TestExecutionResult;
  };
  buildResult?: TestExecutionResult;
  workerIdentity?: { command: string; model?: string };
  sonarEvidence?: { beforeIssueIds: string[]; afterIssueIds?: string[]; introducedIssueIds?: string[] };
  updatedAt: string;
}

export interface AuditEntry {
  timestamp: string;
  runId: string;
  stage: string;
  action: string;
  status: "started" | "succeeded" | "failed" | "waiting" | "skipped";
  detail?: Record<string, unknown>;
}
