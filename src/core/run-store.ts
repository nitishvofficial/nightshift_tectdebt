import { FileWorkflowRunStore, type WorkflowRunRecord } from "@future-agi/omega-core";
import { createHash } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { readJsonValidated, writeFileAtomic } from "./persistence.js";

export const RUN_STORE_VERSION = 2;

export interface RunManifestEntry {
  runId: string;
  file: string;
  status: string;
  updatedAt: string;
  archived: boolean;
}

export interface RunStoreManifest {
  version: number;
  migratedFromLegacy: boolean;
  updatedAt: string;
  runs: Record<string, RunManifestEntry>;
}

export interface PerRunStoreOptions {
  /** Max streamEvents retained for terminal runs. Default: 50. */
  maxTerminalStreamEvents?: number;
  /** Number of newest succeeded runs kept in active `runs/` before moving to `archive/`. Default: 50. */
  maxRetainedCompletedRuns?: number;
  /** Allow automatic non-destructive migration from legacy `workflow-runs.json`. Default: true. */
  autoMigrateLegacy?: boolean;
}

function safeRunFileName(runId: string): string {
  const sanitized = runId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "run";
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 8);
  return `${sanitized}-${digest}.run.json`;
}

function isManifest(value: unknown): value is RunStoreManifest {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.version === "number" &&
    typeof obj.migratedFromLegacy === "boolean" &&
    typeof obj.updatedAt === "string" &&
    Boolean(obj.runs && typeof obj.runs === "object" && !Array.isArray(obj.runs))
  );
}

function isWorkflowRunRecord(value: unknown): value is WorkflowRunRecord {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    typeof obj.workflowId === "string" &&
    typeof obj.traceId === "string" &&
    typeof obj.status === "string" &&
    Boolean(obj.workflow && typeof obj.workflow === "object") &&
    Boolean(obj.run && typeof obj.run === "object") &&
    Array.isArray(obj.streamEvents)
  );
}

function trimRecordForStorage(record: WorkflowRunRecord, maxTerminalEvents: number): WorkflowRunRecord {
  const status = record.run.status;
  const isTerminal = status === "succeeded" || status === "failed" || status === "refused";
  if (!isTerminal || record.streamEvents.length <= maxTerminalEvents) {
    return record;
  }
  return {
    ...record,
    streamEvents: record.streamEvents.slice(-maxTerminalEvents),
  };
}

/**
 * Versioned (v2) per-run durable workflow store.
 * - Replaces monolithic rewriting of `workflow-runs.json` with atomic per-run files.
 * - Migrates legacy `FileWorkflowRunStore` files non-destructively and idempotently.
 * - Archives only older terminal `succeeded` runs; never deletes active/failed/interrupted runs.
 */
export class PerRunWorkflowStore {
  readonly legacyPath: string;
  readonly manifestPath: string;
  readonly activeDir: string;
  readonly archiveDir: string;
  private readonly maxTerminalStreamEvents: number;
  private readonly maxRetainedCompletedRuns: number;
  private readonly autoMigrateLegacy: boolean;

  constructor(private readonly runsDir: string, options: PerRunStoreOptions = {}) {
    this.legacyPath = path.join(runsDir, "workflow-runs.json");
    this.manifestPath = path.join(runsDir, "store-manifest.json");
    this.activeDir = path.join(runsDir, "runs");
    this.archiveDir = path.join(runsDir, "archive");
    this.maxTerminalStreamEvents = Math.max(options.maxTerminalStreamEvents ?? 50, 0);
    this.maxRetainedCompletedRuns = Math.max(options.maxRetainedCompletedRuns ?? 50, 1);
    this.autoMigrateLegacy = options.autoMigrateLegacy ?? true;
  }

  private resolveEntryPath(entry: RunManifestEntry): string {
    const baseDir = entry.archived ? this.archiveDir : this.activeDir;
    const target = path.resolve(baseDir, entry.file);
    const root = path.resolve(baseDir) + path.sep;
    if (!target.startsWith(root)) {
      throw new Error(`Run store path escaped directory: "${entry.file}".`);
    }
    return target;
  }

  private async loadManifest(): Promise<RunStoreManifest> {
    const existing = await readJsonValidated(this.manifestPath, isManifest);
    if (existing) {
      if (existing.version !== RUN_STORE_VERSION) {
        throw new Error(`Unsupported workflow store manifest version: ${existing.version}.`);
      }
      return existing;
    }
    return {
      version: RUN_STORE_VERSION,
      migratedFromLegacy: false,
      updatedAt: new Date().toISOString(),
      runs: {},
    };
  }

