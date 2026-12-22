import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBaseRuntimeEnv,
  buildSonarScannerEnv,
  buildTestEnv,
  buildTirionEnv,
} from "../src/core/env.js";
import {
  RepoLockError,
  acquireRepoLock,
  normalizeRepoKey,
  readJsonValidated,
  repoLockPathFor,
  withRepoLock,
  writeFileAtomic,
} from "../src/core/persistence.js";
import { runCommand } from "../src/core/process.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("S-1: Least-privilege subprocess environment allowlists", () => {
  const fullEnv: NodeJS.ProcessEnv = {
    Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs",
    SystemRoot: "C:\\Windows",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    USERPROFILE: "C:\\Users\\demo",
    APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    TEMP: "C:\\Temp",
    JAVA_HOME: "C:\\Java\\jdk-17",
    TIRION_COMMAND: "tirion",
    SONAR_SCANNER_OPTS: "-Xmx512m",
    GITHUB_TOKEN: "ghp_secret_should_never_leak",
    SONARQUBE_TOKEN: "sqp_secret_should_never_leak",
    SONAR_TOKEN: "sqp_legacy_should_never_leak",
    AWS_SECRET_ACCESS_KEY: "aws_secret",
    OPENAI_API_KEY: "sk-secret",
  };

  it("strips all credentials from base, test, and Tirion envs while preserving Windows runtime vars", () => {
    for (const env of [buildBaseRuntimeEnv(fullEnv), buildTestEnv(fullEnv), buildTirionEnv(fullEnv)]) {
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.SONARQUBE_TOKEN).toBeUndefined();
      expect(env.SONAR_TOKEN).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.Path).toBe(fullEnv.Path);
      expect(env.SystemRoot).toBe(fullEnv.SystemRoot);
      expect(env.ComSpec).toBe(fullEnv.ComSpec);
      expect(env.USERPROFILE).toBe(fullEnv.USERPROFILE);
      expect(env.APPDATA).toBe(fullEnv.APPDATA);
      expect(env.LOCALAPPDATA).toBe(fullEnv.LOCALAPPDATA);
      expect(env.TEMP).toBe(fullEnv.TEMP);
    }

    expect(buildTestEnv(fullEnv).NODE_ENV).toBe("test");
    expect(buildTirionEnv(fullEnv).TIRION_COMMAND).toBe("tirion");
  });

  it("passes only SONAR_TOKEN (never GITHUB_TOKEN or unrelated secrets) to SonarScanner", () => {
    const env = buildSonarScannerEnv(fullEnv, "explicit_sonar_token");
    expect(env.SONAR_TOKEN).toBe("explicit_sonar_token");
    expect(env.JAVA_HOME).toBe(fullEnv.JAVA_HOME);
    expect(env.SONAR_SCANNER_OPTS).toBe("-Xmx512m");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.SONARQUBE_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();

    const envNoToken = buildSonarScannerEnv(fullEnv);
    expect(envNoToken.SONAR_TOKEN).toBeUndefined();
  });

  it("excludes secrets in a real spawned Node.js child process", async () => {
    const prevGh = process.env.GITHUB_TOKEN;
    const prevSonar = process.env.SONARQUBE_TOKEN;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.GITHUB_TOKEN = "ghp_real_child_check";
    process.env.SONARQUBE_TOKEN = "sqp_real_child_check";
    process.env.AWS_SECRET_ACCESS_KEY = "aws_real_child_check";

    try {
      const res = await runCommand(
        process.execPath,
        [
          "-e",
          "console.log(JSON.stringify({ gh: process.env.GITHUB_TOKEN ?? null, sonar: process.env.SONARQUBE_TOKEN ?? null, aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, hasPath: Boolean(process.env.PATH || process.env.Path) }))",
        ],
        { cwd: process.cwd(), env: buildTestEnv(process.env), timeoutMs: 10_000 }
      );
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        gh: null,
        sonar: null,
        aws: null,
        hasPath: true,
      });
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevSonar === undefined) delete process.env.SONARQUBE_TOKEN;
      else process.env.SONARQUBE_TOKEN = prevSonar;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }
  });
});

