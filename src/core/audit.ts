import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AuditEntry } from "./types.js";

export class AuditLogger {
  private readonly filePath: string;

  constructor(runsDir: string, runId: string) {
    this.filePath = path.join(runsDir, `${sanitizeId(runId)}.audit.jsonl`);
  }

  get path(): string {
    return this.filePath;
  }

  async log(entry: Omit<AuditEntry, "timestamp">): Promise<AuditEntry> {
    const fullEntry: AuditEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(fullEntry)}\n`, "utf8");
    return fullEntry;
  }

  async readAll(): Promise<AuditEntry[]> {
    try {
      const content = await readFile(this.filePath, "utf8");
      return content
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AuditEntry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }
}

export function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}
