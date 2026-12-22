import path from "node:path";

export type SonarVerificationMode = "branch" | "pull_request";

export interface TechDebtConfig {
  sonarqubeUrl: string;
  sonarqubeToken?: string;
  sonarqubeProjectKey?: string;
  sonarqubeOrganization?: string;
  sonarScannerCommand: string;
  sonarVerificationMode: SonarVerificationMode;
  targetRepoPath: string;
  targetBaseBranch: string;
  tirionCommand: string;
  tirionTimeoutMs: number;
  githubToken?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubApiUrl: string;
  runsDir: string;
  reportsDir: string;
  testCommand: string;
  testTimeoutMs: number;
  buildCommand: string;
  buildTimeoutMs: number;
}

export function parseSonarVerificationMode(raw?: string): SonarVerificationMode {
  if (!raw || !raw.trim()) {
    return "branch";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "branch" || normalized === "pull_request") {
    return normalized;
  }
  throw new Error(
    `Invalid SONAR_VERIFICATION_MODE "${raw.trim()}". Expected "branch" or "pull_request".`
  );
}

export function validateVerificationModeConfig(
  config: Pick<
    TechDebtConfig,
    "sonarVerificationMode" | "sonarqubeProjectKey" | "githubOwner" | "githubRepo" | "githubToken"
  >
): string[] {
  const missing: string[] = [];
  if (!config.sonarqubeProjectKey) {
    missing.push("SONARQUBE_PROJECT_KEY");
  }
  if (config.sonarVerificationMode === "pull_request") {
    if (!config.githubOwner) missing.push("GITHUB_OWNER");
    if (!config.githubRepo) missing.push("GITHUB_REPO");
    if (!config.githubToken) missing.push("GITHUB_TOKEN");
  }
  return missing;
}

export function missingSonarScanConfiguration(config: Pick<TechDebtConfig, "sonarqubeProjectKey" | "sonarqubeToken" | "sonarqubeOrganization">): string[] {
  return ([
    ["SONARQUBE_PROJECT_KEY", config.sonarqubeProjectKey],
    ["SONARQUBE_TOKEN", config.sonarqubeToken],
    ["SONARQUBE_ORGANIZATION", config.sonarqubeOrganization],
  ] as const).filter(([, value]) => !value).map(([name]) => name);
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): TechDebtConfig {
  const cwd = process.cwd();
  return {
    sonarqubeUrl: (env.SONARQUBE_URL ?? "https://sonarcloud.io").replace(/\/+$/, ""),
    sonarqubeToken: env.SONARQUBE_TOKEN || undefined,
    sonarqubeProjectKey: env.SONARQUBE_PROJECT_KEY || undefined,
    sonarqubeOrganization: env.SONARQUBE_ORGANIZATION || undefined,
    sonarScannerCommand: env.TECHDEBT_SONAR_SCANNER_COMMAND ?? "sonar-scanner",
    sonarVerificationMode: parseSonarVerificationMode(env.SONAR_VERIFICATION_MODE),
    targetRepoPath: path.resolve(cwd, env.TARGET_REPO_PATH ?? "."),
    targetBaseBranch: env.TARGET_BASE_BRANCH ?? "main",
    tirionCommand: env.TIRION_COMMAND ?? "tirion",
    tirionTimeoutMs: parsePositiveInt(env.TIRION_TIMEOUT_MS, 180_000),
    githubToken: env.GITHUB_TOKEN || undefined,
    githubOwner: env.GITHUB_OWNER || undefined,
    githubRepo: env.GITHUB_REPO || undefined,
    githubApiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
    runsDir: path.resolve(cwd, env.TECHDEBT_RUNS_DIR ?? "runs"),
    reportsDir: path.resolve(cwd, env.TECHDEBT_REPORTS_DIR ?? "reports"),
    testCommand: env.TECHDEBT_TEST_COMMAND ?? "npm test",
    testTimeoutMs: parsePositiveInt(env.TECHDEBT_TEST_TIMEOUT_MS, 120_000),
    buildCommand: env.TECHDEBT_BUILD_COMMAND ?? "npm run build",
    buildTimeoutMs: parsePositiveInt(env.TECHDEBT_BUILD_TIMEOUT_MS, 120_000),
  };
}

export interface SonarE2ETestConfig {
  sonarqubeUrl: string;
  sonarqubeToken: string;
  projectKey: string;
  organization: string;
  repository: string;
  scannerCommand: string;
}

export function missingSonarE2ETestConfiguration(env: NodeJS.ProcessEnv = process.env): string[] {
  return (
    [
      ["SONAR_E2E_TEST_PROJECT_KEY", env.SONAR_E2E_TEST_PROJECT_KEY],
      ["SONAR_E2E_TEST_ORGANIZATION", env.SONAR_E2E_TEST_ORGANIZATION],
      ["SONAR_E2E_TEST_REPOSITORY", env.SONAR_E2E_TEST_REPOSITORY],
      ["SONARQUBE_TOKEN", env.SONARQUBE_TOKEN],
    ] as const
  )
    .filter(([, value]) => !value || !value.trim())
    .map(([name]) => name);
}

/**
 * Loads dedicated disposable SonarCloud E2E test project configuration.
 * Fails closed: never falls back to SONARQUBE_PROJECT_KEY and rejects matching production keys.
 */
export function loadSonarE2ETestConfig(env: NodeJS.ProcessEnv = process.env): SonarE2ETestConfig {
  const missing = missingSonarE2ETestConfiguration(env);
  if (missing.length > 0) {
    throw new Error(
      `Dedicated SonarCloud E2E test configuration is incomplete. Missing: ${missing.join(", ")}. Never falling back to SONARQUBE_PROJECT_KEY.`
    );
  }

  const projectKey = env.SONAR_E2E_TEST_PROJECT_KEY!.trim();
  const productionKey = env.SONARQUBE_PROJECT_KEY?.trim();
  if (productionKey && projectKey.toLowerCase() === productionKey.toLowerCase()) {
    throw new Error(
      "SONAR_E2E_TEST_PROJECT_KEY must differ from production SONARQUBE_PROJECT_KEY. Refusing to target production SonarCloud project."
    );
  }

  return {
    sonarqubeUrl: (env.SONARQUBE_URL ?? "https://sonarcloud.io").replace(/\/+$/, ""),
    sonarqubeToken: env.SONARQUBE_TOKEN!.trim(),
    projectKey,
    organization: env.SONAR_E2E_TEST_ORGANIZATION!.trim(),
    repository: env.SONAR_E2E_TEST_REPOSITORY!.trim(),
    scannerCommand: env.TECHDEBT_SONAR_SCANNER_COMMAND ?? "sonar-scanner",
  };
}

/**
 * Ensures a relative file path resolves strictly inside `repoRoot`.
 * Throws if path traversal escapes the repository directory.
 */
export function resolveRepoPath(repoRoot: string, relativePath: string): string {
  const normalizedRoot = path.resolve(repoRoot);
  const resolved = path.resolve(normalizedRoot, relativePath);
  const rel = path.relative(normalizedRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path "${relativePath}" escapes target repository "${normalizedRoot}".`);
  }
  return resolved;
}
