import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { loadConfig, missingSonarScanConfiguration, validateVerificationModeConfig } from "./core/config.js";
import { analyzeIssues } from "./core/risk-engine.js";
import { SonarQubeClient } from "./integrations/sonarqube/client.js";
import {
  TechDebtOrchestrator,
  buildDefaultDependencies,
  runMaintenanceCampaign,
} from "./workflows/maintenance-workflow.js";

function parseArgs(argv: string[]): { command: string; runId?: string } {
  const command = argv[0] ?? "help";
  if (command === "resume") {
    return { command, runId: argv[1] };
  }
  return { command };
}

async function main(): Promise<void> {
  const { command, runId } = parseArgs(process.argv.slice(2));
  const config = loadConfig();

  const sonarClient = config.sonarqubeProjectKey
    ? new SonarQubeClient({
        baseUrl: config.sonarqubeUrl,
        token: config.sonarqubeToken,
        projectKey: config.sonarqubeProjectKey,
        organization: config.sonarqubeOrganization,
        scannerCommand: config.sonarScannerCommand,
      })
    : undefined;

  if (command === "scan") {
    const missing = missingSonarScanConfiguration(config);
    if (missing.length > 0 || !sonarClient) {
      console.error(`Missing required SonarQube configuration: ${missing.join(", ") || "SONARQUBE_PROJECT_KEY"}. See .env.example.`);
      process.exitCode = 1;
      return;
    }
    const issues = await sonarClient.fetchIssues({ resolved: false });
    const analysis = analyzeIssues(issues);
    await mkdir(config.reportsDir, { recursive: true });
    const reportPath = `${config.reportsDir}/sonar-scan-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    const report = {
      projectKey: config.sonarqubeProjectKey,
      scannedAt: new Date().toISOString(),
      issueCount: issues.length,
      assessments: analysis.assessments.map(({ issue, risk, score, eligible, requiresApproval, reasons }) => ({
        issue: { id: issue.id, title: issue.title, severity: issue.severity, type: issue.type, confidence: issue.confidence, rule: issue.rule, filePath: issue.filePath, line: issue.line, status: issue.status },
        risk, score, eligible, requiresApproval, reasons,
      })),
    };
    await writeFile(reportPath, JSON.stringify(report, null, 2), { encoding: "utf8", mode: 0o600 });
    console.log(
      JSON.stringify(
        {
          discovered: issues.length,
          selected: analysis.selected.length,
          rejected: analysis.rejected.length,
          reportPath,
          selectedIds: analysis.selected.map((i) => i.id),
          assessments: analysis.assessments.map(({ issue, risk, score, eligible, requiresApproval, reasons }) => ({
            issue: {
              id: issue.id,
              title: issue.title,
              severity: issue.severity,
              type: issue.type,
              confidence: issue.confidence,
              rule: issue.rule,
              filePath: issue.filePath,
              line: issue.line,
            },
            risk,
            score,
            eligible,
            requiresApproval,
            reasons,
          })),
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "run") {
    const missingMode = validateVerificationModeConfig(config);
    if (missingMode.length > 0) {
      console.error(
        `Missing required configuration for SONAR_VERIFICATION_MODE=${config.sonarVerificationMode}: ${missingMode.join(", ")}.`
      );
      process.exitCode = 1;
      return;
    }
    const id = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const orchestrator = new TechDebtOrchestrator(config.runsDir);
    const deps = buildDefaultDependencies({
      sonarClient,
      tirionCommand: config.tirionCommand,
      tirionTimeoutMs: config.tirionTimeoutMs,
      testCommand: config.testCommand,
      testTimeoutMs: config.testTimeoutMs,
      buildCommand: config.buildCommand,
      buildTimeoutMs: config.buildTimeoutMs,
      sonarVerificationMode: config.sonarVerificationMode,
      githubToken: config.githubToken,
      githubOwner: config.githubOwner,
      githubRepo: config.githubRepo,
      githubApiUrl: config.githubApiUrl,
    });

    const result = await orchestrator.run(
      {
        runId: id,
        repoPath: config.targetRepoPath,
        baseBranch: config.targetBaseBranch,
        runsDir: config.runsDir,
        reportsDir: config.reportsDir,
        verificationMode: config.sonarVerificationMode,
      },
      deps
    );

    console.log(`Run ID: ${result.runId}`);
    console.log(`Status: ${result.runOutput.status}`);
    console.log(`Report (MD): ${result.reportPaths.markdownPath}`);
    console.log(`Report (JSON): ${result.reportPaths.jsonPath}`);
    console.log(`Checkpoint Store: ${result.storePath}`);
    console.log(`Audit Log: ${result.auditPath}`);
    return;
  }

  if (command === "resume") {
    if (!runId) {
      console.error("Usage: tsx src/index.ts resume <runId>");
      process.exitCode = 1;
      return;
    }
    const orchestrator = new TechDebtOrchestrator(config.runsDir);
    const deps = buildDefaultDependencies({
      sonarClient,
      tirionCommand: config.tirionCommand,
      tirionTimeoutMs: config.tirionTimeoutMs,
      testCommand: config.testCommand,
      testTimeoutMs: config.testTimeoutMs,
      buildCommand: config.buildCommand,
      buildTimeoutMs: config.buildTimeoutMs,
      sonarVerificationMode: config.sonarVerificationMode,
      githubToken: config.githubToken,
      githubOwner: config.githubOwner,
      githubRepo: config.githubRepo,
      githubApiUrl: config.githubApiUrl,
    });

    const result = await orchestrator.resume(
      runId,
      {
        runId,
        repoPath: config.targetRepoPath,
        baseBranch: config.targetBaseBranch,
        runsDir: config.runsDir,
        reportsDir: config.reportsDir,
        verificationMode: config.sonarVerificationMode,
      },
      deps
    );

    console.log(`Resumed Run ID: ${result.runId}`);
    console.log(`Status: ${result.runOutput.status}`);
    console.log(`Report (MD): ${result.reportPaths.markdownPath}`);
    return;
  }

  if (command === "campaign") {
    const missingMode = validateVerificationModeConfig(config);
    if (missingMode.length > 0) {
      console.error(
        `Missing required configuration for SONAR_VERIFICATION_MODE=${config.sonarVerificationMode}: ${missingMode.join(", ")}.`
      );
      process.exitCode = 1;
      return;
    }
    const campaignId = `campaign-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const deps = buildDefaultDependencies({
      sonarClient,
      tirionCommand: config.tirionCommand,
      tirionTimeoutMs: config.tirionTimeoutMs,
      testCommand: config.testCommand,
      testTimeoutMs: config.testTimeoutMs,
      buildCommand: config.buildCommand,
      buildTimeoutMs: config.buildTimeoutMs,
      sonarVerificationMode: config.sonarVerificationMode,
      githubToken: config.githubToken,
      githubOwner: config.githubOwner,
      githubRepo: config.githubRepo,
      githubApiUrl: config.githubApiUrl,
    });
    const result = await runMaintenanceCampaign(
      {
        campaignId,
        repoPath: config.targetRepoPath,
        baseBranch: config.targetBaseBranch,
        runsDir: config.runsDir,
        reportsDir: config.reportsDir,
        verificationMode: config.sonarVerificationMode,
      },
      deps
    );
    console.log(`Campaign ID: ${result.campaignId}`);
    console.log(`Status: ${result.status}`);
    console.log(`Discovered: ${result.discoveredCount} | Selected: ${result.selectedCount} | Rejected: ${result.rejectedCount}`);
    console.log(`Report (MD): ${result.reportPaths.markdownPath}`);
    console.log(`Report (JSON): ${result.reportPaths.jsonPath}`);
    console.log(`State: ${result.statePath}`);
    return;
  }

  console.log("TechDebt — Autonomous Codebase Maintenance Crew");
  console.log("Commands:");
  console.log("  npm run dev -- scan              Scan SonarQube project and classify issues");
  console.log("  npm run dev -- run               Run full 11-stage Omega maintenance workflow");
  console.log("  npm run dev -- campaign          Run multi-issue isolated autonomous maintenance campaign");
  console.log("  npm run dev -- resume <runId>    Resume an interrupted workflow from its last checkpoint");
}

main().catch((error) => {
  console.error("TechDebt failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
