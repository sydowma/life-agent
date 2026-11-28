import { formatDateISO, type RuntimeStore, type VaultDriver } from "@life-agent/core";
import type { EvidenceCitation, MirrorDashboard, ServerEvent } from "@life-agent/protocol";
import type { ToolCall, ToolDefinition } from "@life-agent/providers";

export const SELF_EVOLUTION_TOOLS: ToolDefinition[] = [
  {
    name: "get_mirror_snapshot",
    description:
      "Read deterministic self-evolution metrics: 7d/30d habit streaks, OKR 2-week stalls, due T+30 decisions, 7d Git commit distribution, Codex usage, and active anomalies.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional YYYY-MM-DD date, defaults to today" },
      },
    },
  },
  {
    name: "search_vault",
    description: "Search the user's personal Markdown vault (daily logs, decisions, plans, ops KB) via FTS5.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords" },
        limit: { type: "number", description: "Max results (1-10, default 5)" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_vault_file",
    description: "Read a specific Markdown file inside the vault (e.g. okr/current.md, memory/2026-11-28.md).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside vault" },
      },
      required: ["path"],
    },
  },
  {
    name: "record_checkin",
    description:
      "Write or update today's ## 打卡 and ## 晚间复盘 in memory/YYYY-MM-DD.md when the user reports habit completion, Main Output, English practice, or daily A/B/C rating.",
    parameters: {
      type: "object",
      properties: {
        day: { type: "string", description: "Optional YYYY-MM-DD, defaults to today" },
        mainOutputDone: { type: "boolean" },
        mainOutputNote: { type: "string" },
        englishDone: { type: "boolean" },
        englishMode: { type: "string", description: "精听 | Cambly | MVH | 跳过" },
        rating: { type: "string", enum: ["A", "B", "C", ""] },
        reviewNote: { type: "string", description: "Optional shipped/drift/tomorrow note appended to ## 晚间复盘" },
      },
    },
  },
  {
    name: "create_decision",
    description:
      "Log a non-trivial decision into decisions/YYYY-MM-DD-<slug>.md with thesis, expectedOutcome, keyRisk, and automatic T+7/T+30/T+90 calibration review date.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        thesis: { type: "string" },
        expectedOutcome: { type: "string" },
        keyRisk: { type: "string" },
        reviewInDays: { type: "number", description: "7, 30, or 90 (default 30)" },
      },
      required: ["title", "thesis", "expectedOutcome", "keyRisk"],
    },
  },
  {
    name: "propose_identity_upgrade",
    description:
      "Propose a line-level edit to a protected identity file (profile/values.md, profile/goals.md, profile/principles.md, okr/current.md, relationships/family.md). Emits an inline DiffApprovalCard for explicit user approval — never writes without approval.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target protected Markdown path" },
        reason: { type: "string", description: "Why this upgrade is proposed based on evidence" },
        proposedContent: { type: "string", description: "Full updated Markdown content for the file" },
      },
      required: ["path", "reason", "proposedContent"],
    },
  },
];

export interface ToolExecutionContext {
  threadId: string;
  vault: VaultDriver;
  store: RuntimeStore;
  getDashboard: (day?: string) => MirrorDashboard;
  emit: (event: ServerEvent) => void;
}

export interface ToolExecutionResult {
  summary: string;
  citations: EvidenceCitation[];
  output: unknown;
}

