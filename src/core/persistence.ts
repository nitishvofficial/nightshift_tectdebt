import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
  /** Injectable rename implementation (used by tests to simulate replacement failure). */
  renameImpl?: (oldPath: string, newPath: string) => Promise<void>;
}

/**
 * Writes content to a temporary file in the same directory, flushes/closes it,
 * and atomically renames it into place. Cleans up temp files and preserves the
 * prior valid destination file on any error.
 */
export async function writeFileAtomic(
  destinationPath: string,
  content: string,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const resolvedDest = path.resolve(destinationPath);
  const dir = path.dirname(resolvedDest);
  await mkdir(dir, { recursive: true });

  const tmpPath = path.join(dir, `.${path.basename(resolvedDest)}.${process.pid}.${randomUUID()}.tmp`);
  const mode = options.mode ?? 0o600;
  const renameFn = options.renameImpl ?? rename;

  try {
    const handle = await open(tmpPath, "w", mode);
    try {
      const buffer = Buffer.from(content, "utf8");
      await handle.writeFile(buffer);
      try {
        await handle.sync();
      } catch (syncErr) {
        const code = (syncErr as NodeJS.ErrnoException).code;
        if (code !== "EINVAL" && code !== "EPERM" && code !== "ENOSYS") {
          throw syncErr;
        }
      }
    } finally {
      await handle.close();
    }

    // On Windows NTFS, transient EPERM/EBUSY can happen briefly if AV scans the temp file.
    for (let attempt = 0; ; attempt++) {
      try {
        await renameFn(tmpPath, resolvedDest);
        return;
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException).code;
        const retryable = process.platform === "win32" && (code === "EPERM" || code === "EBUSY");
        if (!retryable || attempt >= 3) {
          throw renameErr;
        }
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readJsonValidated<T>(
  filePath: string,
  validate: (value: unknown) => value is T
): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupted JSON state file "${filePath}": ${msg}`);
  }
  if (!validate(parsed)) {
    throw new Error(`Invalid schema in persisted state file "${filePath}".`);
  }
  return parsed;
}

export interface RepoLockMetadata {
  pid: number;
  runId: string;
  operation: string;
  repoPath: string;
  token: string;
  host: string;
  createdAt: string;
}

export interface RepoLockHandle {
  lockPath: string;
  metadata: RepoLockMetadata;
  release: () => Promise<void>;
}

export interface RepoLockOptions {
  /** Age threshold for treating unparseable or cross-host locks as stale. Default: 30 min. */
  staleMs?: number;
  /** Injectable process liveness check for deterministic tests. */
  isProcessAliveImpl?: (pid: number) => boolean;
}

export class RepoLockError extends Error {
  constructor(message: string, public readonly lockPath: string, public readonly owner?: Partial<RepoLockMetadata>) {
    super(message);
    this.name = "RepoLockError";
  }
}

export function normalizeRepoKey(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function repoLockPathFor(lockDir: string, repoPath: string): string {
  const hash = createHash("sha256").update(normalizeRepoKey(repoPath)).digest("hex").slice(0, 16);
  return path.join(path.resolve(lockDir), `repo-${hash}.lock`);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      // Process exists but belongs to another user/context.
      return true;
    }
    return false;
  }
}

function isRepoLockMetadata(value: unknown): value is RepoLockMetadata {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.pid === "number" &&
    typeof obj.runId === "string" &&
    typeof obj.operation === "string" &&
    typeof obj.repoPath === "string" &&
    typeof obj.token === "string" &&
    typeof obj.host === "string" &&
    typeof obj.createdAt === "string"
  );
}

/**
 * Acquires an exclusive local-filesystem lock scoped to `repoPath` using `open(..., "wx")`.
 * Note: Provides local single-host mutual exclusion across processes (not distributed locking).
 * Never removes a lock owned by a live process.
 */
export async function acquireRepoLock(
  lockDir: string,
  repoPath: string,
  owner: { runId: string; operation: string },
  options: RepoLockOptions = {}
): Promise<RepoLockHandle> {
  const resolvedLockDir = path.resolve(lockDir);
  await mkdir(resolvedLockDir, { recursive: true });
  const lockPath = repoLockPathFor(resolvedLockDir, repoPath);
  const staleMs = options.staleMs ?? 30 * 60 * 1000;
  const checkAlive = options.isProcessAliveImpl ?? isProcessAlive;
  const currentHost = os.hostname();

  const metadata: RepoLockMetadata = {
    pid: process.pid,
    runId: owner.runId,
    operation: owner.operation,
    repoPath: normalizeRepoKey(repoPath),
    token: randomUUID(),
    host: currentHost,
    createdAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(metadata, null, 2), "utf8");
        try {
          await handle.sync();
        } catch (syncErr) {
          const code = (syncErr as NodeJS.ErrnoException).code;
          if (code !== "EINVAL" && code !== "EPERM" && code !== "ENOSYS") {
            throw syncErr;
          }
        }
      } finally {
        await handle.close();
      }

      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          const raw = await readFile(lockPath, "utf8");
          const existing = JSON.parse(raw) as Partial<RepoLockMetadata>;
          if (existing.pid !== metadata.pid || existing.token !== metadata.token) {
            // Ownership changed — refuse to delete another process's lock.
            return;
          }
          await rm(lockPath, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          // Refuse to force-remove an unreadable lock we cannot confirm we own.
        }
      };

      return { lockPath, metadata, release };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }

      // Inspect existing lock conservatively before deciding whether it is stale.
      let existingRaw: string;
      try {
        existingRaw = await readFile(lockPath, "utf8");
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw new RepoLockError(`Repository lock exists and cannot be inspected: ${lockPath}`, lockPath);
      }

      let existing: unknown;
      try {
        existing = JSON.parse(existingRaw);
      } catch {
        throw new RepoLockError(
          `Repository lock exists with unparseable metadata (conservative refusal to break lock): ${lockPath}`,
          lockPath
        );
      }

      if (!isRepoLockMetadata(existing)) {
        throw new RepoLockError(
          `Repository lock exists with invalid metadata (conservative refusal to break lock): ${lockPath}`,
          lockPath
        );
      }

      const ageMs = Date.now() - Date.parse(existing.createdAt);
      const sameHost = existing.host === currentHost;
      if (sameHost) {
        if (checkAlive(existing.pid)) {
          throw new RepoLockError(
            `Repository is locked by live process PID ${existing.pid} (run "${existing.runId}", started ${existing.createdAt}).`,
            lockPath,
            existing
          );
        }
        // Same host and PID does not exist -> safe stale lock recovery.
        await rm(lockPath, { force: true });
        continue;
      }

      // Cross-host lock: only treat as stale if age clearly exceeds staleMs.
      if (Number.isFinite(ageMs) && ageMs >= staleMs) {
        await rm(lockPath, { force: true });
        continue;
      }
      throw new RepoLockError(
        `Repository is locked by host "${existing.host}" PID ${existing.pid} (run "${existing.runId}", started ${existing.createdAt}).`,
        lockPath,
        existing
      );
    }
  }

  throw new RepoLockError(`Failed to acquire repository lock after retries: ${lockPath}`, lockPath);
}

export async function withRepoLock<T>(
  lockDir: string,
  repoPath: string,
  owner: { runId: string; operation: string },
  fn: (lock: RepoLockHandle) => Promise<T>,
  options: RepoLockOptions = {}
): Promise<T> {
  const lock = await acquireRepoLock(lockDir, repoPath, owner, options);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
