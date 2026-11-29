import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeStore } from "@life-agent/core";

export interface JournalEvent {
  id: string;
  ts: string;
  threadId: string;
  turnId: string;
  type:
    | "turn.start"
    | "tool.call"
    | "file.snapshot"
    | "file.mutated"
    | "bash.exec"
    | "turn.end"
    | "checkpoint.reverted";
  payload: Record<string, unknown>;
}

export interface FileSnapshotEntry {
  absPath: string;
  displayPath: string;
  existed: boolean;
  beforeContent: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
}

export interface TurnCheckpoint {
  id: string;
  threadId: string;
  turnId: string;
  createdAt: string;
  status: "active" | "reverted";
  revertedAt?: string;
  files: FileSnapshotEntry[];
  bashCommands: Array<{ command: string; cwd: string; exitCode: number }>;
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Append-only Event Sourcing journal (JSONL per thread) + Per-Turn File Checkpoint / Revert store.
 * Inspired by DeepSeek Harness session event logs + dsh-checkpoints:
 * enables default bypass-permission execution with lossless audit trail and 1-click turn rollback.
 */
export class EventJournal {
  private readonly eventsDir: string;
  private readonly store: RuntimeStore;

  constructor(dataDir: string, store: RuntimeStore) {
    this.eventsDir = path.join(path.resolve(dataDir), "events");
    this.store = store;
    fs.mkdirSync(this.eventsDir, { recursive: true });
  }

  private threadLogPath(threadId: string): string {
    const safeId = threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.eventsDir, `${safeId}.jsonl`);
  }

  public append(
    threadId: string,
    turnId: string,
    type: JournalEvent["type"],
    payload: Record<string, unknown>,
  ): JournalEvent {
    const ev: JournalEvent = {
      id: `jev_${crypto.randomBytes(5).toString("hex")}`,
      ts: new Date().toISOString(),
      threadId,
      turnId,
      type,
      payload,
    };
    fs.mkdirSync(this.eventsDir, { recursive: true });
    fs.appendFileSync(this.threadLogPath(threadId), `${JSON.stringify(ev)}\n`, "utf8");
    return ev;
  }

  public readThreadEvents(threadId: string, limit = 100): JournalEvent[] {
    const file = this.threadLogPath(threadId);
    if (!fs.existsSync(file)) return [];
    const lines = fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    return lines
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line) as JournalEvent;
        } catch {
          return null;
        }
      })
      .filter((x): x is JournalEvent => x !== null);
  }

  public startTurnTracker(threadId: string, turnId: string, vaultRoot: string): TurnCheckpointTracker {
    this.append(threadId, turnId, "turn.start", {});
    return new TurnCheckpointTracker(this, threadId, turnId, vaultRoot);
  }

  public saveCheckpoint(cp: TurnCheckpoint): void {
    const all = this.store.getKv<Record<string, TurnCheckpoint>>("turn_checkpoints", {});
    all[cp.id] = cp;
    // Keep most recent 100 checkpoints in SQLite kv (JSONL log remains infinite & append-only)
    const keys = Object.keys(all);
    if (keys.length > 100) {
      const sorted = keys.sort((a, b) => (all[a].createdAt < all[b].createdAt ? -1 : 1));
      for (const oldKey of sorted.slice(0, keys.length - 100)) {
        delete all[oldKey];
      }
    }
    this.store.setKv("turn_checkpoints", all);
  }

  public getCheckpoint(id: string): TurnCheckpoint | null {
    const all = this.store.getKv<Record<string, TurnCheckpoint>>("turn_checkpoints", {});
    return all[id] ?? null;
  }

  public revertCheckpoint(id: string): { checkpoint: TurnCheckpoint; restored: string[] } {
    const cp = this.getCheckpoint(id);
    if (!cp) throw new Error(`Checkpoint not found: ${id}`);
    if (cp.status === "reverted") throw new Error(`Checkpoint ${id} was already reverted`);

    const restored: string[] = [];
    // Restore in reverse order in case files interacted
    for (const entry of [...cp.files].reverse()) {
      if (entry.existed && entry.beforeContent !== null) {
        fs.mkdirSync(path.dirname(entry.absPath), { recursive: true });
        fs.writeFileSync(entry.absPath, entry.beforeContent, "utf8");
        restored.push(`restored ${entry.displayPath}`);
      } else if (!entry.existed) {
        if (fs.existsSync(entry.absPath)) {
          fs.unlinkSync(entry.absPath);
        }
        restored.push(`removed ${entry.displayPath}`);
      }
    }

    cp.status = "reverted";
    cp.revertedAt = new Date().toISOString();
    this.saveCheckpoint(cp);
    this.append(cp.threadId, cp.turnId, "checkpoint.reverted", {
      checkpointId: cp.id,
      restored,
    });
    return { checkpoint: cp, restored };
  }
}

