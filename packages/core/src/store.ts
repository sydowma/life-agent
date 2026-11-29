import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DiffApproval,
  EvidenceCitation,
  MobileSensorIngest,
  ServerEvent,
  Thread,
  ThreadKind,
  TurnItem,
} from "@life-agent/protocol";
import { generateSimpleUnifiedDiff, VaultDriver } from "./vault.js";

type ServerEventBody = ServerEvent extends infer E ? (E extends ServerEvent ? Omit<E, "seq"> : never) : never;

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  const matches = text.toLowerCase().match(/[a-z0-9_.-]+|[\u3400-\u9fff]+/g) ?? [];
  for (const tok of matches) {
    if (/^[\u3400-\u9fff]+$/.test(tok)) {
      if (tok.length === 1) tokens.push(tok);
      else {
        for (let i = 0; i < tok.length - 1; i += 1) tokens.push(tok.slice(i, i + 2));
      }
    } else {
      tokens.push(tok);
    }
  }
  return tokens.join(" ");
}

export class RuntimeStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dataDir: string) {
    const resolved = path.resolve(dataDir);
    fs.mkdirSync(resolved, { recursive: true });
    try {
      fs.chmodSync(resolved, 0o700);
    } catch {
      // ignore on non-posix
    }
    this.dbPath = path.join(resolved, "state.sqlite3");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // ignore
    }
    this.migrate();
  }

  public close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turn_items (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_turn_items_thread_seq ON turn_items(thread_id, seq);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        path TEXT NOT NULL,
        reason TEXT NOT NULL,
        diff TEXT NOT NULL,
        proposed_content TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        commit_sha TEXT
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency (
        client_request_id TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mobile_energy (
        day TEXT PRIMARY KEY,
        sleep_hours REAL,
        active_minutes REAL,
        energy_score REAL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_devices (
        token TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_docs (
        rel_path TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        signature TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
        rel_path UNINDEXED,
        source UNINDEXED,
        line_no UNINDEXED,
        raw_text UNINDEXED,
        tokens
      );
    `);
  }

  // ---------- Threads & Streaming Events ----------

  public ensureDefaultThreads(): Thread[] {
    const defaults: Array<{ id: string; kind: ThreadKind; title: string }> = [
      { id: "thread_daily", kind: "daily", title: "Daily Loop" },
      { id: "thread_mirror", kind: "weekly", title: "Mirror & Weekly Review" },
      { id: "thread_decisions", kind: "decision", title: "Decision Ledger" },
      { id: "thread_chat", kind: "chat", title: "Pocket Coach (Grok Mode)" },
    ];
    const ts = nowIso();
    for (const def of defaults) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO threads (id, kind, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(def.id, def.kind, def.title, ts, ts);
    }
    return this.listThreads();
  }

  public listThreads(): Thread[] {
    const rows = this.db
      .prepare("SELECT id, kind, title, created_at, updated_at FROM threads ORDER BY updated_at DESC")
      .all() as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind as ThreadKind,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public createThread(kind: ThreadKind, title: string): Thread {
    const id = newId("thr");
    const ts = nowIso();
    this.db
      .prepare("INSERT INTO threads (id, kind, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, kind, title, ts, ts);
    return { id, kind, title, createdAt: ts, updatedAt: ts };
  }

  public getThread(id: string): Thread | null {
    const row = this.db
      .prepare("SELECT id, kind, title, created_at, updated_at FROM threads WHERE id = ?")
      .get(id) as Record<string, string> | undefined;
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind as ThreadKind,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public renameThread(id: string, title: string): Thread | null {
    const existing = this.getThread(id);
    if (!existing) return null;
    const ts = nowIso();
    this.db.prepare("UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(title.trim(), ts, id);
    return { ...existing, title: title.trim(), updatedAt: ts };
  }

  public deleteThread(id: string): boolean {
    const res = this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  public appendEvent(eventBody: ServerEventBody): ServerEvent {
    const ts = nowIso();
    const res = this.db
      .prepare("INSERT INTO events (event_type, payload_json, created_at) VALUES (?, ?, ?)")
      .run(eventBody.event, JSON.stringify(eventBody), ts);
    const seq = Number(res.lastInsertRowid);
    const full = { ...eventBody, seq } as ServerEvent;
    this.db.prepare("UPDATE events SET payload_json = ? WHERE seq = ?").run(JSON.stringify(full), seq);
    return full;
  }

  public listEventsAfter(afterSeq: number, limit = 200): ServerEvent[] {
    const rows = this.db
      .prepare("SELECT payload_json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(afterSeq, limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as ServerEvent);
  }

  public appendTurnItem(itemWithoutSeqAndId: Record<string, unknown> & { threadId: string; type: TurnItem["type"] }): {
    item: TurnItem;
    event: ServerEvent;
  } {
    const id = newId("itm");
    const createdAt = nowIso();
    const eventRow = this.db
      .prepare("INSERT INTO events (event_type, payload_json, created_at) VALUES ('item.created', '{}', ?)")
      .run(createdAt);
    const seq = Number(eventRow.lastInsertRowid);
    const item = {
      ...itemWithoutSeqAndId,
      id,
      seq,
      createdAt,
    } as TurnItem;
    const event: ServerEvent = { seq, event: "item.created", item };
    this.db.prepare("UPDATE events SET payload_json = ? WHERE seq = ?").run(JSON.stringify(event), seq);
    this.db
      .prepare(
        "INSERT INTO turn_items (id, seq, thread_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, seq, item.threadId, item.type, JSON.stringify(item), createdAt);
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(createdAt, item.threadId);
    return { item, event };
  }

  public listThreadItems(threadId: string, limit = 200): TurnItem[] {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM (
           SELECT seq, payload_json FROM turn_items WHERE thread_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(threadId, limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as TurnItem);
  }

  // ---------- Diff Approval State Machine ----------

  public createApproval(
    vault: VaultDriver,
    params: { threadId?: string; path: string; reason: string; proposedContent: string },
  ): { approval: DiffApproval; itemEvent?: ServerEvent } {
    const { rel } = vault.assertApprovableTarget(params.path);
    const current = vault.readFileSafe(rel);
    const diff = generateSimpleUnifiedDiff(rel, current, params.proposedContent);
    const id = newId("apr");
    const createdAt = nowIso();
    const approval: DiffApproval = {
      id,
      threadId: params.threadId ?? null,
      path: rel,
      reason: params.reason,
      diff,
      proposedContent: params.proposedContent,
      status: "pending",
      createdAt,
      resolvedAt: null,
      commitSha: null,
    };

    this.db
      .prepare(
        `INSERT INTO approvals (id, thread_id, path, reason, diff, proposed_content, status, created_at, resolved_at, commit_sha)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        approval.id,
        approval.threadId,
        approval.path,
        approval.reason,
        approval.diff,
        approval.proposedContent,
        approval.status,
        approval.createdAt,
      );

    let itemEvent: ServerEvent | undefined;
    if (approval.threadId && this.getThread(approval.threadId)) {
      const appended = this.appendTurnItem({
        threadId: approval.threadId,
        type: "approval",
        approvalId: approval.id,
        path: approval.path,
        reason: approval.reason,
        diff: approval.diff,
        status: approval.status,
        commitSha: null,
      });
      itemEvent = appended.event;
    }
    return { approval, itemEvent };
  }

  public listApprovals(status?: "pending" | "approved" | "rejected"): DiffApproval[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC").all(status)
        : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC").all()
    ) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: r.thread_id,
      path: String(r.path),
      reason: String(r.reason),
      diff: String(r.diff),
      proposedContent: String(r.proposed_content),
      status: r.status as DiffApproval["status"],
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at,
      commitSha: r.commit_sha,
    }));
  }

  public getApproval(id: string): DiffApproval | null {
    const r = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
      | Record<string, string | null>
      | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      threadId: r.thread_id,
      path: String(r.path),
      reason: String(r.reason),
      diff: String(r.diff),
      proposedContent: String(r.proposed_content),
      status: r.status as DiffApproval["status"],
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at,
      commitSha: r.commit_sha,
    };
  }

  public resolveApproval(
    vault: VaultDriver,
    id: string,
    decision: "approve" | "reject",
    commitMessage?: string,
  ): { approval: DiffApproval; event: ServerEvent } {
    const existing = this.getApproval(id);
    if (!existing) throw new Error(`Approval not found: ${id}`);
    if (existing.status !== "pending") {
      throw new Error(`Approval ${id} is already ${existing.status}`);
    }
    const resolvedAt = nowIso();
    let commitSha: string | null = null;
    const nextStatus = decision === "approve" ? "approved" : "rejected";

    if (decision === "approve") {
      const msg = commitMessage?.trim() || `升级个人配置：${existing.path}（${existing.reason.slice(0, 50)}）`;
      commitSha = vault.applyApprovedPatch(existing.path, existing.proposedContent, msg);
    }

    this.db
      .prepare("UPDATE approvals SET status = ?, resolved_at = ?, commit_sha = ? WHERE id = ?")
      .run(nextStatus, resolvedAt, commitSha, id);

    // Update any linked turn_item in place so thread history reflects resolved status
    const linked = this.db
      .prepare("SELECT id, payload_json FROM turn_items WHERE type = 'approval'")
      .all() as Array<{ id: string; payload_json: string }>;
    for (const row of linked) {
      const parsed = JSON.parse(row.payload_json) as Extract<TurnItem, { type: "approval" }>;
      if (parsed.approvalId === id) {
        parsed.status = nextStatus;
        parsed.commitSha = commitSha;
        this.db.prepare("UPDATE turn_items SET payload_json = ? WHERE id = ?").run(JSON.stringify(parsed), row.id);
      }
    }

    const updated: DiffApproval = {
      ...existing,
      status: nextStatus,
      resolvedAt,
      commitSha,
    };
    const event = this.appendEvent({ event: "approval.resolved", approval: updated });
    return { approval: updated, event };
  }

  public updateWidgetPayload(
    widget: string,
    matchKey: string,
    matchValue: string,
    nextPayload: Record<string, unknown>,
  ): TurnItem | null {
    const rows = this.db
      .prepare("SELECT id, payload_json FROM turn_items WHERE type = 'widget'")
      .all() as Array<{ id: string; payload_json: string }>;
    for (const row of rows) {
      const parsed = JSON.parse(row.payload_json) as Extract<TurnItem, { type: "widget" }>;
      if (parsed.widget === widget && parsed.payload?.[matchKey] === matchValue) {
        parsed.payload = nextPayload;
        this.db.prepare("UPDATE turn_items SET payload_json = ? WHERE id = ?").run(JSON.stringify(parsed), row.id);
        return parsed;
      }
    }
    return null;
  }

  // ---------- KV / Scheduler / Idempotency / Sensors / Devices ----------

  public getKv<T>(key: string, fallback: T): T {
    const row = this.db.prepare("SELECT value_json FROM kv_state WHERE key = ?").get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  public setKv(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  public getIdempotent<T>(clientRequestId: string): T | null {
    const row = this.db
      .prepare("SELECT response_json FROM idempotency WHERE client_request_id = ?")
      .get(clientRequestId) as { response_json: string } | undefined;
    return row ? (JSON.parse(row.response_json) as T) : null;
  }

  public saveIdempotent(clientRequestId: string, response: unknown): void {
    this.db
      .prepare("INSERT OR REPLACE INTO idempotency (client_request_id, response_json, created_at) VALUES (?, ?, ?)")
      .run(clientRequestId, JSON.stringify(response), nowIso());
  }

  public saveMobileEnergy(input: MobileSensorIngest): void {
    this.db
      .prepare(
        `INSERT INTO mobile_energy (day, sleep_hours, active_minutes, energy_score, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET
           sleep_hours = COALESCE(excluded.sleep_hours, mobile_energy.sleep_hours),
           active_minutes = COALESCE(excluded.active_minutes, mobile_energy.active_minutes),
           energy_score = COALESCE(excluded.energy_score, mobile_energy.energy_score),
           updated_at = excluded.updated_at`,
      )
      .run(input.date, input.sleepHours ?? null, input.activeMinutes ?? null, input.energyScore ?? null, nowIso());
  }

  public getLatestMobileEnergy(): MobileSensorIngest | null {
    const row = this.db
      .prepare("SELECT day, sleep_hours, active_minutes, energy_score FROM mobile_energy ORDER BY day DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      date: String(row.day),
      sleepHours: typeof row.sleep_hours === "number" ? row.sleep_hours : undefined,
      activeMinutes: typeof row.active_minutes === "number" ? row.active_minutes : undefined,
      energyScore: typeof row.energy_score === "number" ? row.energy_score : undefined,
    };
  }

  public registerPushDevice(token: string, platform: string): void {
    this.db
      .prepare(
        `INSERT INTO push_devices (token, platform, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET platform = excluded.platform, updated_at = excluded.updated_at`,
      )
      .run(token, platform, nowIso());
  }

  // ---------- Incremental FTS5 Vault Search ----------

  public syncVaultIndex(vault: VaultDriver): { indexed: number; removed: number; total: number } {
    const files = vault.listIndexableFiles();
    const existingRows = this.db.prepare("SELECT rel_path, signature FROM vault_docs").all() as Array<{
      rel_path: string;
      signature: string;
    }>;
    const existingMap = new Map(existingRows.map((r) => [r.rel_path, r.signature]));
    const livePaths = new Set(files.map((f) => f.relPath));

    let removed = 0;
    for (const oldPath of existingMap.keys()) {
      if (!livePaths.has(oldPath)) {
        this.db.prepare("DELETE FROM vault_fts WHERE rel_path = ?").run(oldPath);
        this.db.prepare("DELETE FROM vault_docs WHERE rel_path = ?").run(oldPath);
        removed += 1;
      }
    }

    let indexed = 0;
    const insertChunk = this.db.prepare(
      "INSERT INTO vault_fts (rel_path, source, line_no, raw_text, tokens) VALUES (?, ?, ?, ?, ?)",
    );
    const upsertDoc = this.db.prepare(
      `INSERT INTO vault_docs (rel_path, source, signature, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(rel_path) DO UPDATE SET source = excluded.source, signature = excluded.signature, updated_at = excluded.updated_at`,
    );

    for (const f of files) {
      const sig = `${Math.floor(f.mtimeMs)}:${f.size}`;
      if (existingMap.get(f.relPath) === sig) continue;
      const content = fs.readFileSync(f.absPath, "utf8");
      this.db.prepare("DELETE FROM vault_fts WHERE rel_path = ?").run(f.relPath);
      const lines = content.split(/\r?\n/);
      // Group into clean ~8-line paragraphs preserving exact starting line numbers
      for (let i = 0; i < lines.length; i += 8) {
        const chunk = lines.slice(i, i + 8).join("\n").trim();
        if (!chunk) continue;
        insertChunk.run(f.relPath, f.source, i + 1, chunk.slice(0, 600), tokenizeForFts(`${f.relPath} ${chunk}`));
      }
      upsertDoc.run(f.relPath, f.source, sig, nowIso());
      indexed += 1;
    }

    return { indexed, removed, total: files.length };
  }

  public searchVault(vault: VaultDriver, query: string, limit = 6): EvidenceCitation[] {
    this.syncVaultIndex(vault);
    const terms = tokenizeForFts(query)
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 10);
    if (terms.length === 0) return [];
    const matchExpr = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    try {
      const rows = this.db
        .prepare(
          `SELECT rel_path, source, line_no, raw_text
           FROM vault_fts
           WHERE vault_fts MATCH ?
           ORDER BY bm25(vault_fts)
           LIMIT ?`,
        )
        .all(matchExpr, limit) as Array<{ rel_path: string; source: string; line_no: number; raw_text: string }>;
      return rows.map((r) => ({
        source: r.source,
        path: r.rel_path,
        line: Number(r.line_no),
        snippet: r.raw_text.replace(/\s+/g, " ").slice(0, 220),
      }));
    } catch {
      return [];
    }
  }
}