export function executeSelfEvolutionTool(call: ToolCall, ctx: ToolExecutionContext): ToolExecutionResult {
  const args = call.arguments ?? {};
  const today = formatDateISO(new Date());

  if (call.name === "get_mirror_snapshot") {
    const day = typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : today;
    const d = ctx.getDashboard(day);
    const totalCommits = d.sensors.gitActivity7d.reduce((acc, g) => acc + g.commits, 0);
    return {
      summary: `Mirror(${d.date}): Main ${d.habits.mainOutputDoneDays}/7, Eng ${d.habits.englishDoneDays}/7, ${totalCommits} commits(7d), ${d.anomalies.length} alerts`,
      citations: [],
      output: {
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
        aiUsage: d.sensors.aiUsage,
      },
    };
  }

  if (call.name === "search_vault") {
    const query = String(args.query ?? "").trim();
    const limit = Math.min(10, Math.max(1, Number(args.limit ?? 5)));
    const citations = query ? ctx.store.searchVault(ctx.vault, query, limit) : [];
    return {
      summary: `Vault search "${query}" → ${citations.length} hits`,
      citations,
      output: { query, hits: citations },
    };
  }

  if (call.name === "read_vault_file") {
    const relPath = String(args.path ?? "").trim();
    const content = ctx.vault.readFileSafe(relPath);
    return {
      summary: `Read ${relPath} (${content.length} chars)`,
      citations: content
        ? [{ source: "life-vault", path: relPath, line: 1, snippet: content.slice(0, 140).replace(/\s+/g, " ") }]
        : [],
      output: { path: relPath, content: content.slice(0, 4500) },
    };
  }

  if (call.name === "record_checkin") {
    const day = typeof args.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.day) ? args.day : today;
    const state = ctx.vault.parseCheckin(day);
    if (typeof args.mainOutputDone === "boolean") state.mainOutputDone = args.mainOutputDone;
    if (typeof args.mainOutputNote === "string") state.mainOutputNote = args.mainOutputNote.trim();
    if (typeof args.englishDone === "boolean") state.englishDone = args.englishDone;
    if (typeof args.englishMode === "string") state.englishMode = args.englishMode.trim();
    if (typeof args.rating === "string" && ["A", "B", "C", ""].includes(args.rating.toUpperCase())) {
      state.rating = args.rating.toUpperCase() as "A" | "B" | "C" | "";
    }
    const relPath = ctx.vault.writeCheckin(state);
    if (typeof args.reviewNote === "string" && args.reviewNote.trim()) {
      ctx.vault.appendBulletToSection(relPath, "## 晚间复盘", args.reviewNote.trim());
    }
    ctx.emit(ctx.store.appendEvent({ event: "checkin.updated", checkin: state }));
    return {
      summary: `Updated ${relPath} (Main:${state.mainOutputDone ? "✅" : "⬜"} Eng:${state.englishDone ? state.englishMode || "✅" : "⬜"} Rate:${state.rating || "-"})`,
      citations: [{ source: "life-vault", path: relPath, line: 3, snippet: "Updated ## 打卡" }],
      output: { path: relPath, checkin: state },
    };
  }

  if (call.name === "create_decision") {
    const decision = ctx.vault.createDecision(
      {
        title: String(args.title ?? "Untitled Decision"),
        thesis: String(args.thesis ?? ""),
        expectedOutcome: String(args.expectedOutcome ?? ""),
        keyRisk: String(args.keyRisk ?? ""),
        reviewInDays: Math.min(365, Math.max(1, Number(args.reviewInDays ?? 30))),
        challengeWithCoach: false,
      },
      today,
    );
    return {
      summary: `Logged decision "${decision.title}" (review ${decision.reviewAt})`,
      citations: [{ source: "life-vault", path: decision.path, line: 1, snippet: decision.title }],
      output: { decision },
    };
  }

  if (call.name === "propose_identity_upgrade") {
    const created = ctx.store.createApproval(ctx.vault, {
      threadId: ctx.threadId,
      path: String(args.path ?? ""),
      reason: String(args.reason ?? "Identity OS upgrade proposal"),
      proposedContent: String(args.proposedContent ?? ""),
    });
    if (created.itemEvent) ctx.emit(created.itemEvent);
    return {
      summary: `Proposed DiffApproval for ${created.approval.path} (awaiting user confirmation)`,
      citations: [{ source: "life-vault", path: created.approval.path, line: 1, snippet: created.approval.reason }],
      output: { approvalId: created.approval.id, path: created.approval.path, status: created.approval.status },
    };
  }

  throw new Error(`Unknown tool: ${call.name}`);
}
