import { randomUUID } from "node:crypto";
import { loadConfig } from "./core/config.js";
import { analyzeIssues } from "./core/risk-engine.js";
import { SonarQubeClient } from "./integrations/sonarqube/client.js";
import {
  TechDebtOrchestrator,
  buildDefaultDependencies,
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
    if (!sonarClient) {
      console.error("SONARQUBE_PROJECT_KEY is required for scan mode. See .env.example.");
      process.exitCode = 1;
      return;
    }
    const issues = await sonarClient.fetchIssues({ resolved: false });
    const analysis = analyzeIssues(issues);
    console.log(
      JSON.stringify(
        {
          discovered: issues.length,
          selected: analysis.selected.length,
          rejected: analysis.rejected.length,
          selectedIds: analysis.selected.map((i) => i.id),
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "run") {
    const id = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const orchestrator = new TechDebtOrchestrator(config.runsDir);
    const deps = buildDefaultDependencies({
      sonarClient,
      tirionCommand: config.tirionCommand,
      tirionTimeoutMs: config.tirionTimeoutMs,
      testCommand: config.testCommand,
      testTimeoutMs: config.testTimeoutMs,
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
      },
      deps
    );

    console.log(`Resumed Run ID: ${result.runId}`);
    console.log(`Status: ${result.runOutput.status}`);
    console.log(`Report (MD): ${result.reportPaths.markdownPath}`);
    return;
  }

  console.log("TechDebt — Autonomous Codebase Maintenance Crew");
  console.log("Commands:");
  console.log("  npm run dev -- scan              Scan SonarQube project and classify issues");
  console.log("  npm run dev -- run               Run full 11-stage Omega maintenance workflow");
  console.log("  npm run dev -- resume <runId>    Resume an interrupted workflow from its last checkpoint");
}

main().catch((error) => {
  console.error("TechDebt failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