  private async saveManifest(manifest: RunStoreManifest): Promise<void> {
    manifest.updatedAt = new Date().toISOString();
    await writeFileAtomic(this.manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  }

  /**
   * Non-destructively migrates legacy `workflow-runs.json` into versioned per-run files.
   * Original legacy file is NEVER deleted or overwritten, enabling instant rollback.
   * Idempotent: existing valid v2 entries are preserved.
   */
  async migrateFromLegacy(): Promise<{ migrated: number; skipped: number; totalLegacy: number }> {
    const legacyStore = new FileWorkflowRunStore(this.legacyPath);
    let legacyRuns: WorkflowRunRecord[];
    try {
      legacyRuns = await legacyStore.list();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { migrated: 0, skipped: 0, totalLegacy: 0 };
      }
      throw error;
    }

    if (legacyRuns.length === 0) {
      return { migrated: 0, skipped: 0, totalLegacy: 0 };
    }

    const manifest = await this.loadManifest();
    await mkdir(this.activeDir, { recursive: true });

    let migrated = 0;
    let skipped = 0;
    for (const record of legacyRuns) {
      const existingEntry = manifest.runs[record.id];
      if (existingEntry) {
        const existingPath = this.resolveEntryPath(existingEntry);
        try {
          const valid = await readJsonValidated(existingPath, isWorkflowRunRecord);
          if (valid) {
            skipped++;
            continue;
          }
        } catch {
          // Existing v2 record corrupt; allow safe recovery from intact legacy backup.
        }
      }

      const fileName = safeRunFileName(record.id);
      const targetPath = path.join(this.activeDir, fileName);
      const trimmed = trimRecordForStorage(record, this.maxTerminalStreamEvents);
      await writeFileAtomic(targetPath, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
      // Validate written file before registering in manifest.
      const verified = await readJsonValidated(targetPath, isWorkflowRunRecord);
      if (!verified) {
        throw new Error(`Migration validation failed for run "${record.id}".`);
      }

      manifest.runs[record.id] = {
        runId: record.id,
        file: fileName,
        status: record.run.status,
        updatedAt: record.updatedAt ?? record.createdAt ?? new Date().toISOString(),
        archived: false,
      };
      migrated++;
    }

    manifest.migratedFromLegacy = true;
    await this.saveManifest(manifest);
    return { migrated, skipped, totalLegacy: legacyRuns.length };
  }

  async saveRecord(record: WorkflowRunRecord): Promise<WorkflowRunRecord> {
    if (this.autoMigrateLegacy) {
      const manifestCheck = await readJsonValidated(this.manifestPath, isManifest);
      if (!manifestCheck) {
        await this.migrateFromLegacy().catch(() => {});
      }
    }

    const manifest = await this.loadManifest();
    await mkdir(this.activeDir, { recursive: true });

    const existing = manifest.runs[record.id];
    const fileName = existing?.file ?? safeRunFileName(record.id);
    const trimmed = trimRecordForStorage(record, this.maxTerminalStreamEvents);
    const targetPath = path.join(this.activeDir, fileName);

    await writeFileAtomic(targetPath, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
    if (existing?.archived) {
      // Remove superseded archive copy now that active copy is safely written.
      await rm(path.join(this.archiveDir, existing.file), { force: true }).catch(() => {});
    }

    manifest.runs[record.id] = {
      runId: record.id,
      file: fileName,
      status: trimmed.run.status,
      updatedAt: trimmed.updatedAt ?? new Date().toISOString(),
      archived: false,
    };
    await this.saveManifest(manifest);
    return trimmed;
  }

  async get(runId: string): Promise<WorkflowRunRecord | undefined> {
    let manifest = await this.loadManifest();
    let entry = manifest.runs[runId];
    if (!entry && this.autoMigrateLegacy) {
      const legacyStore = new FileWorkflowRunStore(this.legacyPath);
      const legacyMatch = await legacyStore.get(runId).catch(() => undefined);
      if (legacyMatch) {
        await this.migrateFromLegacy();
        manifest = await this.loadManifest();
        entry = manifest.runs[runId];
      }
    }
    if (!entry) return undefined;
    return readJsonValidated(this.resolveEntryPath(entry), isWorkflowRunRecord);
  }

  async list(options?: { includeArchived?: boolean; skipCorrupt?: boolean }): Promise<WorkflowRunRecord[]> {
    const manifest = await this.loadManifest();
    const includeArchived = options?.includeArchived ?? true;
    const skipCorrupt = options?.skipCorrupt ?? false;
    const records: WorkflowRunRecord[] = [];

    for (const entry of Object.values(manifest.runs)) {
      if (entry.archived && !includeArchived) continue;
      try {
        const rec = await readJsonValidated(this.resolveEntryPath(entry), isWorkflowRunRecord);
        if (rec) records.push(rec);
      } catch (err) {
        if (!skipCorrupt) throw err;
      }
    }
    return records.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  /**
   * Moves older terminal `succeeded` runs beyond `maxRetainedCompletedRuns` into `archive/`.
   * Never deletes or archives active, waiting, failed, interrupted, or recent runs.
   */
  async archiveCompletedRuns(): Promise<{ archived: string[]; retained: number }> {
    const manifest = await this.loadManifest();
    const activeSucceeded = Object.values(manifest.runs)
      .filter((entry) => !entry.archived && entry.status === "succeeded")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    if (activeSucceeded.length <= this.maxRetainedCompletedRuns) {
      return { archived: [], retained: activeSucceeded.length };
    }

    await mkdir(this.archiveDir, { recursive: true });
    const toArchive = activeSucceeded.slice(this.maxRetainedCompletedRuns);
    const archivedIds: string[] = [];

    for (const entry of toArchive) {
      const src = path.join(this.activeDir, entry.file);
      const dest = path.join(this.archiveDir, entry.file);
      await rename(src, dest);
      entry.archived = true;
      archivedIds.push(entry.runId);
    }

    await this.saveManifest(manifest);
    return { archived: archivedIds, retained: this.maxRetainedCompletedRuns };
  }
}
