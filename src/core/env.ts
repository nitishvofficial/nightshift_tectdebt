const BASE_RUNTIME_ALLOWLIST = new Set([
  "path",
  "home",
  "homedrive",
  "homepath",
  "userprofile",
  "appdata",
  "localappdata",
  "temp",
  "tmp",
  "tmpdir",
  "systemroot",
  "systemdrive",
  "windir",
  "comspec",
  "pathext",
  "os",
  "processor_architecture",
  "number_of_processors",
  "programdata",
  "programfiles",
  "programfiles(x86)",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "public",
  "user",
  "username",
  "userdomain",
  "lang",
  "lc_all",
  "lc_ctype",
  "tz",
  "node_env",
  "npm_config_cache",
  "xdg_config_home",
  "xdg_data_home",
  "xdg_cache_home",
  "ci",
  "term",
  "colorterm",
]);

function copyAllowedKeys(
  source: NodeJS.ProcessEnv,
  allowedKeys: ReadonlySet<string>
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowedKeys.has(key.toLowerCase())) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Builds a minimal, secret-free runtime environment for subprocesses.
 * Explicitly excludes GITHUB_TOKEN, SONARQUBE_TOKEN, SONAR_TOKEN, and unrelated credentials.
 */
export function buildBaseRuntimeEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return copyAllowedKeys(source, BASE_RUNTIME_ALLOWLIST);
}

/**
 * Least-privilege environment for repository test and build commands.
 * Preserves Node/Git/Windows runtime variables and excludes API credentials.
 */
export function buildTestEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildBaseRuntimeEnv(source);
  if (env.NODE_ENV === undefined) {
    env.NODE_ENV = "test";
  }
  return env;
}

/**
 * Least-privilege environment for the Tirion coding worker CLI.
 * Tirion reads its own user config from APPDATA/LOCALAPPDATA/USERPROFILE/XDG_CONFIG_HOME.
 * GitHub and SonarCloud tokens are explicitly stripped.
 */
export function buildTirionEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildBaseRuntimeEnv(source);
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.toLowerCase().startsWith("tirion_")) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Least-privilege environment for SonarScanner CLI execution.
 * Includes Java runtime settings and only SONAR_TOKEN (never GITHUB_TOKEN or unrelated secrets).
 */
export function buildSonarScannerEnv(
  source: NodeJS.ProcessEnv = process.env,
  sonarToken?: string
): NodeJS.ProcessEnv {
  const sonarAllowlist = new Set([
    ...BASE_RUNTIME_ALLOWLIST,
    "java_home",
    "sonar_scanner_opts",
    "sonar_scanner_debug_opts",
    "sonar_scanner_home",
  ]);
  const env = copyAllowedKeys(source, sonarAllowlist);
  const resolvedToken = sonarToken?.trim();
  if (resolvedToken) {
    env.SONAR_TOKEN = resolvedToken;
  }
  return env;
}

/**
 * Least-privilege environment for Git subprocesses (no GitHub/Sonar tokens unless explicitly needed).
 */
export function buildGitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildBaseRuntimeEnv(source);
}

/**
 * Least-privilege per-subprocess environment for authenticated Git pushes.
 * Never mutates global process.env, so concurrent pushes stay strictly isolated.
 */
export function buildGitPushEnv(
  source: NodeJS.ProcessEnv = process.env,
  githubToken?: string,
  extraGitConfig?: Record<string, string>
): NodeJS.ProcessEnv {
  const env = buildGitEnv(source);
  env.GIT_TERMINAL_PROMPT = "0";
  const entries: Array<[string, string]> = [];
  const token = githubToken?.trim();
  if (token) {
    const basicAuth = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    entries.push(["http.https://github.com/.extraheader", `AUTHORIZATION: basic ${basicAuth}`]);
  }
  if (extraGitConfig) {
    for (const [key, value] of Object.entries(extraGitConfig)) {
      if (key.trim() && value !== undefined) {
        entries.push([key, value]);
      }
    }
  }
  if (entries.length > 0) {
    env.GIT_CONFIG_COUNT = String(entries.length);
    entries.forEach(([key, value], idx) => {
      env[`GIT_CONFIG_KEY_${idx}`] = key;
      env[`GIT_CONFIG_VALUE_${idx}`] = value;
    });
  }
  return env;
}
