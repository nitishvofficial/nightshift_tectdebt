import "dotenv/config";
import {
  loadSonarE2ETestConfig,
  missingSonarE2ETestConfiguration,
  parseSonarVerificationMode,
} from "../src/core/config.js";
import { runCommand } from "../src/core/process.js";
import { resolveSonarScannerInvocation } from "../src/integrations/sonarqube/client.js";

type CheckStatus = "PASS" | "FAIL" | "BLOCKED";

interface CheckResult {
  check: string;
  status: CheckStatus;
  detail: string;
}

async function checkCli(label: string, command: string, args: readonly string[]): Promise<CheckResult> {
  try {
    const res = await runCommand(command, args, { cwd: process.cwd(), timeoutMs: 15_000 });
    if (res.exitCode === 0 && !res.timedOut) {
      const firstLine = (res.stdout || res.stderr).split(/\r?\n/).find((l) => l.trim()) ?? "OK";
      return { check: label, status: "PASS", detail: firstLine.trim().slice(0, 120) };
    }
    return { check: label, status: "FAIL", detail: `exit=${res.exitCode} timedOut=${res.timedOut}` };
  } catch (err) {
    return {
      check: label,
      status: "FAIL",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  const results: CheckResult[] = [];

  // 0. Explicit verification mode validation
  try {
    const mode = parseSonarVerificationMode(process.env.SONAR_VERIFICATION_MODE);
    results.push({
      check: "Verification mode",
      status: "PASS",
      detail: `SONAR_VERIFICATION_MODE=${mode} (explicit; never silently switches)`,
    });
  } catch (err) {
    results.push({
      check: "Verification mode",
      status: "FAIL",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 1. Dedicated demo configuration (never falls back to production key)
  const missing = missingSonarE2ETestConfiguration(process.env);
  if (missing.length > 0) {
    results.push({
      check: "Demo SonarCloud config",
      status: "BLOCKED",
      detail: `Missing: ${missing.join(", ")}`,
    });
  } else {
    try {
      const e2e = loadSonarE2ETestConfig(process.env);
      results.push({
        check: "Demo SonarCloud config",
        status: "PASS",
        detail: `projectKey=${e2e.projectKey}, org=${e2e.organization}, repo=${e2e.repository} (distinct from production)`,
      });

      // 2. SonarCloud token + test project access (read-only)
      const sHeaders = {
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(`${e2e.sonarqubeToken}:`, "utf8").toString("base64")}`,
      };
      const authRes = await fetch(`${e2e.sonarqubeUrl}/api/authentication/validate`, {
        headers: sHeaders,
        signal: AbortSignal.timeout(15_000),
      });
      const authJson = (await authRes.json().catch(() => ({}))) as { valid?: boolean };
      const compRes = await fetch(
        `${e2e.sonarqubeUrl}/api/components/show?component=${encodeURIComponent(e2e.projectKey)}`,
        { headers: sHeaders, signal: AbortSignal.timeout(15_000) }
      );
      results.push({
        check: "SonarCloud auth & test project",
        status: authRes.ok && authJson.valid && compRes.ok ? "PASS" : "FAIL",
        detail: `auth=${authRes.status} valid=${authJson.valid ?? false} project=${compRes.status}`,
      });

      // 3. GitHub repo access & PR #1 status (read-only)
      const ghToken = process.env.GITHUB_TOKEN;
      const ghApi = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
      if (!ghToken) {
        results.push({ check: "GitHub access", status: "BLOCKED", detail: "GITHUB_TOKEN missing" });
      } else {
        const [owner, repo] = e2e.repository.split("/");
        const gHeaders = {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${ghToken}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "techdebt-demo-preflight",
        };
        const repoRes = await fetch(
          `${ghApi}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}`,
          { headers: gHeaders, signal: AbortSignal.timeout(15_000) }
        );
        const repoJson = (await repoRes.json().catch(() => ({}))) as {
          default_branch?: string;
          permissions?: { push?: boolean; pull?: boolean };
        };
        const prRes = await fetch(
          `${ghApi}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}/pulls?state=open&per_page=5`,
          { headers: gHeaders, signal: AbortSignal.timeout(15_000) }
        );
        const prs = (await prRes.json().catch(() => [])) as Array<{ number?: number }>;
        results.push({
          check: "GitHub repo & PR access",
          status: repoRes.ok && prRes.ok ? "PASS" : "FAIL",
          detail: `repo=${repoRes.status} defaultBranch=${repoJson.default_branch ?? "?"} rolePush=${repoJson.permissions?.push ?? false} openPrs=${Array.isArray(prs) ? prs.length : "?"}`,
        });
      }
    } catch (err) {
      results.push({
        check: "Demo SonarCloud config",
        status: "FAIL",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. Local runtimes & CLIs (no LLM provider calls to avoid burning quota)
  const scannerCommand = process.env.TECHDEBT_SONAR_SCANNER_COMMAND ?? "sonar-scanner";
  const scannerInv = resolveSonarScannerInvocation(scannerCommand, ["--version"], process.cwd());
  results.push(await checkCli("Node.js", "node", ["--version"]));
  results.push(await checkCli("Git", "git", ["--version"]));
  results.push(await checkCli("Java", "java", ["-version"]));
  results.push(await checkCli("SonarScanner (shell-free)", scannerInv.command, scannerInv.args));
  results.push(await checkCli("Tirion CLI", process.env.TIRION_COMMAND ?? "tirion", ["--version"]));
  results.push(await checkCli("Tirion config validate", process.env.TIRION_COMMAND ?? "tirion", ["config", "validate"]));

  console.log("=== TechDebt Phase 7 Demo Preflight (No Credentials Printed) ===");
  for (const r of results) {
    console.log(`[${r.status}] ${r.check}: ${r.detail}`);
  }

  if (results.some((r) => r.status !== "PASS")) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Preflight failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