describe("R-1: Atomic persistence and cross-process repository locking", () => {
  it("writes files atomically without leaving temp files and preserves previous valid file on rename failure", async () => {
    const dir = await makeTempDir("techdebt-atomic-");
    const target = path.join(dir, "state.json");

    await writeFileAtomic(target, JSON.stringify({ version: 1 }));
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ version: 1 });
    expect(await readdir(dir)).toEqual(["state.json"]);

    await expect(
      writeFileAtomic(target, JSON.stringify({ version: 2 }), {
        renameImpl: async () => {
          throw new Error("Simulated rename failure");
        },
      })
    ).rejects.toThrow("Simulated rename failure");

    // Previous valid file intact and no abandoned .tmp file left behind.
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ version: 1 });
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  it("validates persisted JSON state and reports corruption clearly", async () => {
    const dir = await makeTempDir("techdebt-jsonval-");
    const missing = path.join(dir, "missing.json");
    const isValid = (v: unknown): v is { ok: boolean } =>
      Boolean(v && typeof v === "object" && typeof (v as Record<string, unknown>).ok === "boolean");

    expect(await readJsonValidated(missing, isValid)).toBeUndefined();

    const corrupt = path.join(dir, "corrupt.json");
    await writeFile(corrupt, "{not-valid-json", "utf8");
    await expect(readJsonValidated(corrupt, isValid)).rejects.toThrow(/Corrupted JSON state file/);

    const badSchema = path.join(dir, "bad-schema.json");
    await writeFile(badSchema, JSON.stringify({ ok: "wrong-type" }), "utf8");
    await expect(readJsonValidated(badSchema, isValid)).rejects.toThrow(/Invalid schema/);
  });

  it("prevents duplicate concurrent locks, releases cleanly on error, recovers stale dead-PID locks, and protects ownership", async () => {
    const lockDir = await makeTempDir("techdebt-locks-");
    const repoPath = path.join(lockDir, "SampleRepo");

    // Case-insensitive normalization on Windows ensures consistent lock key.
    if (process.platform === "win32") {
      expect(normalizeRepoKey(repoPath)).toBe(normalizeRepoKey(repoPath.toUpperCase()));
      expect(repoLockPathFor(lockDir, repoPath)).toBe(repoLockPathFor(lockDir, repoPath.toUpperCase()));
    }

    const first = await acquireRepoLock(lockDir, repoPath, { runId: "run-1", operation: "campaign" });
    await expect(
      acquireRepoLock(lockDir, repoPath, { runId: "run-2", operation: "campaign" })
    ).rejects.toThrow(RepoLockError);

    // Ownership protection: overwrite lock with another owner token and confirm first.release() refuses to delete it.
    const originalRaw = await readFile(first.lockPath, "utf8");
    const foreignLock = { ...JSON.parse(originalRaw), pid: 999999, token: "foreign-token" };
    await writeFile(first.lockPath, JSON.stringify(foreignLock), "utf8");
    await first.release();
    expect(JSON.parse(await readFile(first.lockPath, "utf8")).token).toBe("foreign-token");

    // Stale dead-PID lock is recovered safely.
    const recovered = await acquireRepoLock(
      lockDir,
      repoPath,
      { runId: "run-3", operation: "run" },
      { isProcessAliveImpl: () => false }
    );
    expect(recovered.metadata.runId).toBe("run-3");
    await recovered.release();

    // Conservative refusal on unparseable lock file.
    await writeFile(recovered.lockPath, "{broken", "utf8");
    await expect(
      acquireRepoLock(lockDir, repoPath, { runId: "run-4", operation: "run" })
    ).rejects.toThrow(/unparseable metadata/i);
    await rm(recovered.lockPath, { force: true });

    // withRepoLock always releases on thrown error.
    await expect(
      withRepoLock(lockDir, repoPath, { runId: "run-err", operation: "run" }, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    const afterError = await acquireRepoLock(lockDir, repoPath, { runId: "run-5", operation: "run" });
    await afterError.release();
  });

  it("blocks a second OS process from acquiring a lock held by a live parent process", async () => {
    const lockDir = await makeTempDir("techdebt-xproc-lock-");
    const repoPath = path.join(lockDir, "repo");
    const lock = await acquireRepoLock(lockDir, repoPath, { runId: "parent-run", operation: "campaign" });

    try {
      const childScript = [
        `import { acquireRepoLock } from ${JSON.stringify(new URL("../src/core/persistence.ts", import.meta.url).href)};`,
        `try { await acquireRepoLock(${JSON.stringify(lockDir)}, ${JSON.stringify(repoPath)}, { runId: "child-run", operation: "campaign" }); console.log("ACQUIRED"); process.exit(2); }`,
        `catch (e) { console.log(e.name + ":" + e.message); process.exit(0); }`,
      ].join(" ");
      const res = await runCommand(
        process.execPath,
        ["--import", "tsx", "-e", childScript],
        { cwd: process.cwd(), env: buildBaseRuntimeEnv(process.env), timeoutMs: 15_000 }
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("RepoLockError:");
      expect(res.stdout).toContain("parent-run");
    } finally {
      await lock.release();
    }
  });
});
