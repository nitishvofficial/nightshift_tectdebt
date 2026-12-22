import path from "node:path";

export interface TechDebtConfig {
  sonarqubeUrl: string;
  sonarqubeToken?: string;
  sonarqubeProjectKey?: string;
  sonarqubeOrganization?: string;
  sonarScannerCommand: string;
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
