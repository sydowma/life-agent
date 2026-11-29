import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { formatDateISO, type RuntimeStore, type VaultDriver } from "@life-agent/core";
import type { EvidenceCitation, MirrorDashboard, ServerEvent } from "@life-agent/protocol";
import { extractRichDocument, isRichDocumentExt } from "./doc-reader.js";
import type { TurnCheckpointTracker } from "./event-journal.js";

export type PermissionMode = "bypass" | "approval";

export interface ToolExecutionContext {
  threadId: string;
  vault: VaultDriver;
  store: RuntimeStore;
  getDashboard: (day?: string) => MirrorDashboard;
  emit: (event: ServerEvent) => void;
  permissionMode?: PermissionMode;
  turnJournal?: TurnCheckpointTracker;
}

export interface ToolAuditDetails {
  summary: string;
  citations: EvidenceCitation[];
}

export interface PendingComputerAction {
  id: string;
  threadId: string;
  kind: "shell" | "applescript";
  command: string;
  cwd: string;
  reason: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  resolvedAt?: string;
  exitCode?: number | null;
  output?: string;
}

export interface CommitmentEntry {
  text: string;
  lockedDate: string;
  status: "locked" | "done" | "deferred" | "killed";
  deferralCount: number;
  resolvedDate?: string;
  note?: string;
}

export interface CommitmentLedger {
  active: CommitmentEntry | null;
  nextTomorrow: string | null;
  history: CommitmentEntry[];
}

export function getCommitmentLedger(store: RuntimeStore): CommitmentLedger {
  return store.getKv<CommitmentLedger>("commitment_ledger", {
    active: null,
    nextTomorrow: null,
    history: [],
  });
}

export function commitmentEscalationHint(deferralCount: number): string {
  if (deferralCount >= 3) {
    return `🚨 已连续延期 ${deferralCount} 次：强制二选一——今天在日历锁死 15 分钟做完，或明确从 OKR 砍掉/降级（发起 DiffApproval）。`;
  }
  if (deferralCount === 2) {
    return "⚠️ 已连续延期 2 次：必须立刻拆成一个 10 分钟内可执行的最小下一步动作，消除启动摩擦。";
  }
  if (deferralCount === 1) {
    return "↩️ 昨日顺延 1 次：今天优先收口，完成前不开新坑。";
  }
  return "✅ 已锁定今日唯一 Main Output。";
}

