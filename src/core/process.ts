import { spawn } from "node:child_process";

export interface CommandOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  signal?: AbortSignal;
}

export interface CommandResult {
  command: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated?: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 1_000_000;
const TERMINATE_GRACE_MS = 1_500;
const TASKKILL_TIMEOUT_MS = 5_000;

export function validateArgs(command: string, args: readonly string[]): void {
  if (!command || command.trim().length === 0) {
    throw new Error("Subprocess command must be a non-empty string.");
  }
  if (command.includes("\0")) {
    throw new Error("Subprocess command contains a null byte.");
  }
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new TypeError("All subprocess arguments must be strings.");
    }
    if (arg.includes("\0")) {
      throw new Error("Subprocess argument contains a null byte.");
    }
  }
}

/**
 * Terminates a spawned subprocess and its descendants safely without shell execution.
 * - Windows: invokes `taskkill /PID <pid> /T /F` strictly scoped to the spawned PID tree.
 * - POSIX: signals the detached process group (`-pid`), falling back to direct PID kill.
 */
export function terminateProcessTree(pid: number | undefined, force = false): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      const killTimer = setTimeout(() => {
        try {
          killer.kill("SIGKILL");
        } catch {}
      }, TASKKILL_TIMEOUT_MS);
      killTimer.unref();
      killer.on("error", () => {
        clearTimeout(killTimer);
        try {
          process.kill(pid);
        } catch {}
      });
      killer.on("close", () => {
        clearTimeout(killTimer);
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid);
      } catch {}
    }
    return;
  }

  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions
): Promise<CommandResult> {
  validateArgs(command, args);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();

  return new Promise<CommandResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let hardCloseTimer: NodeJS.Timeout | undefined;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardCloseTimer) clearTimeout(hardCloseTimer);
      options.signal?.removeEventListener("abort", onAbort);
      cb();
    };

    const killTree = (markTimedOut: boolean) => {
      if (settled) return;
      if (markTimedOut) timedOut = true;
      terminateProcessTree(child.pid, process.platform === "win32");
      graceTimer = setTimeout(() => {
        if (!settled) {
          terminateProcessTree(child.pid, true);
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, TERMINATE_GRACE_MS);
      graceTimer.unref();
      // Guarantee settlement even if a descendant kept stdio open briefly.
      hardCloseTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.stdout.destroy();
            child.stderr.destroy();
          } catch {}
          finish(() => {
            resolve({
              command,
              args: [...args],
              cwd: options.cwd,
              exitCode: null,
              signal: "SIGKILL",
              timedOut,
              stdout,
              stderr,
              durationMs: Date.now() - startedAt,
              ...(truncated ? { truncated: true } : {}),
            });
          });
        }
      }, TERMINATE_GRACE_MS + TASKKILL_TIMEOUT_MS);
      hardCloseTimer.unref();
    };

    const timer = setTimeout(() => {
      killTree(true);
    }, timeoutMs);

    const onAbort = () => {
      killTree(false);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        killTree(false);
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        const remaining = MAX_CAPTURE_BYTES - stdout.length;
        const text = chunk.toString("utf8");
        if (text.length > remaining) {
          stdout += text.slice(0, remaining);
          truncated = true;
        } else {
          stdout += text;
        }
      } else {
        truncated = true;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        const remaining = MAX_CAPTURE_BYTES - stderr.length;
        const text = chunk.toString("utf8");
        if (text.length > remaining) {
          stderr += text.slice(0, remaining);
          truncated = true;
        } else {
          stderr += text;
        }
      } else {
        truncated = true;
      }
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();

    child.on("error", (error) => {
      finish(() => reject(error));
    });

    child.on("close", (exitCode, signal) => {
      finish(() => {
        resolve({
          command,
          args: [...args],
          cwd: options.cwd,
          exitCode,
          signal,
          timedOut,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
          ...(truncated ? { truncated: true } : {}),
        });
      });
    });
  });
}
