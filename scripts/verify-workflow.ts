import "dotenv/config";
import { tool, workflowToMermaid } from "@future-agi/omega-core";
import { loadConfig } from "../src/core/config.js";
import { runCommand } from "../src/core/process.js";
import { createTechDebtWorkflow } from "../src/integrations/omega/orchestrator.js";
import { resolveSonarScannerInvocation } from "../src/integrations/sonarqube/client.js";

async function checkBinary(name: string, args: string[]): Promise<string> {
  try {
    const res = await runCommand(name, args, { cwd: process.cwd(), timeoutMs: 10_000 });
    return res.exitCode === 0 ? "OK" : `EXIT ${res.exitCode}`;
  } catch {
    return "MISSING";
  }
}

function noopTool(name: string) {
  return tool({
    name,
    description: name,
    inputSchema: {},
    execute: async () => ({}),
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const scannerInvocation = resolveSonarScannerInvocation(
    config.sonarScannerCommand,
    ["--version"],
    process.cwd()
  );

  const binaries = {
    node: await checkBinary("node", ["--version"]),
    java: await checkBinary("java", ["-version"]),
    git: await checkBinary("git", ["--version"]),
    tirion: await checkBinary(config.tirionCommand, ["--version"]),
    sonarScanner: await checkBinary(scannerInvocation.command, scannerInvocation.args),
  };

  const envStatus = {
    SONARQUBE_PROJECT_KEY: Boolean(config.sonarqubeProjectKey),
    SONARQUBE_ORGANIZATION: Boolean(config.sonarqubeOrganization),
    SONARQUBE_TOKEN: Boolean(config.sonarqubeToken),
    GITHUB_OWNER: Boolean(config.githubOwner),
    GITHUB_REPO: Boolean(config.githubRepo),
    GITHUB_TOKEN: Boolean(config.githubToken),
  };

  const workflow = createTechDebtWorkflow({
    scanRepo: noopTool("scan_repository"),
    analyzeDebt: noopTool("analyze_debt"),
    selectIssues: noopTool("select_issues"),
    planFix: noopTool("plan_fix"),
    executeTirion: noopTool("execute_tirion"),
    runTests: noopTool("run_tests"),
    inspectDiff: noopTool("inspect_diff"),
    reanalyzeSonar: noopTool("reanalyze_sonar"),
    verifyResult: noopTool("verify_result"),
    generateReport: noopTool("generate_report"),
  });

  console.log("=== TechDebt Readiness Check ===");
  console.log("Binaries:", JSON.stringify(binaries, null, 2));
  console.log("Env configured:", JSON.stringify(envStatus, null, 2));
  console.log(`Workflow: ${workflow.id} (${workflow.nodes.length} nodes, ${workflow.edges.length} edges)`);
  console.log("\n=== Mermaid Diagram ===");
  console.log(workflowToMermaid(workflow, { direction: "TD", includeConditions: true }));
}

main().catch((error) => {
  console.error("Readiness check failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