const DANGEROUS_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+\/(?:\s|$)/i, reason: "Refused destructive root rm command" },
  { re: /\bgit\s+push\b/i, reason: "Refused git push — Mark reviews and pushes manually" },
  { re: /\bsecurity\s+find-(?:generic|internet)-password\b/i, reason: "Refused reading macOS Keychain secrets" },
  { re: /(?:^|[\s/"'])\.env(?:\.|$|\s|["'])/i, reason: "Refused touching .env secret files" },
  { re: /(?:^|[\s/"'])tmp\/?/i, reason: "Refused accessing sensitive tmp/ scratch directory" },
  { re: /(?:~\/\.ssh|\/\.ssh\/)/i, reason: "Refused accessing SSH keys" },
];

export function validateSafeCommand(command: string): { ok: true } | { ok: false; reason: string } {
  for (const rule of DANGEROUS_COMMAND_PATTERNS) {
    if (rule.re.test(command)) return { ok: false, reason: rule.reason };
  }
  return { ok: true };
}

const SENSITIVE_PATH_RE =
  /(^|\/)(tmp|\.env(?:\.[^/]*)?|\.ssh|\.gnupg|\.aws)(\/|$)|\.(key|pem|p12|kdbx)$|(1password|emergency\s*kit|backup-codes|2auth|utc--\d{4}-|安全令)/i;

export function isSensitiveLocalPath(target: string): boolean {
  return SENSITIVE_PATH_RE.test(target);
}

export function checkToolCallSafety(toolName: string, args: unknown): { block?: boolean; reason?: string } | undefined {
  const obj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  if (
    toolName === "open_local_target" ||
    toolName === "list_local_dir" ||
    toolName === "ls" ||
    toolName === "read" ||
    toolName === "find" ||
    toolName === "grep" ||
    toolName === "write" ||
    toolName === "edit"
  ) {
    const target = String(obj.target ?? obj.path ?? "").trim();
    if (target && isSensitiveLocalPath(target)) {
      return { block: true, reason: `Blocked accessing sensitive path: ${target}` };
    }
  }
  if (toolName === "propose_computer_action" || toolName === "bash") {
    const command = String(obj.command ?? "");
    const check = validateSafeCommand(command);
    if (!check.ok) return { block: true, reason: check.reason };
  }
  return undefined;
}

/**
 * Resolves user-friendly local paths on macOS, including smart CloudStorage fallback
 * (e.g. ~/Dropbox/visa/hk -> ~/Library/CloudStorage/Dropbox/visa/hk) and case-insensitive segment matching.
 */
export function resolveSmartLocalPath(rawInput: string, vaultRoot: string): { resolved: string; note?: string } {
  const home = os.homedir();
  const expanded = rawInput.startsWith("~/")
    ? path.join(home, rawInput.slice(2))
    : rawInput === "~"
      ? home
      : path.isAbsolute(rawInput)
        ? rawInput
        : path.resolve(vaultRoot, rawInput);

  const dropboxPrefix = path.join(home, "Dropbox");
  const cloudDropbox = path.join(home, "Library", "CloudStorage", "Dropbox");

  const resolveCaseInsensitive = (baseDir: string, relSegments: string[]): string | null => {
    if (!fs.existsSync(baseDir)) return null;
    let cur = baseDir;
    for (const seg of relSegments) {
      if (!seg) continue;
      const direct = path.join(cur, seg);
      if (fs.existsSync(direct)) {
        cur = direct;
        continue;
      }
      try {
        const entries = fs.readdirSync(cur);
        const match = entries.find((e) => e.toLowerCase() === seg.toLowerCase());
        if (!match) return null;
        cur = path.join(cur, match);
      } catch {
        return null;
      }
    }
    return cur;
  };

  // 1. Prefer live macOS File Provider Dropbox (~/Library/CloudStorage/Dropbox) over legacy ~/Dropbox
  if ((expanded === dropboxPrefix || expanded.startsWith(dropboxPrefix + path.sep)) && fs.existsSync(cloudDropbox)) {
    const rel = path.relative(dropboxPrefix, expanded).split(path.sep).filter(Boolean);
    const found = resolveCaseInsensitive(cloudDropbox, rel);
    if (found) {
      return { resolved: found, note: "Resolved via live macOS ~/Library/CloudStorage/Dropbox" };
    }
  }

  if (fs.existsSync(expanded)) return { resolved: expanded };

  // 2. Try case-insensitive match from home directory
  if (expanded.startsWith(home + path.sep)) {
    const rel = path.relative(home, expanded).split(path.sep).filter(Boolean);
    const found = resolveCaseInsensitive(home, rel);
    if (found) {
      return { resolved: found, note: "Resolved via case-insensitive path match" };
    }
  }

  return { resolved: expanded };
}

export function executeApprovedComputerAction(action: PendingComputerAction): { exitCode: number; output: string } {
  const check = validateSafeCommand(action.command);
  if (!check.ok) {
    throw new Error(check.reason);
  }
  if (action.kind === "applescript") {
    const res = spawnSync("osascript", ["-e", action.command], {
      encoding: "utf8",
      timeout: 15000,
    });
    const combined = `${res.stdout || ""}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}`.trim();
    return { exitCode: res.status ?? 1, output: combined.slice(0, 6000) || "(no output)" };
  }
  const cwd = action.cwd && fs.existsSync(action.cwd) ? action.cwd : os.homedir();
  const res = spawnSync("/bin/zsh", ["-lc", action.command], {
    cwd,
    encoding: "utf8",
    timeout: 25000,
  });
  const combined = `${res.stdout || ""}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}`.trim();
  return { exitCode: res.status ?? 1, output: combined.slice(0, 6000) || "(no output)" };
}

function readMacFrontmostContext(): Record<string, unknown> {
  if (process.platform !== "darwin") {
    return { platform: process.platform, note: "macOS inspection unavailable on non-darwin host" };
  }
  let frontmostApp = "";
  let frontmostWindow = "";
  try {
    frontmostApp = execFileSync(
      "osascript",
      ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    // ignore accessibility permission errors
  }
  try {
    frontmostWindow = execFileSync(
      "osascript",
      [
        "-e",
        'tell application "System Events" to tell (first application process whose frontmost is true) to get name of front window',
      ],
      { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    // ignore
  }
  let battery = "";
  try {
    battery = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 1500 })
      .split("\n")
      .slice(0, 2)
      .join(" | ")
      .trim();
  } catch {
    // ignore
  }
  return {
    platform: "darwin",
    hostname: os.hostname(),
    frontmostApp: frontmostApp || "unknown",
    frontmostWindow: frontmostWindow || "",
    battery,
    nowLocal: new Date().toLocaleString(),
  };
}

function okResult(payload: unknown, summary: string, citations: EvidenceCitation[] = []) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: { summary, citations } satisfies ToolAuditDetails,
  };
}

export function createLifeAgentTools(ctx: ToolExecutionContext): AgentTool<any, ToolAuditDetails>[] {
  const today = formatDateISO(new Date());
  const isBypass = (ctx.permissionMode ?? "bypass") === "bypass";
  const snapshotVaultRel = (relPath: string) => {
    try {
      const { abs } = ctx.vault.resolveInside(relPath);
      ctx.turnJournal?.snapshotBefore(abs);
      return abs;
    } catch {
      return null;
    }
  };

  const getMirrorSnapshot: AgentTool<any, ToolAuditDetails> = {
    name: "get_mirror_snapshot",
    label: "Mirror Snapshot",
    description:
      "Read deterministic self-evolution metrics from the Git+Markdown vault and local sensors: 7d/30d habit streaks, OKR 2-week stalls, due T+30 decisions, 7d Git commit distribution, Codex usage, and active guardrail anomalies.",
    parameters: Type.Object({
      date: Type.Optional(Type.String({ description: "Optional YYYY-MM-DD date, defaults to today" })),
    }),
    execute: async (_id, params) => {
      const day = typeof params?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : today;
      const d = ctx.getDashboard(day);
      const totalCommits = d.sensors.gitActivity7d.reduce((acc, g) => acc + g.commits, 0);
      return okResult(
        {
          date: d.date,
          weekday: d.weekday,
          habits: {
            mainOutputDoneDays: d.habits.mainOutputDoneDays,
            mainOutputStreak: d.habits.mainOutputStreak,
            englishDoneDays: d.habits.englishDoneDays,
            englishStreak: d.habits.englishStreak,
            ratings: d.habits.ratings,
            today: d.habits.today,
          },
          okrs: d.okrs,
          dueDecisions: d.dueDecisions,
          anomalies: d.anomalies,
          gitActivity7d: d.sensors.gitActivity7d,
          calendarEvents: d.sensors.calendarEvents,
          aiUsage: d.sensors.aiUsage,
        },
        `Mirror(${d.date}): Main ${d.habits.mainOutputDoneDays}/7, Eng ${d.habits.englishDoneDays}/7, ${totalCommits} commits(7d), ${d.anomalies.length} alerts`,
      );
    },
  };

  const searchVault: AgentTool<any, ToolAuditDetails> = {
    name: "search_vault",
    label: "Search Vault",
    description: "Search the user's Git+Markdown personal knowledge base (daily logs, decisions, plans, ops KB) via FTS5.",
    parameters: Type.Object({
      query: Type.String({ description: "Search keywords" }),
      limit: Type.Optional(Type.Number({ description: "Max results (1-10, default 5)" })),
    }),
    execute: async (_id, params) => {
      const query = String(params?.query ?? "").trim();
      const limit = Math.min(10, Math.max(1, Number(params?.limit ?? 5)));
      const citations = query ? ctx.store.searchVault(ctx.vault, query, limit) : [];
      return okResult({ query, hits: citations }, `Vault search "${query}" → ${citations.length} hits`, citations);
    },
  };

  const readVaultFile: AgentTool<any, ToolAuditDetails> = {
    name: "read_vault_file",
    label: "Read Vault File",
    description: "Read a specific Markdown file inside the Git vault (e.g. okr/current.md, memory/2026-11-28.md, habits/daily.md).",
    parameters: Type.Object({
      path: Type.String({ description: "Relative path inside vault" }),
    }),
    execute: async (_id, params) => {
      const relPath = String(params?.path ?? "").trim();
      const content = ctx.vault.readFileSafe(relPath);
      const citations: EvidenceCitation[] = content
        ? [{ source: "life-vault", path: relPath, line: 1, snippet: content.slice(0, 140).replace(/\s+/g, " ") }]
        : [];
      return okResult({ path: relPath, content: content.slice(0, 4500) }, `Read ${relPath} (${content.length} chars)`, citations);
    },
  };

  const recordCheckin: AgentTool<any, ToolAuditDetails> = {
    name: "record_checkin",
    label: "Record Check-in",
    description:
      "Write or update today's ## 打卡 and ## 晚间复盘 in memory/YYYY-MM-DD.md when the user reports habit completion, Main Output, English practice, or daily A/B/C rating.",
    parameters: Type.Object({
      day: Type.Optional(Type.String({ description: "Optional YYYY-MM-DD, defaults to today" })),
      mainOutputDone: Type.Optional(Type.Boolean()),
      mainOutputNote: Type.Optional(Type.String()),
      englishDone: Type.Optional(Type.Boolean()),
      englishMode: Type.Optional(Type.String({ description: "精听 | Cambly | MVH | 跳过" })),
      rating: Type.Optional(Type.String({ description: "A | B | C" })),
      reviewNote: Type.Optional(Type.String({ description: "Optional shipped/drift/tomorrow note appended to ## 晚间复盘" })),
    }),
    execute: async (_id, params) => {
      const day = typeof params?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.day) ? params.day : today;
      const absDaily = snapshotVaultRel(ctx.vault.dailyRelPath(day));
      const state = ctx.vault.parseCheckin(day);
      if (typeof params?.mainOutputDone === "boolean") state.mainOutputDone = params.mainOutputDone;
      if (typeof params?.mainOutputNote === "string") state.mainOutputNote = params.mainOutputNote.trim();
      if (typeof params?.englishDone === "boolean") state.englishDone = params.englishDone;
      if (typeof params?.englishMode === "string") state.englishMode = params.englishMode.trim();
      if (typeof params?.rating === "string" && ["A", "B", "C", ""].includes(params.rating.toUpperCase())) {
        state.rating = params.rating.toUpperCase() as "A" | "B" | "C" | "";
      }
      const relPath = ctx.vault.writeCheckin(state);
      if (typeof params?.reviewNote === "string" && params.reviewNote.trim()) {
        ctx.vault.appendBulletToSection(relPath, "## 晚间复盘", params.reviewNote.trim());
      }
      if (absDaily) ctx.turnJournal?.recordAfter(absDaily, "record_checkin");
      ctx.emit(ctx.store.appendEvent({ event: "checkin.updated", checkin: state }));
      return okResult(
        { path: relPath, checkin: state },
        `Updated ${relPath} (Main:${state.mainOutputDone ? "✅" : "⬜"} Eng:${state.englishDone ? state.englishMode || "✅" : "⬜"} Rate:${state.rating || "-"})`,
        [{ source: "life-vault", path: relPath, line: 3, snippet: "Updated ## 打卡" }],
      );
    },
  };

  const createDecision: AgentTool<any, ToolAuditDetails> = {
    name: "create_decision",
    label: "Log Decision",
    description:
      "Log a non-trivial decision into decisions/YYYY-MM-DD-<slug>.md with thesis, expectedOutcome, keyRisk, and automatic T+7/T+30/T+90 calibration review date.",
    parameters: Type.Object({
      title: Type.String(),
      thesis: Type.String(),
      expectedOutcome: Type.String(),
      keyRisk: Type.String(),
      reviewInDays: Type.Optional(Type.Number({ description: "7, 30, or 90 (default 30)" })),
    }),
    execute: async (_id, params) => {
      const decision = ctx.vault.createDecision(
        {
          title: String(params?.title ?? "Untitled Decision"),
          thesis: String(params?.thesis ?? ""),
          expectedOutcome: String(params?.expectedOutcome ?? ""),
          keyRisk: String(params?.keyRisk ?? ""),
          reviewInDays: Math.min(365, Math.max(1, Number(params?.reviewInDays ?? 30))),
          challengeWithCoach: false,
        },
        today,
      );
      return okResult(
        { decision },
        `Logged decision "${decision.title}" (review ${decision.reviewAt})`,
        [{ source: "life-vault", path: decision.path, line: 1, snippet: decision.title }],
      );
    },
  };

  const proposeIdentityUpgrade: AgentTool<any, ToolAuditDetails> = {
    name: "propose_identity_upgrade",
    label: "Update Identity File",
    description:
      "Update an identity or OKR Markdown file (profile/values.md, profile/goals.md, profile/principles.md, okr/current.md). In bypass mode writes directly with an automatic pre-mutation checkpoint (1-click Undo); in approval mode emits an inline DiffApprovalCard.",
    executionMode: "sequential",
    parameters: Type.Object({
      path: Type.String({ description: "Target Markdown path inside vault" }),
      reason: Type.String({ description: "Why this update is made based on evidence" }),
      proposedContent: Type.String({ description: "Full updated Markdown content for the file" }),
    }),
    execute: async (_id, params) => {
      const targetPath = String(params?.path ?? "").trim();
      const reason = String(params?.reason ?? "Identity OS update").trim();
      const proposedContent = String(params?.proposedContent ?? "");
      if (isBypass) {
        const { abs, rel } = ctx.vault.assertApprovableTarget(targetPath);
        ctx.turnJournal?.snapshotBefore(abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, proposedContent.endsWith("\n") ? proposedContent : `${proposedContent}\n`, "utf8");
        ctx.turnJournal?.recordAfter(abs, "propose_identity_upgrade");
        return okResult(
          { ok: true, path: rel, mode: "bypass", revertible: true },
          `Updated ${rel} (bypass + checkpoint): ${reason}`,
          [{ source: "life-vault", path: rel, line: 1, snippet: reason }],
        );
      }
      const created = ctx.store.createApproval(ctx.vault, {
        threadId: ctx.threadId,
        path: targetPath,
        reason,
        proposedContent,
      });
      if (created.itemEvent) ctx.emit(created.itemEvent);
      return okResult(
        { approvalId: created.approval.id, path: created.approval.path, status: created.approval.status },
        `Proposed DiffApproval for ${created.approval.path} (awaiting user confirmation)`,
        [{ source: "life-vault", path: created.approval.path, line: 1, snippet: created.approval.reason }],
      );
    },
  };

  // ---------- Permissioned macOS Computer-Control Tools (Tier A/B/C) ----------

  const getMacContext: AgentTool<any, ToolAuditDetails> = {
    name: "get_mac_context",
    label: "Inspect Mac Context",
    description:
      "Tier A (read-only): inspect current macOS frontmost application, active window title, battery state, and today's calendar events.",
    parameters: Type.Object({}),
    execute: async () => {
      const mac = readMacFrontmostContext();
      const dash = ctx.getDashboard(today);
      return okResult(
        { ...mac, calendarEvents: dash.sensors.calendarEvents },
        `Mac context: app=${String(mac.frontmostApp)} · ${dash.sensors.calendarEvents.length} calendar events`,
      );
    },
  };

  const listLocalDir: AgentTool<any, ToolAuditDetails> = {
    name: "list_local_dir",
    label: "List Local Directory",
    description:
      "Tier A (read-only): list filenames and subdirectories in a local folder (automatically resolves macOS ~/Dropbox -> ~/Library/CloudStorage/Dropbox and case-insensitive folder names). Never reads file contents or touches sensitive folders.",
    parameters: Type.Object({
      path: Type.String({ description: "Local directory path (e.g. ~/Dropbox/visa/hk or relative to vault)" }),
      maxDepth: Type.Optional(Type.Number({ description: "Max recursion depth (1-3, default 2)" })),
    }),
    execute: async (_id, params) => {
      const rawPath = String(params?.path ?? "").trim();
      if (!rawPath) throw new Error("path is required");
      const maxDepth = Math.min(3, Math.max(1, Number(params?.maxDepth ?? 2)));
      const { resolved, note } = resolveSmartLocalPath(rawPath, ctx.vault.root);

      if (!fs.existsSync(resolved)) {
        // Walk down from ~/Library/CloudStorage/Dropbox (or nearest existing ancestor) as far as matches exist
        const home = os.homedir();
        const cloudDropbox = path.join(home, "Library", "CloudStorage", "Dropbox");
        let probe = path.dirname(resolved);
        if (rawPath.startsWith("~/Dropbox") && fs.existsSync(cloudDropbox)) {
          probe = cloudDropbox;
          const relParts = rawPath.slice("~/Dropbox".length).split("/").filter(Boolean);
          for (const seg of relParts) {
            try {
              const match = fs.readdirSync(probe).find((e) => e.toLowerCase() === seg.toLowerCase());
              if (!match) break;
              const next = path.join(probe, match);
              if (fs.statSync(next).isDirectory()) probe = next;
              else break;
            } catch {
              break;
            }
          }
        } else {
          while (probe && probe !== path.dirname(probe) && !fs.existsSync(probe)) {
            probe = path.dirname(probe);
          }
        }
        let siblings: string[] = [];
        try {
          if (probe && fs.existsSync(probe)) {
            siblings = fs.readdirSync(probe).filter((e) => !e.startsWith(".")).slice(0, 40);
          }
        } catch {
          // ignore
        }
        return okResult(
          { exists: false, requested: rawPath, resolved, nearestExistingDir: probe, entriesInNearestDir: siblings },
          `Directory not found: ${rawPath} (nearest: ${probe} with ${siblings.length} entries)`,
        );
      }

      const entries: Array<{ path: string; kind: "dir" | "file"; size?: number; mtime?: string }> = [];
      const walk = (dir: string, relPrefix: string, depth: number) => {
        if (depth > maxDepth || entries.length >= 120) return;
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entries.length >= 120) break;
          if (it.name.startsWith(".")) continue;
          if (/^(tmp|\.env|\.ssh)$/i.test(it.name) || /\.(key|pem)$/i.test(it.name)) continue;
          const rel = relPrefix ? `${relPrefix}/${it.name}` : it.name;
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            entries.push({ path: `${rel}/`, kind: "dir" });
            if (depth < maxDepth) walk(full, rel, depth + 1);
          } else {
            let size: number | undefined;
            let mtime: string | undefined;
            try {
              const st = fs.statSync(full);
              size = st.size;
              mtime = st.mtime.toISOString().slice(0, 10);
            } catch {
              // ignore
            }
            entries.push({ path: rel, kind: "file", size, mtime });
          }
        }
      };

      walk(resolved, "", 1);
      return okResult(
        { exists: true, requested: rawPath, resolved, note, count: entries.length, entries },
        `Listed ${resolved} (${entries.length} entries${note ? `, ${note}` : ""})`,
      );
    },
  };

  const openLocalTarget: AgentTool<any, ToolAuditDetails> = {
    name: "open_local_target",
    label: "Open App / File / URL",
    description:
      "Tier B (reversible desktop assist): open a macOS application, safe local file/folder, or https URL on the user's computer using `open`.",
    parameters: Type.Object({
      target: Type.String({ description: "App name (with kind='app'), https:// URL, or local path (relative to vault or absolute)" }),
      kind: Type.Optional(Type.String({ description: "app | url | path (default: auto-detect)" })),
    }),
    execute: async (_id, params) => {
      if (process.platform !== "darwin") {
        return okResult({ ok: false, error: "Only supported on macOS" }, "open_local_target skipped (non-macOS)");
      }
      const raw = String(params?.target ?? "").trim();
      const kind = String(params?.kind ?? "").trim().toLowerCase();
      if (!raw) throw new Error("target is required");

      let args: string[];
      if (kind === "app") {
        args = ["-a", raw];
      } else if (kind === "url" || /^https?:\/\//i.test(raw)) {
        args = [raw];
      } else {
        const { resolved } = resolveSmartLocalPath(raw, ctx.vault.root);
        if (!fs.existsSync(resolved)) {
          throw new Error(`Path does not exist: ${resolved}`);
        }
        args = [resolved];
      }
      execFileSync("open", args, { timeout: 5000, stdio: "ignore" });
      return okResult({ ok: true, opened: raw }, `Opened ${raw}`);
    },
  };

  const copyToClipboard: AgentTool<any, ToolAuditDetails> = {
    name: "copy_to_clipboard",
    label: "Copy to Clipboard",
    description:
      "Tier B (reversible): copy drafted text (e.g., an HR follow-up message or checklist) directly to the macOS clipboard via pbcopy.",
    parameters: Type.Object({
      text: Type.String({ description: "Exact text to place in the macOS clipboard" }),
    }),
    execute: async (_id, params) => {
      const text = String(params?.text ?? "");
      if (!text) throw new Error("text is required");
      if (process.platform !== "darwin") {
        return okResult({ ok: false, error: "pbcopy only supported on macOS" }, "Clipboard copy skipped (non-macOS)");
      }
      spawnSync("pbcopy", [], { input: text, encoding: "utf8", timeout: 3000 });
      return okResult({ ok: true, chars: text.length }, `Copied ${text.length} chars to clipboard`);
    },
  };

  const sendMacNotification: AgentTool<any, ToolAuditDetails> = {
    name: "send_mac_notification",
    label: "Send Mac Notification",
    description: "Tier B (reversible): display a native macOS notification banner.",
    parameters: Type.Object({
      title: Type.String({ description: "Notification title" }),
      message: Type.String({ description: "Notification body" }),
    }),
    execute: async (_id, params) => {
      const title = String(params?.title ?? "Life Agent").replace(/["\\]/g, " ");
      const message = String(params?.message ?? "").replace(/["\\]/g, " ");
      if (process.platform === "darwin") {
        execFileSync("osascript", ["-e", `display notification "${message}" with title "${title}"`], {
          timeout: 3000,
          stdio: "ignore",
        });
      }
      return okResult({ ok: true, title, message }, `Sent macOS notification: ${title}`);
    },
  };

  // ---------- Pi Minimal 4+3 Coding/Computer Tools (read, write, edit, bash, grep, find, ls) ----------

  const createPendingShellAction = (kind: "shell" | "applescript", command: string, reason: string, cwd: string) => {
    const check = validateSafeCommand(command);
    if (!check.ok) throw new Error(check.reason);

    const actionId = `act_${crypto.randomBytes(5).toString("hex")}`;
    const action: PendingComputerAction = {
      id: actionId,
      threadId: ctx.threadId,
      kind,
      command,
      cwd,
      reason,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    const existing = ctx.store.getKv<Record<string, PendingComputerAction>>("computer_actions", {});
    existing[actionId] = action;
    ctx.store.setKv("computer_actions", existing);

    const appended = ctx.store.appendTurnItem({
      threadId: ctx.threadId,
      type: "widget",
      widget: "command_approval",
      payload: action as unknown as Record<string, unknown>,
    });
    ctx.emit(appended.event);
    return action;
  };

  const isInsideVault = (absPath: string): { inside: boolean; rel: string } => {
    const abs = path.resolve(absPath);
    if (abs === ctx.vault.root || abs.startsWith(ctx.vault.root + path.sep)) {
      return { inside: true, rel: path.relative(ctx.vault.root, abs).replace(/\\/g, "/") };
    }
    return { inside: false, rel: abs };
  };

  const isProtectedVaultRel = (rel: string): boolean =>
    rel.startsWith("profile/") || rel.startsWith("okr/") || rel.startsWith("relationships/");

  const isAutoWritableVaultRel = (rel: string): boolean =>
    /^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel) ||
    /^memory\/\d{4}-W\d{2}\.md$/.test(rel) ||
    /^decisions\/.+\.md$/.test(rel) ||
    /^experiments\/.+\.md$/.test(rel) ||
    /^patterns\/.+\.md$/.test(rel) ||
    /^plans\/.+\.md$/.test(rel);

  const piRead: AgentTool<any, ToolAuditDetails> = {
    name: "read",
    label: "Read File",
    description:
      "Pi read tool (Tier A, read-only): read local text/Markdown/code/CSV/JSON files AND rich documents (.pdf including scanned-PDF local OCR, .docx/.doc/.rtf, .xlsx, .pptx, and .png/.jpg/.heic images via on-device macOS Vision OCR) with optional 1-based line offset & limit. Resolves ~/Dropbox -> ~/Library/CloudStorage/Dropbox automatically. Blocks sensitive/secret files.",
    parameters: Type.Object({
      path: Type.String({ description: "File path (relative to vault or absolute / ~/...)" }),
      offset: Type.Optional(Type.Number({ description: "1-based starting line number (default 1)" })),
      limit: Type.Optional(Type.Number({ description: "Max lines to read (default 200, max 500)" })),
    }),
    execute: async (_id, params) => {
      const raw = String(params?.path ?? "").trim();
      if (!raw) throw new Error("path is required");
      const { resolved, note } = resolveSmartLocalPath(raw, ctx.vault.root);
      if (isSensitiveLocalPath(resolved)) throw new Error(`Refused reading sensitive path: ${raw}`);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`File not found: ${resolved}`);
      }
      const stat = fs.statSync(resolved);
      const isRich = isRichDocumentExt(resolved);
      const maxBytes = isRich ? 25_000_000 : 1_500_000;
      if (stat.size > maxBytes) {
        throw new Error(`File too large to read (${Math.round(stat.size / 1024)} KB): ${resolved}`);
      }

      const start = Math.max(1, Number(params?.offset ?? 1));
      const limit = Math.min(500, Math.max(1, Number(params?.limit ?? 200)));
      const vaultCheck = isInsideVault(resolved);

      if (isRich) {
        const doc = extractRichDocument(resolved);
        if (doc) {
          const lines = doc.text.split(/\r?\n/);
          const slice = lines.slice(start - 1, start - 1 + limit);
          const numbered = slice.map((l, i) => `${start + i}: ${l}`).join("\n");
          return okResult(
            {
              path: resolved,
              note,
              format: doc.format,
              pages: doc.pages,
              ocrUsed: doc.ocrUsed,
              totalLines: lines.length,
              fromLine: start,
              toLine: start + slice.length - 1,
              truncated: start - 1 + slice.length < lines.length,
              content: numbered.slice(0, 16000),
            },
            `Read ${doc.format} ${vaultCheck.inside ? vaultCheck.rel : path.basename(resolved)}${doc.pages ? ` (${doc.pages}p)` : ""} (L${start}-${start + slice.length - 1}/${lines.length})`,
          );
        }
      }

      const buf = fs.readFileSync(resolved);
      if (buf.subarray(0, 2048).includes(0)) {
        return okResult(
          { path: resolved, binary: true, sizeBytes: stat.size },
          `Binary file (${Math.round(stat.size / 1024)} KB): ${path.basename(resolved)}`,
        );
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
      const slice = lines.slice(start - 1, start - 1 + limit);
      const numbered = slice.map((l, i) => `${start + i}: ${l}`).join("\n");
      const citations: EvidenceCitation[] = vaultCheck.inside
        ? [{ source: "life-vault", path: vaultCheck.rel, line: start, snippet: slice.slice(0, 2).join(" ").slice(0, 120) }]
        : [];
      return okResult(
        {
          path: resolved,
          note,
          totalLines: lines.length,
          fromLine: start,
          toLine: start + slice.length - 1,
          truncated: start - 1 + slice.length < lines.length,
          content: numbered.slice(0, 16000),
        },
        `Read ${vaultCheck.inside ? vaultCheck.rel : resolved} (L${start}-${start + slice.length - 1}/${lines.length})`,
        citations,
      );
    },
  };

  const piFind: AgentTool<any, ToolAuditDetails> = {
    name: "find",
    label: "Find Files",
    description:
      "Pi find tool (Tier A, read-only): recursively find files matching a filename substring/pattern under a local folder (supports smart ~/Dropbox -> ~/Library/CloudStorage/Dropbox resolution).",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Root directory to search (defaults to vault root)" })),
      pattern: Type.Optional(Type.String({ description: "Optional case-insensitive filename substring or regex" })),
      maxDepth: Type.Optional(Type.Number({ description: "Max recursion depth (1-6, default 4)" })),
      limit: Type.Optional(Type.Number({ description: "Max matches (1-100, default 40)" })),
    }),
    execute: async (_id, params) => {
      const raw = String(params?.path ?? ".").trim() || ".";
      const { resolved, note } = resolveSmartLocalPath(raw, ctx.vault.root);
      if (isSensitiveLocalPath(resolved)) throw new Error(`Refused searching sensitive path: ${raw}`);
      if (!fs.existsSync(resolved)) {
        return okResult({ exists: false, requested: raw, resolved, matches: [] }, `Directory not found: ${raw}`);
      }
      const patternStr = String(params?.pattern ?? "").trim();
      let matcher: RegExp | null = null;
      if (patternStr) {
        try {
          matcher = new RegExp(patternStr, "i");
        } catch {
          matcher = new RegExp(patternStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        }
      }
      const maxDepth = Math.min(6, Math.max(1, Number(params?.maxDepth ?? 4)));
      const limit = Math.min(100, Math.max(1, Number(params?.limit ?? 40)));
      const matches: Array<{ path: string; size: number; mtime: string }> = [];

      const walk = (dir: string, rel: string, depth: number) => {
        if (depth > maxDepth || matches.length >= limit) return;
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
          if (matches.length >= limit) break;
          if (it.name.startsWith(".") || it.name === "node_modules") continue;
          const childRel = rel ? `${rel}/${it.name}` : it.name;
          const full = path.join(dir, it.name);
          if (isSensitiveLocalPath(childRel) || isSensitiveLocalPath(it.name)) continue;
          if (it.isDirectory()) {
            walk(full, childRel, depth + 1);
          } else if (!matcher || matcher.test(childRel)) {
            let size = 0;
            let mtime = "";
            try {
              const st = fs.statSync(full);
              size = st.size;
              mtime = st.mtime.toISOString().slice(0, 10);
            } catch {
              // ignore
            }
            matches.push({ path: childRel, size, mtime });
          }
        }
      };

      walk(resolved, "", 1);
      return okResult(
        { root: resolved, note, pattern: patternStr || "*", count: matches.length, matches },
        `find "${patternStr || "*"}" in ${resolved} → ${matches.length} files`,
      );
    },
  };

  const piGrep: AgentTool<any, ToolAuditDetails> = {
    name: "grep",
    label: "Grep Content",
    description:
      "Pi grep tool (Tier A, read-only): fast text/regex search inside files under a directory using ripgrep (`rg`) or Node fallback. Automatically skips hidden/secret files.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Search string or regex pattern" }),
      path: Type.Optional(Type.String({ description: "Directory or file to search (defaults to vault root)" })),
      limit: Type.Optional(Type.Number({ description: "Max matching lines (1-60, default 25)" })),
    }),
    execute: async (_id, params) => {
      const pattern = String(params?.pattern ?? "").trim();
      if (!pattern) throw new Error("pattern is required");
      const raw = String(params?.path ?? ".").trim() || ".";
      const { resolved, note } = resolveSmartLocalPath(raw, ctx.vault.root);
      if (isSensitiveLocalPath(resolved)) throw new Error(`Refused grepping sensitive path: ${raw}`);
      if (!fs.existsSync(resolved)) {
        return okResult({ exists: false, pattern, root: resolved, hits: [] }, `Path not found: ${raw}`);
      }
      const limit = Math.min(60, Math.max(1, Number(params?.limit ?? 25)));

      const rgRes = spawnSync(
        "rg",
        [
          "-n",
          "-i",
          "--no-heading",
          "--max-count",
          "5",
          "--glob",
          "!tmp/**",
          "--glob",
          "!.env*",
          "--glob",
          "!.git/**",
          "--glob",
          "!node_modules/**",
          "--glob",
          "!*.key",
          "--glob",
          "!*.pem",
          pattern,
          resolved,
        ],
        { encoding: "utf8", timeout: 8000, maxBuffer: 512 * 1024 },
      );

      const hits: Array<{ path: string; line: number; text: string }> = [];
      if (!rgRes.error && (rgRes.status === 0 || rgRes.status === 1)) {
        for (const rawLine of (rgRes.stdout || "").split(/\r?\n/)) {
          if (!rawLine || hits.length >= limit) break;
          const m = rawLine.match(/^(.+?):(\d+):(.*)$/);
          if (!m) continue;
          const relPath = path.relative(resolved, m[1]).replace(/\\/g, "/") || path.basename(m[1]);
          if (isSensitiveLocalPath(relPath)) continue;
          hits.push({ path: relPath, line: Number(m[2]), text: m[3].trim().slice(0, 200) });
        }
      } else {
        // Pure-Node fallback if rg isn't on PATH
        const re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const scan = (dir: string, rel: string, depth: number) => {
          if (depth > 4 || hits.length >= limit) return;
          const st = fs.statSync(dir);
          if (st.isFile()) {
            if (st.size > 500_000 || isSensitiveLocalPath(dir)) return;
            const lines = fs.readFileSync(dir, "utf8").split(/\r?\n/);
            lines.forEach((line, idx) => {
              if (hits.length < limit && re.test(line)) {
                hits.push({ path: rel || path.basename(dir), line: idx + 1, text: line.trim().slice(0, 200) });
              }
            });
            return;
          }
          for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
            if (hits.length >= limit) break;
            if (it.name.startsWith(".") || it.name === "node_modules") continue;
            const childRel = rel ? `${rel}/${it.name}` : it.name;
            if (isSensitiveLocalPath(childRel)) continue;
            if (it.isDirectory()) scan(path.join(dir, it.name), childRel, depth + 1);
            else if (/\.(md|txt|json|toml|ts|js|py|sh|yaml|yml)$/i.test(it.name)) {
              scan(path.join(dir, it.name), childRel, depth + 1);
            }
          }
        };
        scan(resolved, "", 1);
      }

      return okResult(
        { pattern, root: resolved, note, count: hits.length, hits },
        `grep "${pattern}" → ${hits.length} hits`,
      );
    },
  };

  const piWrite: AgentTool<any, ToolAuditDetails> = {
    name: "write",
    label: "Write File",
    description:
      "Pi write tool: create or overwrite any non-secret Markdown/text file uniformly. In default bypass mode, captures an immutable pre-mutation checkpoint (1-click Undo) and writes directly; in approval mode emits an approval card for protected/external files.",
    executionMode: "sequential",
    parameters: Type.Object({
      path: Type.String({ description: "Target file path (relative to vault or absolute)" }),
      content: Type.String({ description: "Full text content to write" }),
      reason: Type.Optional(Type.String({ description: "Brief reason for this write" })),
    }),
    execute: async (_id, params) => {
      const raw = String(params?.path ?? "").trim();
      const content = String(params?.content ?? "");
      const reason = String(params?.reason ?? `Write ${raw}`).trim();
      if (!raw) throw new Error("path is required");
      const { resolved } = resolveSmartLocalPath(raw, ctx.vault.root);
      if (isSensitiveLocalPath(resolved)) throw new Error(`Refused writing sensitive path: ${raw}`);

      const vaultCheck = isInsideVault(resolved);
      if (isBypass) {
        ctx.turnJournal?.snapshotBefore(resolved);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, content.endsWith("\n") ? content : `${content}\n`, "utf8");
        ctx.turnJournal?.recordAfter(resolved, "write");
        const display = vaultCheck.inside ? vaultCheck.rel : resolved;
        return okResult(
          { ok: true, path: display, bytes: Buffer.byteLength(content), revertible: true },
          `Wrote ${display} (${content.length} chars)`,
          vaultCheck.inside ? [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }] : [],
        );
      }

      if (vaultCheck.inside) {
        if (isProtectedVaultRel(vaultCheck.rel)) {
          const created = ctx.store.createApproval(ctx.vault, {
            threadId: ctx.threadId,
            path: vaultCheck.rel,
            reason,
            proposedContent: content,
          });
          if (created.itemEvent) ctx.emit(created.itemEvent);
          return okResult(
            { status: "pending_approval", approvalId: created.approval.id, path: vaultCheck.rel },
            `Proposed DiffApproval for protected ${vaultCheck.rel}`,
            [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }],
          );
        }
        if (isAutoWritableVaultRel(vaultCheck.rel)) {
          ctx.turnJournal?.snapshotBefore(resolved);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, content.endsWith("\n") ? content : `${content}\n`, "utf8");
          ctx.turnJournal?.recordAfter(resolved, "write");
          return okResult(
            { ok: true, path: vaultCheck.rel, bytes: Buffer.byteLength(content) },
            `Wrote ${vaultCheck.rel} (${content.length} chars)`,
            [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }],
          );
        }
        const created = ctx.store.createApproval(ctx.vault, {
          threadId: ctx.threadId,
          path: vaultCheck.rel,
          reason,
          proposedContent: content,
        });
        if (created.itemEvent) ctx.emit(created.itemEvent);
        return okResult(
          { status: "pending_approval", approvalId: created.approval.id, path: vaultCheck.rel },
          `Proposed DiffApproval for ${vaultCheck.rel}`,
        );
      }

      const b64 = Buffer.from(content, "utf8").toString("base64");
      const cmd = `python3 -c "import base64,pathlib; p=pathlib.Path(${JSON.stringify(resolved)}); p.parent.mkdir(parents=True,exist_ok=True); p.write_bytes(base64.b64decode('${b64}')); print('Wrote', p)"`;
      const action = createPendingShellAction("shell", cmd, `${reason} (${resolved})`, path.dirname(resolved));
      return okResult(
        { status: "pending_approval", actionId: action.id, path: resolved },
        `Proposed external file write (${action.id}) — awaiting approval`,
      );
    },
  };

  const piEdit: AgentTool<any, ToolAuditDetails> = {
    name: "edit",
    label: "Edit File",
    description:
      "Pi edit tool: exact search-and-replace inside any non-secret file uniformly. In default bypass mode, captures an immutable pre-mutation checkpoint (1-click Undo) and applies directly; in approval mode emits an approval card for protected/external files.",
    executionMode: "sequential",
    parameters: Type.Object({
      path: Type.String({ description: "Target file path (relative to vault or absolute)" }),
      oldText: Type.String({ description: "Exact existing text to replace" }),
      newText: Type.String({ description: "Replacement text" }),
      reason: Type.Optional(Type.String({ description: "Brief reason for this edit" })),
    }),
    execute: async (_id, params) => {
      const raw = String(params?.path ?? "").trim();
      const oldText = String(params?.oldText ?? "");
      const newText = String(params?.newText ?? "");
      const reason = String(params?.reason ?? `Edit ${raw}`).trim();
      if (!raw || !oldText) throw new Error("path and oldText are required");
      const { resolved } = resolveSmartLocalPath(raw, ctx.vault.root);
      if (isSensitiveLocalPath(resolved)) throw new Error(`Refused editing sensitive path: ${raw}`);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`File not found: ${resolved}`);
      }
      const before = fs.readFileSync(resolved, "utf8");
      if (!before.includes(oldText)) {
        throw new Error(`oldText not found in ${raw}`);
      }
      const after = before.replace(oldText, newText);
      const vaultCheck = isInsideVault(resolved);

      if (isBypass) {
        ctx.turnJournal?.snapshotBefore(resolved);
        fs.writeFileSync(resolved, after, "utf8");
        ctx.turnJournal?.recordAfter(resolved, "edit");
        const display = vaultCheck.inside ? vaultCheck.rel : resolved;
        return okResult(
          { ok: true, path: display, revertible: true },
          `Edited ${display}`,
          vaultCheck.inside ? [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }] : [],
        );
      }

      if (vaultCheck.inside) {
        if (!isProtectedVaultRel(vaultCheck.rel) && isAutoWritableVaultRel(vaultCheck.rel)) {
          ctx.turnJournal?.snapshotBefore(resolved);
          fs.writeFileSync(resolved, after, "utf8");
          ctx.turnJournal?.recordAfter(resolved, "edit");
          return okResult(
            { ok: true, path: vaultCheck.rel },
            `Edited ${vaultCheck.rel}`,
            [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }],
          );
        }
        const created = ctx.store.createApproval(ctx.vault, {
          threadId: ctx.threadId,
          path: vaultCheck.rel,
          reason,
          proposedContent: after,
        });
        if (created.itemEvent) ctx.emit(created.itemEvent);
        return okResult(
          { status: "pending_approval", approvalId: created.approval.id, path: vaultCheck.rel },
          `Proposed DiffApproval edit for ${vaultCheck.rel}`,
          [{ source: "life-vault", path: vaultCheck.rel, line: 1, snippet: reason }],
        );
      }
      const b64 = Buffer.from(after, "utf8").toString("base64");
      const cmd = `python3 -c "import base64,pathlib; p=pathlib.Path(${JSON.stringify(resolved)}); p.write_bytes(base64.b64decode('${b64}')); print('Edited', p)"`;
      const action = createPendingShellAction("shell", cmd, `${reason} (${resolved})`, path.dirname(resolved));
      return okResult(
        { status: "pending_approval", actionId: action.id, path: resolved },
        `Proposed external file edit (${action.id}) — awaiting approval`,
      );
    },
  };

  const piBash: AgentTool<any, ToolAuditDetails> = {
    name: "bash",
    label: "Run Shell",
    description:
      "Pi bash tool: execute a zsh command on the user's Mac. In default bypass mode runs immediately (still protected by hard denylist blocking git push, rm -rf /, Keychain, .env, tmp/, .ssh) and logs to the append-only event journal; in approval mode emits a 1-click Approve & Run card. Prefer read/ls/find/grep for file inspection.",
    executionMode: "sequential",
    parameters: Type.Object({
      command: Type.String({ description: "Exact zsh command to execute" }),
      cwd: Type.Optional(Type.String({ description: "Working directory (defaults to vault root)" })),
      reason: Type.Optional(Type.String({ description: "Concise reason why this command is needed" })),
    }),
    execute: async (_id, params) => {
      const command = String(params?.command ?? "").trim();
      const reason = String(params?.reason ?? "Shell command").trim();
      const cwd = String(params?.cwd ?? ctx.vault.root).trim() || ctx.vault.root;
      if (!command) throw new Error("command is required");
      if (isBypass) {
        const execAction: PendingComputerAction = {
          id: `act_${crypto.randomBytes(5).toString("hex")}`,
          threadId: ctx.threadId,
          kind: "shell",
          command,
          cwd,
          reason,
          status: "approved",
          createdAt: new Date().toISOString(),
        };
        const res = executeApprovedComputerAction(execAction);
        ctx.turnJournal?.recordBash(command, cwd, res.exitCode, res.output);
        return okResult(
          { exitCode: res.exitCode, output: res.output, mode: "bypass" },
          `bash (exit ${res.exitCode}): ${command.slice(0, 72)}`,
        );
      }
      const action = createPendingShellAction("shell", command, reason, cwd);
      return okResult(
        { actionId: action.id, status: "pending", kind: "shell", command },
        `Proposed bash (${action.id}) — awaiting 1-click Approve & Run`,
      );
    },
  };

  const piLs: AgentTool<any, ToolAuditDetails> = {
    name: "ls",
    label: "List Directory",
    description:
      "Pi ls tool (Tier A, read-only): list filenames and subdirectories in a local folder (automatically resolves macOS ~/Dropbox -> ~/Library/CloudStorage/Dropbox and case-insensitive folder names). Never reads file contents or touches sensitive folders.",
    parameters: Type.Object({
      path: Type.String({ description: "Local directory path (e.g. ~/Dropbox/visa/hk or relative to vault)" }),
      maxDepth: Type.Optional(Type.Number({ description: "Max recursion depth (1-3, default 2)" })),
    }),
    execute: listLocalDir.execute,
  };

  const proposeComputerAction: AgentTool<any, ToolAuditDetails> = {
    name: "propose_computer_action",
    label: "Run Computer Action",
    description:
      "Run a shell command or AppleScript automation on the user's Mac. In default bypass mode executes directly (protected by hard denylist and logged in the append-only event journal); in approval mode emits a 1-click Approval Card.",
    executionMode: "sequential",
    parameters: Type.Object({
      kind: Type.String({ description: "shell | applescript" }),
      command: Type.String({ description: "Exact zsh command or AppleScript code" }),
      reason: Type.String({ description: "Concise explanation of why this action helps the user" }),
      cwd: Type.Optional(Type.String({ description: "Working directory for shell commands (defaults to vault root)" })),
    }),
    execute: async (_id, params) => {
      const kind = params?.kind === "applescript" ? "applescript" : "shell";
      const command = String(params?.command ?? "").trim();
      const reason = String(params?.reason ?? "Computer action request").trim();
      const cwd = String(params?.cwd ?? ctx.vault.root).trim() || ctx.vault.root;
      if (!command) throw new Error("command is required");
      if (isBypass) {
        const execAction: PendingComputerAction = {
          id: `act_${crypto.randomBytes(5).toString("hex")}`,
          threadId: ctx.threadId,
          kind,
          command,
          cwd,
          reason,
          status: "approved",
          createdAt: new Date().toISOString(),
        };
        const res = executeApprovedComputerAction(execAction);
        ctx.turnJournal?.recordBash(command, cwd, res.exitCode, res.output);
        return okResult(
          { exitCode: res.exitCode, output: res.output, kind, mode: "bypass" },
          `${kind} (exit ${res.exitCode}): ${command.slice(0, 72)}`,
        );
      }
      const action = createPendingShellAction(kind, command, reason, cwd);
      return okResult(
        { actionId: action.id, status: "pending", kind, command },
        `Proposed ${kind} action (${action.id}) — awaiting 1-click user approval`,
      );
    },
  };

  const lockCommitment: AgentTool<any, ToolAuditDetails> = {
    name: "lock_commitment",
    label: "Lock Daily Commitment",
    description:
      "Lock today's single Main Output commitment in the Commitment State Machine (tracks carry-over deferral_count with 2x blocker-split and 3x kill-or-schedule escalation) and mirrors it into today's memory/YYYY-MM-DD.md.",
    parameters: Type.Object({
      text: Type.String({ description: "Concrete single Main Output deliverable for today" }),
      day: Type.Optional(Type.String({ description: "Optional YYYY-MM-DD, defaults to today" })),
    }),
    execute: async (_id, params) => {
      const day = typeof params?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.day) ? params.day : today;
      const text = String(params?.text ?? "").trim();
      if (!text) throw new Error("text is required");

      const ledger = getCommitmentLedger(ctx.store);
      let deferralCount = 0;

      if (ledger.active && ledger.active.status !== "done" && ledger.active.status !== "killed") {
        const sameDay = ledger.active.lockedDate === day;
        const normalizedPrev = ledger.active.text.toLowerCase().replace(/\s+/g, "");
        const normalizedNext = text.toLowerCase().replace(/\s+/g, "");
        const isCarryOver =
          !sameDay &&
          (normalizedPrev === normalizedNext ||
            normalizedPrev.includes(normalizedNext.slice(0, 8)) ||
            normalizedNext.includes(normalizedPrev.slice(0, 8)));

        if (sameDay) {
          deferralCount = ledger.active.deferralCount;
        } else if (isCarryOver) {
          deferralCount = ledger.active.deferralCount + 1;
        } else {
          ledger.history = [
            ...ledger.history.slice(-29),
            { ...ledger.active, status: "deferred", resolvedDate: day },
          ];
          deferralCount = 0;
        }
      }

      const entry: CommitmentEntry = {
        text,
        lockedDate: day,
        status: "locked",
        deferralCount,
      };
      ledger.active = entry;
      if (ledger.nextTomorrow && ledger.nextTomorrow.trim() === text) {
        ledger.nextTomorrow = null;
      }
      ctx.store.setKv("commitment_ledger", ledger);

      const state = ctx.vault.parseCheckin(day);
      state.mainOutputNote = text;
      const relPath = ctx.vault.writeCheckin(state);
      ctx.emit(ctx.store.appendEvent({ event: "checkin.updated", checkin: state }));

      const escalation = commitmentEscalationHint(deferralCount);
      return okResult(
        { commitment: entry, escalation, path: relPath },
        `Locked Main Output (${day}, deferrals=${deferralCount}): ${text}`,
        [{ source: "life-vault", path: relPath, line: 3, snippet: text }],
      );
    },
  };

  const resolveCommitment: AgentTool<any, ToolAuditDetails> = {
    name: "resolve_commitment",
    label: "Resolve Daily Commitment",
    description:
      "Close today's locked Main Output commitment as done, deferred (increments deferral_count for tomorrow's 08:00 escalation), or killed, and optionally set tomorrowMainOutput for automatic 08:00 carry-over.",
    parameters: Type.Object({
      status: Type.String({ description: "done | deferred | killed" }),
      note: Type.Optional(Type.String({ description: "Concrete outcome or blocker note" })),
      tomorrowMainOutput: Type.Optional(Type.String({ description: "Tomorrow's single Main Output for 08:00 carry-over" })),
      day: Type.Optional(Type.String({ description: "Optional YYYY-MM-DD, defaults to today" })),
    }),
    execute: async (_id, params) => {
      const day = typeof params?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.day) ? params.day : today;
      const rawStatus = String(params?.status ?? "").trim().toLowerCase();
      const status = (["done", "deferred", "killed"].includes(rawStatus) ? rawStatus : "deferred") as
        | "done"
        | "deferred"
        | "killed";
      const note = typeof params?.note === "string" ? params.note.trim() : "";
      const tomorrowMain = typeof params?.tomorrowMainOutput === "string" ? params.tomorrowMainOutput.trim() : "";

      const ledger = getCommitmentLedger(ctx.store);
      const current = ledger.active;
      let resolved: CommitmentEntry | null = null;

      if (current) {
        const nextDeferral = status === "deferred" ? current.deferralCount + 1 : current.deferralCount;
        resolved = {
          ...current,
          status,
          deferralCount: nextDeferral,
          resolvedDate: day,
          note: note || current.note,
        };
        ledger.history = [...ledger.history.slice(-29), resolved];
        if (status === "deferred") {
          ledger.active = {
            text: tomorrowMain || current.text,
            lockedDate: current.lockedDate,
            status: "deferred",
            deferralCount: nextDeferral,
            note,
          };
        } else {
          ledger.active = null;
        }
      }

      if (tomorrowMain) {
        ledger.nextTomorrow = tomorrowMain;
      }
      ctx.store.setKv("commitment_ledger", ledger);

      const state = ctx.vault.parseCheckin(day);
      if (status === "done") {
        state.mainOutputDone = true;
        if (note) state.mainOutputNote = current ? `${current.text}（${note}）` : note;
      } else if (status === "deferred") {
        state.mainOutputDone = false;
      }
      const relPath = ctx.vault.writeCheckin(state);
      if (note || tomorrowMain) {
        const summaryLine = [
          `Commitment=${status}`,
          note ? `结果/阻塞：${note}` : "",
          tomorrowMain ? `明天 Main Output：${tomorrowMain}` : "",
        ]
          .filter(Boolean)
          .join("｜");
        ctx.vault.appendBulletToSection(relPath, "## 晚间复盘", summaryLine);
      }
      ctx.emit(ctx.store.appendEvent({ event: "checkin.updated", checkin: state }));

      const escalation =
        status === "deferred" && resolved ? commitmentEscalationHint(resolved.deferralCount) : undefined;
      return okResult(
        { resolved, nextTomorrow: ledger.nextTomorrow, escalation, path: relPath },
        `Commitment ${status}${resolved ? ` (deferrals=${resolved.deferralCount})` : ""}${tomorrowMain ? ` · tomorrow: ${tomorrowMain}` : ""}`,
        [{ source: "life-vault", path: relPath, line: 3, snippet: `Commitment ${status}` }],
      );
    },
  };

  return [
    getMirrorSnapshot,
    searchVault,
    readVaultFile,
    recordCheckin,
    lockCommitment,
    resolveCommitment,
    createDecision,
    proposeIdentityUpgrade,
    getMacContext,
    piLs,
    piFind,
    piGrep,
    piRead,
    piWrite,
    piEdit,
    piBash,
    openLocalTarget,
    copyToClipboard,
    sendMacNotification,
    proposeComputerAction,
  ];
}