export class TurnCheckpointTracker {
  private readonly journal: EventJournal;
  public readonly threadId: string;
  public readonly turnId: string;
  private readonly vaultRoot: string;
  private readonly snapshots = new Map<string, FileSnapshotEntry>();
  private readonly bashCommands: Array<{ command: string; cwd: string; exitCode: number }> = [];

  constructor(journal: EventJournal, threadId: string, turnId: string, vaultRoot: string) {
    this.journal = journal;
    this.threadId = threadId;
    this.turnId = turnId;
    this.vaultRoot = path.resolve(vaultRoot);
  }

  private displayPath(absPath: string): string {
    const abs = path.resolve(absPath);
    if (abs.startsWith(this.vaultRoot + path.sep)) {
      return path.relative(this.vaultRoot, abs).replace(/\\/g, "/");
    }
    return abs;
  }

  /**
   * Captures the exact pre-turn file contents before its first mutation in this turn.
   * Subsequent mutations to the same file in the same turn preserve the original pre-turn snapshot.
   */
  public snapshotBefore(absPath: string): void {
    const abs = path.resolve(absPath);
    if (this.snapshots.has(abs)) return;

    const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
    let beforeContent: string | null = null;
    let beforeSha256: string | null = null;
    if (existed) {
      const stat = fs.statSync(abs);
      if (stat.size <= 2_000_000) {
        beforeContent = fs.readFileSync(abs, "utf8");
        beforeSha256 = sha256(beforeContent);
      }
    }

    const entry: FileSnapshotEntry = {
      absPath: abs,
      displayPath: this.displayPath(abs),
      existed,
      beforeContent,
      beforeSha256,
      afterSha256: beforeSha256,
    };
    this.snapshots.set(abs, entry);
    this.journal.append(this.threadId, this.turnId, "file.snapshot", {
      path: entry.displayPath,
      existed,
      beforeSha256,
    });
  }

  public recordAfter(absPath: string, toolName: string): void {
    const abs = path.resolve(absPath);
    const entry = this.snapshots.get(abs);
    if (!entry) return;
    let afterSha256: string | null = null;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      afterSha256 = sha256(fs.readFileSync(abs, "utf8"));
    }
    entry.afterSha256 = afterSha256;
    this.journal.append(this.threadId, this.turnId, "file.mutated", {
      tool: toolName,
      path: entry.displayPath,
      beforeSha256: entry.beforeSha256,
      afterSha256,
    });
  }

  public recordBash(command: string, cwd: string, exitCode: number, outputPreview: string): void {
    this.bashCommands.push({ command, cwd, exitCode });
    this.journal.append(this.threadId, this.turnId, "bash.exec", {
      command,
      cwd,
      exitCode,
      outputPreview: outputPreview.slice(0, 1000),
    });
  }

  public recordToolCall(toolName: string, summary: string, isError: boolean): void {
    this.journal.append(this.threadId, this.turnId, "tool.call", {
      tool: toolName,
      summary,
      isError,
    });
  }

  /**
   * Finalizes the turn in the append-only journal and persists a revertible checkpoint
   * if any file was actually modified or created.
   */
  public finalize(): TurnCheckpoint | null {
    const mutatedFiles = Array.from(this.snapshots.values()).filter(
      (f) => !f.existed || f.beforeSha256 !== f.afterSha256,
    );
    this.journal.append(this.threadId, this.turnId, "turn.end", {
      mutatedFiles: mutatedFiles.map((f) => f.displayPath),
      bashCount: this.bashCommands.length,
    });

    if (mutatedFiles.length === 0) return null;

    const cp: TurnCheckpoint = {
      id: `chk_${crypto.randomBytes(5).toString("hex")}`,
      threadId: this.threadId,
      turnId: this.turnId,
      createdAt: new Date().toISOString(),
      status: "active",
      files: mutatedFiles,
      bashCommands: this.bashCommands,
    };
    this.journal.saveCheckpoint(cp);
    return cp;
  }
}
