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
});
