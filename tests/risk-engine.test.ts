import { describe, expect, it } from "vitest";
import {
  analyzeIssues,
  assessIssue,
  classifyRisk,
  selectSafeIssues,
  type Issue,
} from "../src/core/risk-engine.js";

const issues: Issue[] = [
  {
    id: "SMELL-001",
    title: "Remove unused variable",
    severity: "MINOR",
    type: "CODE_SMELL",
    confidence: 0.98,
    rule: "typescript:S1481",
  },
  {
    id: "BUG-002",
    title: "Possible null pointer",
    severity: "MAJOR",
    type: "BUG",
    confidence: 0.99,
  },
  {
    id: "SMELL-003",
    title: "Complex method",
    severity: "MAJOR",
    type: "CODE_SMELL",
    confidence: 0.95,
  },
];

describe("TechDebt risk engine", () => {
  it("selects only low-severity, high-confidence code smells", () => {
    const result = selectSafeIssues(issues);
    expect(result.map((issue) => issue.id)).toEqual(["SMELL-001"]);
  });

  it("does not select uncertain issues", () => {
    const result = selectSafeIssues([
      {
        id: "SMELL-004",
        title: "Uncertain issue",
        severity: "MINOR",
        type: "CODE_SMELL",
        confidence: 0.5,
      },
    ]);
    expect(result).toHaveLength(0);
  });

  it("rejects vulnerabilities and security hotspots even if minor severity", () => {
    const vuln: Issue = {
      id: "VULN-001",
      title: "Weak hash algorithm",
      severity: "MINOR",
      type: "VULNERABILITY",
      confidence: 0.99,
    };
    const hotspot: Issue = {
      id: "SEC-001",
      title: "Review regular expression",
      severity: "INFO",
      type: "SECURITY_HOTSPOT",
      confidence: 0.99,
    };

    expect(classifyRisk(vuln)).toBe("CRITICAL");
    expect(classifyRisk(hotspot)).toBe("CRITICAL");

    const assessment = assessIssue(vuln);
    expect(assessment.eligible).toBe(false);
    expect(assessment.requiresApproval).toBe(true);
    expect(assessment.reasons.join(" ")).toContain("VULNERABILITY");
  });

  it("rejects destructive or security-tagged code smells", () => {
    const result = assessIssue({
      id: "SMELL-SEC",
      title: "Refactor authentication helper",
      severity: "MINOR",
      type: "CODE_SMELL",
      confidence: 0.97,
      rule: "typescript:auth-check",
      tags: ["security"],
    });
    expect(result.eligible).toBe(false);
    expect(result.requiresApproval).toBe(true);
    expect(result.reasons.length).toBeGreaterThanOrEqual(1);
  });

  it("provides explanations for both selected and rejected issues", () => {
    const analysis = analyzeIssues(issues);
    expect(analysis.selected).toHaveLength(1);
    expect(analysis.selected[0]?.reasons[0]).toContain("Selected:");
    expect(analysis.rejected).toHaveLength(2);
    for (const rejected of analysis.rejected) {
      expect(rejected.reasons.length).toBeGreaterThan(0);
      expect(rejected.reasons[0]).toContain("Rejected:");
    }
  });

  it("supports custom allowedRules filtering", () => {
    const analysis = analyzeIssues(issues, {
      allowedRules: ["typescript:S9999"],
    });
    expect(analysis.selected).toHaveLength(0);
    expect(analysis.rejected.find((r) => r.issue.id === "SMELL-001")?.reasons.join(" ")).toContain(
      "allowedRules"
    );
  });

  it("handles non-finite confidence safely", () => {
    const assessment = assessIssue({
      id: "SMELL-NAN",
      title: "Unused import",
      severity: "INFO",
      type: "CODE_SMELL",
      confidence: Number.NaN,
    });
    expect(assessment.eligible).toBe(false);
  });

  it("scores severity and security type, and orders assessments deterministically", () => {
    const security: Issue = { id: "SEC", title: "Security issue", severity: "MINOR", type: "VULNERABILITY", confidence: 0.99 };
    const major: Issue = { id: "MAJOR", title: "Major smell", severity: "MAJOR", type: "CODE_SMELL", confidence: 0.99 };
    const minor: Issue = { id: "MINOR", title: "Minor smell", severity: "MINOR", type: "CODE_SMELL", confidence: 0.99 };
    const result = analyzeIssues([minor, major, security]);
    expect(result.assessments.map((a) => a.issue.id)).toEqual(["SEC", "MAJOR", "MINOR"]);
    expect(result.assessments.map((a) => a.score)).toEqual([70, 40, 20]);
    expect(result.assessments[0]?.reasons.join(" ")).toContain("VULNERABILITY type contributes 50");
  });

  it("uses issue id as stable tie breaker", () => {
    const result = analyzeIssues([
      { id: "Z", title: "z", severity: "MINOR", type: "CODE_SMELL", confidence: 0.95 },
      { id: "A", title: "a", severity: "MINOR", type: "CODE_SMELL", confidence: 0.95 },
    ]);
    expect(result.assessments.map((a) => a.issue.id)).toEqual(["A", "Z"]);
  });

  it("matches decisions for all six saved SonarCloud issue characteristics", () => {
    const actual = [
      { id: "AaKcnKX2q_skhfTISSA9", severity: "CRITICAL", type: "BUG", confidence: 0.75 },
      ...["AaKcnKWoq_skhfTISSA8", "AaKcnKX3q_skhfTISSA-", "AaKcnKX5q_skhfTISSA_", "AaKcnKX6q_skhfTISSBA", "AaKcnKX6q_skhfTISSBB"].map((id) => ({ id, severity: "MAJOR", type: "CODE_SMELL", confidence: 0.82 })),
    ] as const;
    const result = analyzeIssues(actual.map((item) => ({ ...item, title: "Sonar issue", severity: item.severity as Issue["severity"], type: item.type as Issue["type"] })));
    expect(result.selected).toHaveLength(0);
    const bug = result.assessments.find((a) => a.issue.id === actual[0].id)!;
    expect(bug.score).toBe(80);
    expect(bug.reasons.filter((reason) => reason.startsWith("Rejected:"))).toEqual([
      "Rejected: only CODE_SMELL issues are eligible for autonomous fixes (got BUG).",
      "Rejected: severity CRITICAL exceeds maximum allowed autonomous severity.",
      "Rejected: confidence 0.75 is below threshold 0.90.",
    ]);
    for (const item of actual.slice(1)) {
      const assessment = result.assessments.find((a) => a.issue.id === item.id)!;
      expect(assessment.score).toBe(40);
      expect(assessment.reasons.filter((reason) => reason.startsWith("Rejected:"))).toEqual([
        "Rejected: severity MAJOR exceeds maximum allowed autonomous severity.",
        "Rejected: confidence 0.82 is below threshold 0.90.",
      ]);
    }
  });

  it("enforces exact severity and confidence boundaries and rejects malformed confidence", () => {
    const make = (id: string, severity: Issue["severity"], confidence: number): Issue => ({ id, title: "Code smell", severity, type: "CODE_SMELL", confidence });
    expect(assessIssue(make("minor-boundary", "MINOR", 0.9)).eligible).toBe(true);
    expect(assessIssue(make("major-boundary", "MAJOR", 1)).reasons).toContain("Rejected: severity MAJOR exceeds maximum allowed autonomous severity.");
    expect(assessIssue(make("confidence-below", "MINOR", 0.899)).reasons).toContain("Rejected: confidence 0.90 is below threshold 0.90.");
    expect(assessIssue(make("missing-confidence", "INFO", Number.NaN)).reasons.some((reason) => reason.includes("confidence invalid"))).toBe(true);
  });
});
