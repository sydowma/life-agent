import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  buildMirrorDashboard,
  detectAnomalies,
  formatDateISO,
  formatMorningCard,
  isoWeekId,
  RuntimeStore,
  VaultDriver,
} from "@life-agent/core";
import {
  CheckinRequestSchema,
  CreateApprovalRequestSchema,
  CreateDecisionRequestSchema,
  CreateExperimentRequestSchema,
  MobileSensorIngestSchema,
  ResolveApprovalRequestSchema,
  ReviewDecisionRequestSchema,
  SendMessageRequestSchema,
  ThreadKindSchema,
  type ServerEvent,
} from "@life-agent/protocol";
import { TwoSpeedProviderRouter, type ProviderAdapter } from "@life-agent/providers";
import { collectSensorSnapshot } from "@life-agent/sensors";
import { z } from "zod";
import { EventJournal } from "./event-journal.js";
import { resolvePiBackendConfig, runPiAgentTurn } from "./pi-runtime.js";
import {
  checkToolCallSafety,
  commitmentEscalationHint,
  createLifeAgentTools,
  executeApprovedComputerAction,
  getCommitmentLedger,
  type PendingComputerAction,
  type PermissionMode,
  type ToolAuditDetails,
} from "./tools.js";

export interface ServerDeps {
  vault: VaultDriver;
  store: RuntimeStore;
  dataDir?: string;
  provider?: ProviderAdapter;
  authToken?: string | null;
  publicBaseUrl?: string | null;
  webDistDir?: string | null;
  enableCalendar?: boolean;
  enableNotifications?: boolean;
  permissionMode?: PermissionMode;
  gitRepoDirs?: string[];
  broadcast?: (event: ServerEvent) => void;
}

interface SchedulerWatermarks {
  lastMorningDate?: string;
  lastEveningDate?: string;
  lastWeeklyId?: string;
  lastAnomalyDate?: string;
}

export function createLifeAgentRuntime(deps: ServerDeps) {
  const { vault, store } = deps;
  const customProvider = deps.provider ?? null;
  const provider = deps.provider ?? new TwoSpeedProviderRouter();
  const piBackend = resolvePiBackendConfig();
  const permissionMode: PermissionMode =
    deps.permissionMode ?? (process.env.LIFE_AGENT_PERMISSION_MODE === "approval" ? "approval" : "bypass");
  const journalDir = deps.dataDir ?? path.join(os.tmpdir(), "life-agent-events");
  const journal = new EventJournal(journalDir, store);
  const emit = deps.broadcast ?? (() => {});

  const expandLoopSlashCommand = (
    rawText: string,
    today: string,
    dashboard: ReturnType<typeof getDashboard>,
  ): { prompt: string; forcedSpeed?: "fast" | "deep" } => {
    const cmd = rawText.trim().toLowerCase();
    if (cmd === "/morning") {
      return {
        prompt: [
          `执行今日（${today} ${dashboard.weekday}）08:00 晨间闭环（Morning Lock）：`,
          "1. 先调用 `get_mirror_snapshot` 和 `read_vault_file(okr/current.md)` / `read_vault_file(habits/daily.md)`。",
          "2. 核对昨日遗留 Main Output、今日日程空档、O1/O2 进展和今日英语规则（周二/四 Cambly，其余工作日精听）。",
          "3. 输出不超过 8 行的聚焦卡片：给出今日唯一建议 Main Output + 英语动作 + 如果有阻塞/漂移直说，并问我是否确认锁定；如果可以顺手帮我打开目标文件或复制跟进文案到剪贴板，主动提出。",
        ].join("\n"),
      };
    }
    if (cmd === "/evening") {
      return {
        prompt: [
          `执行今日（${today} ${dashboard.weekday}）21:30 晚间闭环（Fact-Checked Evening Close）：`,
          "1. 先调用 `get_mirror_snapshot` 核对今天和近 7 天真实 Git 提交、当前打卡状态和未闭环事项。",
          "2. 简短对比我今天实际产出与主线 OKR，再向我发一个极简 1 句话晚间打卡提问（Main Output、英语听说、漂移点、A/B/C 评级、明天唯一 Main Output），等我回复后写入 `memory/YYYY-MM-DD.md`。",
        ].join("\n"),
      };
    }
    if (cmd === "/mirror") {
      return {
        prompt: [
          `执行言行一致现实镜像审计（Stated vs. Revealed Mirror Audit，${today}）：`,
          "1. 调用 `get_mirror_snapshot` 并结合我的 `profile/values.md`、`profile/principles.md` 和 `okr/current.md`。",
          "2. 逐条对照 5 条纠偏触发器（造工具逃避、并行 >3 项、舒适区替代、过程当结果、OKR 停滞），用具体数字指出最大言行落差，并给出今天唯一 15 分钟止损动作。",
        ].join("\n"),
      };
    }
    if (cmd === "/weekly") {
      return {
        forcedSpeed: "deep",
        prompt: [
          `执行本周个人 OS 深度周复盘与升级提案（Weekly OS Release，${today}）：`,
          "1. 调用 `get_mirror_snapshot` 并读取 `okr/current.md`、`profile/principles.md`。",
          "2. 输出确定性 7 天记分卡（Main Output、英语、A/B/C、Git 分布、到期决策）+ 深度言行审计。",
          "3. 如果发现值得固化的规则或需要调整的 OKR，最多提出 1–2 个 `propose_identity_upgrade` Diff 审批卡供我一键提交到 Git 知识库。",
        ].join("\n"),
      };
    }
    return { prompt: rawText };
  };

  store.ensureDefaultThreads();

  const getSensors = () =>
    collectSensorSnapshot({
      vaultPath: vault.root,
      gitRepoDirs: deps.gitRepoDirs,
      enableCalendar: deps.enableCalendar,
      latestMobileEnergy: store.getLatestMobileEnergy(),
    });

  const getDashboard = (day = formatDateISO(new Date())) => {
    const sensors = getSensors();
    const pendingApprovals = store.listApprovals("pending").length;
    return buildMirrorDashboard(vault, day, sensors, pendingApprovals);
  };

  const notifyMac = (title: string, message: string) => {
    if (!deps.enableNotifications || process.platform !== "darwin") return;
    try {
      const safeTitle = title.replace(/["\\]/g, " ");
      const safeMsg = message.replace(/["\\]/g, " ").slice(0, 180);
      execFileSync("osascript", ["-e", `display notification "${safeMsg}" with title "${safeTitle}"`], {
        timeout: 3000,
        stdio: "ignore",
      });
    } catch {
      // ignore notification failures when running headless
    }
  };

  const englishRuleForDay = (dayIso: string): string => {
    const wd = new Date(`${dayIso}T12:00:00Z`).getUTCDay();
    if (wd === 2 || wd === 4) return "Cambly 口语课（低能量可切 10 分钟 MVH 音频）";
    if (wd === 0 || wd === 6) return "周末弹性：10 分钟 MVH 音频或复盘本周卡壳句";
    return "工作向精听 + 复盘时间块（低能量可切 10 分钟 MVH）";
  };

  const runEvolutionTick = async (now = new Date()) => {
    const today = formatDateISO(now);
    const weekId = isoWeekId(today);
    const hour = now.getHours();
    const minute = now.getMinutes();
    const wm = store.getKv<SchedulerWatermarks>("scheduler_watermarks", {});
    const ledger = getCommitmentLedger(store);
    const actions: string[] = [];

    const morningDue = hour > 8 || (hour === 8 && minute >= 0);
    if (morningDue && hour < 16 && wm.lastMorningDate !== today) {
      vault.ensureDailyFile(today);
      const dashboard = getDashboard(today);
      const lines = [formatMorningCard(dashboard), `🎧 今日英语：${englishRuleForDay(today)}`];

      if (ledger.active && ledger.active.status !== "done" && ledger.active.status !== "killed") {
        const carryDeferrals =
          ledger.active.lockedDate < today ? ledger.active.deferralCount + 1 : ledger.active.deferralCount;
        lines.push(`📌 昨日未闭环承诺：${ledger.active.text}`);
        lines.push(commitmentEscalationHint(carryDeferrals));
      } else if (ledger.nextTomorrow) {
        lines.push(`📌 昨晚预设今日 Main Output：${ledger.nextTomorrow}（回复“确认”即锁定）`);
      } else {
        lines.push("📌 回复今天唯一必须交付的 Main Output，我将帮你锁定并追踪。");
      }

      const card = lines.join("\n");
      const { event } = store.appendTurnItem({
        threadId: "thread_daily",
        type: "widget",
        widget: "morning_card",
        payload: { date: today, text: card, okrs: dashboard.okrs, habits: dashboard.habits, commitment: ledger.active },
      });
      emit(event);
      notifyMac("Life Agent · 08:00 晨间聚焦", ledger.active?.text || ledger.nextTomorrow || "锁定今日唯一 Main Output");
      wm.lastMorningDate = today;
      actions.push("morning");
    }

    const eveningDue = hour > 21 || (hour === 21 && minute >= 30);
    if (eveningDue && wm.lastEveningDate !== today) {
      vault.ensureDailyFile(today);
      const dashboard = getDashboard(today);
      const checkin = vault.parseCheckin(today);
      const totalCommits = dashboard.sensors.gitActivity7d.reduce((acc, g) => acc + g.commits, 0);
      const topRepos = dashboard.sensors.gitActivity7d
        .slice(0, 3)
        .map((g) => `${g.repo}:${g.commits}`)
        .join(" / ");
      const lockedText = ledger.active?.text || checkin.mainOutputNote || "（早间未锁定）";
      const eveningLines = [
        `🌙 ${today} ${dashboard.weekday} · 21:30 事实核对晚间打卡`,
        `- 早间锁定 Main Output：**${lockedText}**${ledger.active && ledger.active.deferralCount > 0 ? `（已顺延 ${ledger.active.deferralCount} 次）` : ""}`,
        `- 近 7 天真实 Git 轨迹：${totalCommits} 次提交（${topRepos || "无"}）`,
        "",
        "直接用 1 句话回复即可自动入库 `memory/" + today + ".md`：",
        "> `Main Output` 完成/延期（结果） · `英语` 精听/Cambly/MVH/跳过 · `漂移` · `评级` A/B/C · `明天唯一 Main Output`",
      ];
      const { event } = store.appendTurnItem({
        threadId: "thread_daily",
        type: "widget",
        widget: "checkin_card",
        payload: { date: today, text: eveningLines.join("\n"), checkin, commitment: ledger.active },
      });
      emit(event);
      notifyMac("Life Agent · 21:30 晚间打卡", `核对今日 Main Output：${lockedText}`);
      wm.lastEveningDate = today;
      actions.push("evening");
    }

    const weeklyDue = now.getDay() === 0 && hour >= 20;
    if (weeklyDue && wm.lastWeeklyId !== weekId) {
      const dashboard = getDashboard(today);
      const reportMd = [
        `# 周镜像复盘 ${weekId}（截至 ${today}）`,
        "",
        "## 1. 脚本确定性统计",
        `- Main Output：${dashboard.habits.mainOutputDoneDays}/7 天（连 ${dashboard.habits.mainOutputStreak} 天）`,
        `- 英语听说：${dashboard.habits.englishDoneDays}/7 天（连 ${dashboard.habits.englishStreak} 天）`,
        `- 评级：A=${dashboard.habits.ratings.A} / B=${dashboard.habits.ratings.B} / C=${dashboard.habits.ratings.C}`,
        `- 到期决策校准：${dashboard.dueDecisions.length} 条`,
        `- 近 7 天 Git 提交分布：${
          dashboard.sensors.gitActivity7d.map((g) => `${g.repo}(${g.commits})`).join(", ") || "无"
        }`,
      ].join("\n");
      const relPath = vault.writeWeeklyReport(today, reportMd);
      const { event } = store.appendTurnItem({
        threadId: "thread_mirror",
        type: "widget",
        widget: "weekly_stats",
        payload: { weekId, path: relPath, summary: reportMd },
      });
      emit(event);
      notifyMac("Life Agent · 周日 OS 复盘", `本周 Main ${dashboard.habits.mainOutputDoneDays}/7，打开输入 /weekly 生成深度升级提案`);
      wm.lastWeeklyId = weekId;
      actions.push("weekly");
    }

    if (hour >= 12 && wm.lastAnomalyDate !== today) {
      const anomalies = detectAnomalies(vault, today, getSensors(), eveningDue);
      if (ledger.active && ledger.active.status !== "done" && ledger.active.deferralCount >= 2) {
        anomalies.unshift({
          kind: "open_commitment",
          severity: "high",
          message: `承诺连续延期 ${ledger.active.deferralCount} 次：「${ledger.active.text}」——${commitmentEscalationHint(ledger.active.deferralCount)}`,
        });
      }
      if (anomalies.length > 0) {
        const { event } = store.appendTurnItem({
          threadId: "thread_mirror",
          type: "message",
          role: "assistant",
          text: `🚨 镜像异常提醒（${today}）\n${anomalies.map((a) => `- ${a.message}`).join("\n")}`,
        });
        emit(event);
        notifyMac("Life Agent · 镜像纠偏提醒", anomalies[0].message);
        actions.push("anomaly");
      }
      wm.lastAnomalyDate = today;
    }

    store.setKv("scheduler_watermarks", wm);
    return { timestamp: now.toISOString(), actions };
  };

  interface ThreadStreamHooks {
    signal?: AbortSignal;
    onEvent?: (event: string, data: unknown) => void;
  }

  const handleThreadMessage = async (
    threadId: string,
    input: { text: string; speed: "fast" | "deep"; clientRequestId?: string },
    hooks?: ThreadStreamHooks,
  ) => {
    if (input.clientRequestId) {
      const cached = store.getIdempotent<{ userItem: unknown; assistantItem: unknown }>(input.clientRequestId);
      if (cached) {
        hooks?.onEvent?.("done", cached);
        return cached;
      }
    }

    const thread = store.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    const emitAndStream = (ev: ServerEvent) => {
      emit(ev);
      if (ev.event === "item.created") {
        hooks?.onEvent?.("item", ev.item);
      }
    };

    // Load RECENT multi-turn conversation history BEFORE appending the new user message
    // Include resolved Computer Action / Diff Approval outcomes + recent tool summaries so the agent never loses memory
    const existingItems = store.listThreadItems(threadId, 160);
    const historyMessages: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (const it of existingItems) {
      if (it.type === "message") {
        historyMessages.push({ role: it.role, text: it.text });
      } else if (it.type === "widget" && it.widget === "command_approval") {
        const p = it.payload as Partial<PendingComputerAction>;
        if (p.status === "approved" || p.status === "rejected") {
          const summary =
            p.status === "approved"
              ? `[User Approved & Executed Computer Action ${p.id ?? ""}]\nCommand: ${p.command ?? ""}\nExit Code: ${p.exitCode ?? "unknown"}\nOutput:\n${String(p.output ?? "(no output)").slice(0, 2000)}`
              : `[User Rejected Computer Action ${p.id ?? ""}]\nCommand: ${p.command ?? ""}`;
          historyMessages.push({ role: "user", text: summary });
        } else if (p.status === "pending") {
          historyMessages.push({
            role: "assistant",
            text: `[Pending Computer Action ${p.id ?? ""} already proposed and awaiting user click — do NOT propose a duplicate card for the same task]`,
          });
        }
      } else if (it.type === "approval" && (it.status === "approved" || it.status === "rejected")) {
        historyMessages.push({
          role: "user",
          text: `[User ${it.status} DiffApproval for ${it.path}${it.commitSha ? ` (commit ${it.commitSha})` : ""}: ${it.reason}]`,
        });
      }
    }
    const recentHistory = historyMessages.slice(-24);

    // Auto-title generic sessions from the first user prompt
    if (recentHistory.length === 0 && /^(Session \d|New Session)/.test(thread.title)) {
      const autoTitle = input.text.replace(/\s+/g, " ").trim().slice(0, 32);
      if (autoTitle) store.renameThread(threadId, autoTitle);
    }

    const userCreated = store.appendTurnItem({
      threadId,
      type: "message",
      role: "user",
      text: input.text,
    });
    emitAndStream(userCreated.event);

    const today = formatDateISO(new Date());
    const tier1 = vault.loadTier1Context(5000);
    const dashboard = getDashboard(today);
    const ledger = getCommitmentLedger(store);
    const expanded = expandLoopSlashCommand(input.text, today, dashboard);
    const effectiveSpeed = expanded.forcedSpeed ?? input.speed;
    const commitmentSummary = ledger.active
      ? `${ledger.active.text} (status=${ledger.active.status}, locked=${ledger.active.lockedDate}, deferrals=${ledger.active.deferralCount})`
      : "none";
    const systemPrompt = [
      "You are Mark's Self-Evolution Personal Agent (Direct, Sharp Socratic Coach) powered by pi-agent-core.",
      "Your brain is backed by an open-source, Git-versioned Markdown vault you can read, search, and safely propose diffs against.",
      "Your purpose is NOT to flatter — your purpose is to sharpen judgment, expose stated-vs-revealed gaps, remove friction via safe macOS computer control, and compound Mark's Personal OS.",
      "Reply concisely in Simplified Chinese Markdown unless the user explicitly asks for English.",
      "Use your tools actively:",
      "- Vault & Mirror: `get_mirror_snapshot`, `search_vault`, `read_vault_file`, `record_checkin`, `lock_commitment` (lock today's single Main Output), `resolve_commitment` (mark done/deferred/killed + set tomorrowMainOutput), `create_decision`, `propose_identity_upgrade` (for protected `profile/*` or `okr/current.md`).",
      "- Pi 4+3 Computer Tools (parallel read-only): `ls`, `find`, `grep`, `read` (fast, auto-resolves ~/Dropbox -> ~/Library/CloudStorage/Dropbox & natively reads .md/.txt/.pdf including scanned-PDF Vision OCR/.docx/.xlsx/.pptx/images); `write`, `edit`, `bash`, `propose_computer_action`.",
      permissionMode === "bypass"
        ? "- Execution Mode: BYPASS PERMISSION with automatic Append-Only Event Sourcing & Per-Turn Checkpoint Rollback. All non-secret file edits (including profile/* and okr/*) and safe shell commands run immediately with zero approval popups, and every modified file is snapshotted pre-turn for 1-click Undo. Hard safety denylist (git push, rm -rf /, Keychain, .env, tmp/, .ssh, password/backup files) remains enforced."
        : "- Execution Mode: APPROVAL. Use `read`/`ls`/`find`/`grep` directly for inspection; mutating shell commands and protected edits emit 1-click approval cards.",
      "- IMPORTANT: Prefer `read`, `ls`, `find`, `grep` over `bash` for inspecting files/PDFs/folders.",
      "- macOS Assist: `get_mac_context`, `open_local_target`, `copy_to_clipboard`, `send_mac_notification`.",
      "Never fabricate streaks, counts, file edits, or command outputs — execute or propose the tool first, then answer concisely with evidence.",
      `Today: ${today} (${dashboard.weekday})`,
      `Active Commitment: ${commitmentSummary}`,
      `Planned Tomorrow Main Output: ${ledger.nextTomorrow || "none"}`,
      `Habits(7d): MainOutput=${dashboard.habits.mainOutputDoneDays}/7 (streak ${dashboard.habits.mainOutputStreak}), English=${dashboard.habits.englishDoneDays}/7 (streak ${dashboard.habits.englishStreak})`,
      `Due Decisions: ${dashboard.dueDecisions.map((d) => d.title).join(", ") || "none"}`,
      `Git Activity(7d): ${dashboard.sensors.gitActivity7d.map((g) => `${g.repo}:${g.commits}`).join(", ") || "none"}`,
      `Active Anomalies: ${dashboard.anomalies.map((a) => a.message).join(" | ") || "none"}`,
      "",
      "## Tier 1 Identity OS",
      tier1,
    ].join("\n");

    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const turnJournal = journal.startTurnTracker(threadId, runId, vault.root);
    const tools = createLifeAgentTools({
      threadId,
      vault,
      store,
      getDashboard,
      emit: emitAndStream,
      permissionMode,
      turnJournal,
    });

    const piRes = await runPiAgentTurn({
      systemPrompt,
      history: recentHistory,
      userText: expanded.prompt,
      tools,
      speed: effectiveSpeed,
      sessionId: threadId,
      backend: piBackend,
      fallbackAdapter: provider,
      useFallbackAdapter: Boolean(customProvider) || !piBackend.useNativePi,
      signal: hooks?.signal,
      beforeToolCall: checkToolCallSafety,
      onStatus: (phase, label) => hooks?.onEvent?.("status", { phase, label }),
      onThinkingDelta: () => hooks?.onEvent?.("status", { phase: "thinking", label: "深度思考中…" }),
      onDeltaReset: () => hooks?.onEvent?.("delta_reset", { threadId, runId }),
      onTextDelta: (delta) => {
        emit({ seq: 0, event: "run.delta", threadId, runId, delta });
        hooks?.onEvent?.("delta", { threadId, runId, delta });
      },
      onToolEnd: ({ toolName, details, isError, errorText }) => {
        const audit = (details ?? {}) as Partial<ToolAuditDetails>;
        const summary = isError
          ? `Tool error: ${errorText || "execution failed"}`
          : audit.summary || `Executed ${toolName}`;
        turnJournal.recordToolCall(toolName, summary, isError);
        const toolItem = store.appendTurnItem({
          threadId,
          type: "tool_event",
          tool: toolName,
          summary,
          citations: Array.isArray(audit.citations) ? audit.citations : [],
        });
        emitAndStream(toolItem.event);
      },
    });

    const checkpoint = turnJournal.finalize();
    if (checkpoint) {
      const cpItem = store.appendTurnItem({
        threadId,
        type: "widget",
        widget: "checkpoint",
        payload: {
          id: checkpoint.id,
          turnId: checkpoint.turnId,
          status: checkpoint.status,
          files: checkpoint.files.map((f) => ({ path: f.displayPath, existed: f.existed })),
          createdAt: checkpoint.createdAt,
        },
      });
      emitAndStream(cpItem.event);
    }

    const finalText =
      piRes.text || (piRes.aborted ? "（已停止生成）" : "已完成工具调用（请查看上方工具记录）。");

    const assistantCreated = store.appendTurnItem({
      threadId,
      type: "message",
      role: "assistant",
      text: finalText,
    });
    emitAndStream(assistantCreated.event);

    const result = {
      userItem: userCreated.item,
      assistantItem: assistantCreated.item,
      provider: piRes.provider,
      model: piRes.model,
    };
    if (input.clientRequestId && !piRes.aborted) store.saveIdempotent(input.clientRequestId, result);
    hooks?.onEvent?.("done", result);
    return result;
  };

  const app = new Hono();
  app.use(
    "*",
    cors({
      origin: "*",
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    }),
  );

  // Pairing & device token state (stored in SQLite kv_state)
  const pendingPairings = new Map<string, { expiresAt: number }>();

  const isAuthorizedToken = (token: string | null | undefined): boolean => {
    if (!token) return false;
    if (deps.authToken && token === deps.authToken) return true;
    const deviceTokens = store.getKv<string[]>("paired_device_tokens", []);
    return deviceTokens.includes(token);
  };

  // Optional Bearer token guard when exposed beyond localhost (e.g., over Tailscale)
  if (deps.authToken) {
    app.use("/v1/*", async (c, next) => {
      if (c.req.path === "/v1/health" || c.req.path === "/v1/pairing/exchange") return next();
      const raw = c.req.header("Authorization") || "";
      const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : "";
      if (!isAuthorizedToken(token)) return c.json({ error: "unauthorized" }, 401);
      return next();
    });
  }

  app.get("/v1/health", (c) =>
    c.json({
      ok: true,
      service: "life-agent-server",
      version: "0.1.0",
      engine: "pi-agent-core",
      permissionMode,
      vaultPath: vault.root,
      vaultName: path.basename(vault.root),
      provider: customProvider
        ? `pi-agent (${customProvider.name})`
        : piBackend.useNativePi
          ? piBackend.summary
          : provider instanceof TwoSpeedProviderRouter
            ? `pi-agent (${provider.activeBackendSummary()})`
            : `pi-agent (${provider.name})`,
      now: new Date().toISOString(),
    }),
  );

  app.get("/v1/mirror/dashboard", (c) => {
    const day = c.req.query("date") || formatDateISO(new Date());
    return c.json(getDashboard(day));
  });

  app.get("/v1/commitments", (c) => c.json(getCommitmentLedger(store)));

  app.get("/v1/threads", (c) => c.json({ threads: store.listThreads() }));

  app.post("/v1/threads", async (c) => {
    const body = z
      .object({ kind: ThreadKindSchema.default("chat"), title: z.string().min(1).max(120) })
      .parse(await c.req.json());
    const thread = store.createThread(body.kind, body.title);
    return c.json({ thread }, 201);
  });

  app.patch("/v1/threads/:id", async (c) => {
    const id = c.req.param("id");
    const body = z.object({ title: z.string().min(1).max(120) }).parse(await c.req.json());
    const thread = store.renameThread(id, body.title);
    if (!thread) return c.json({ error: "thread_not_found" }, 404);
    return c.json({ thread });
  });

  app.delete("/v1/threads/:id", (c) => {
    const id = c.req.param("id");
    const deleted = store.deleteThread(id);
    if (!deleted) return c.json({ error: "thread_not_found" }, 404);
    return c.json({ ok: true, id });
  });

  app.get("/v1/threads/:id/items", (c) => {
    const id = c.req.param("id");
    const thread = store.getThread(id);
    if (!thread) return c.json({ error: "thread_not_found" }, 404);
    return c.json({ thread, items: store.listThreadItems(id) });
  });

  app.post("/v1/threads/:id/messages", async (c) => {
    const id = c.req.param("id");
    const body = SendMessageRequestSchema.parse(await c.req.json());
    try {
      const result = await handleThreadMessage(id, body);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/v1/threads/:id/messages/stream", async (c) => {
    const id = c.req.param("id");
    const body = SendMessageRequestSchema.parse(await c.req.json());
    if (!store.getThread(id)) return c.json({ error: "thread_not_found" }, 404);

    const encoder = new TextEncoder();
    const abortController = new AbortController();
    const reqSignal = c.req.raw.signal;
    if (reqSignal) {
      if (reqSignal.aborted) abortController.abort();
      else reqSignal.addEventListener("abort", () => abortController.abort(), { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
          }
        };
        const close = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        void handleThreadMessage(id, body, {
          signal: abortController.signal,
          onEvent: (event, data) => send(event, data),
        })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              send("error", { error: err instanceof Error ? err.message : String(err) });
            }
          })
          .finally(() => {
            close();
          });
      },
      cancel() {
        abortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  });

  app.post("/v1/checkin", async (c) => {
    const body = CheckinRequestSchema.parse(await c.req.json());
    if (body.clientRequestId) {
      const cached = store.getIdempotent(body.clientRequestId);
      if (cached) return c.json(cached);
    }
    const day = body.day || formatDateISO(new Date());
    let outcome: { state: ReturnType<VaultDriver["parseCheckin"]>; relPath: string };
    if (body.action) {
      outcome = vault.applyCheckinAction(body.action, day);
    } else if (body.text?.trim()) {
      outcome = vault.ingestCheckinText(body.text, day);
    } else {
      return c.json({ error: "action_or_text_required" }, 400);
    }
    const event = store.appendEvent({ event: "checkin.updated", checkin: outcome.state });
    emit(event);
    const payload = { checkin: outcome.state, path: outcome.relPath };
    if (body.clientRequestId) store.saveIdempotent(body.clientRequestId, payload);
    return c.json(payload);
  });

  app.get("/v1/decisions", (c) => {
    const today = c.req.query("date") || formatDateISO(new Date());
    return c.json({ decisions: vault.listDecisions(today) });
  });

  app.post("/v1/decisions", async (c) => {
    const body = CreateDecisionRequestSchema.parse(await c.req.json());
    if (body.clientRequestId) {
      const cached = store.getIdempotent(body.clientRequestId);
      if (cached) return c.json(cached);
    }
    const today = formatDateISO(new Date());
    const decision = vault.createDecision(body, today);
    let coachChallenge: string | null = null;
    if (body.challengeWithCoach) {
      const tier1 = vault.loadTier1Context(4000);
      const res = await provider.complete({
        systemPrompt: `You are Mark's sharp Decision Coach. Challenge this decision against his Values & Principles in 3 concise Chinese bullets (blind spot, opportunity cost, falsification test).\n\n${tier1}`,
        messages: [
          {
            role: "user",
            content: `决策：${decision.title}\n论点：${decision.thesis}\n预期：${decision.expectedOutcome}\n风险：${decision.keyRisk}`,
          },
        ],
        speed: "fast",
      });
      coachChallenge = res.text;
    }
    const { event } = store.appendTurnItem({
      threadId: "thread_decisions",
      type: "widget",
      widget: "decision_card",
      payload: { decision, coachChallenge },
    });
    emit(event);
    const payload = { decision, coachChallenge };
    if (body.clientRequestId) store.saveIdempotent(body.clientRequestId, payload);
    return c.json(payload, 201);
  });

  app.post("/v1/decisions/:id/review", async (c) => {
    const id = c.req.param("id");
    const body = ReviewDecisionRequestSchema.parse(await c.req.json());
    const today = formatDateISO(new Date());
    try {
      const decision = vault.reviewDecision(id, body, today);
      let approval = null;
      if (body.proposePrincipleUpgrade) {
        const currentPrinciples = vault.readFileSafe("profile/principles.md");
        const proposed = `${currentPrinciples.trimEnd()}\n\n- （来自决策复盘 ${decision.id}）${body.lesson.trim()}\n`;
        const created = store.createApproval(vault, {
          threadId: "thread_decisions",
          path: "profile/principles.md",
          reason: `决策「${decision.title}」校准复盘沉淀新原则`,
          proposedContent: proposed,
        });
        approval = created.approval;
        if (created.itemEvent) emit(created.itemEvent);
      }
      return c.json({ decision, approval });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.get("/v1/experiments", (c) => c.json({ experiments: vault.listExperiments() }));

  app.post("/v1/experiments", async (c) => {
    const body = CreateExperimentRequestSchema.parse(await c.req.json());
    const today = formatDateISO(new Date());
    const experiment = vault.createExperiment(body, today);
    return c.json({ experiment }, 201);
  });

  app.get("/v1/approvals", (c) => {
    const status = c.req.query("status") as "pending" | "approved" | "rejected" | undefined;
    return c.json({ approvals: store.listApprovals(status) });
  });

  app.post("/v1/approvals", async (c) => {
    const body = CreateApprovalRequestSchema.parse(await c.req.json());
    try {
      const created = store.createApproval(vault, body);
      if (created.itemEvent) emit(created.itemEvent);
      return c.json({ approval: created.approval }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/v1/approvals/:id/resolve", async (c) => {
    const id = c.req.param("id");
    const body = ResolveApprovalRequestSchema.parse(await c.req.json());
    try {
      const resolved = store.resolveApproval(vault, id, body.decision, body.commitMessage);
      emit(resolved.event);
      return c.json({ approval: resolved.approval });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/v1/actions/:id/resolve", async (c) => {
    const id = c.req.param("id");
    const body = z.object({ decision: z.enum(["approve", "reject"]) }).parse(await c.req.json());
    const actions = store.getKv<Record<string, PendingComputerAction>>("computer_actions", {});
    const action = actions[id];
    if (!action) return c.json({ error: "action_not_found" }, 404);
    if (action.status !== "pending") return c.json({ error: `Action ${id} is already ${action.status}` }, 400);

    action.resolvedAt = new Date().toISOString();
    if (body.decision === "reject") {
      action.status = "rejected";
    } else {
      try {
        const res = executeApprovedComputerAction(action);
        action.status = "approved";
        action.exitCode = res.exitCode;
        action.output = res.output;
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    actions[id] = action;
    store.setKv("computer_actions", actions);
    const updatedItem = store.updateWidgetPayload(
      "command_approval",
      "id",
      id,
      action as unknown as Record<string, unknown>,
    );
    if (updatedItem) {
      emit(store.appendEvent({ event: "item.updated", item: updatedItem }));
    }
    return c.json({ action });
  });

  app.get("/v1/threads/:id/events", (c) => {
    const id = c.req.param("id");
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") || 100)));
    return c.json({ threadId: id, events: journal.readThreadEvents(id, limit) });
  });

  app.post("/v1/checkpoints/:id/revert", (c) => {
    const id = c.req.param("id");
    try {
      const { checkpoint, restored } = journal.revertCheckpoint(id);
      const updatedItem = store.updateWidgetPayload("checkpoint", "id", id, {
        id: checkpoint.id,
        turnId: checkpoint.turnId,
        status: checkpoint.status,
        revertedAt: checkpoint.revertedAt,
        restored,
        files: checkpoint.files.map((f) => ({ path: f.displayPath, existed: f.existed })),
        createdAt: checkpoint.createdAt,
      });
      if (updatedItem) {
        emit(store.appendEvent({ event: "item.updated", item: updatedItem }));
      }
      return c.json({ ok: true, checkpoint: { id: checkpoint.id, status: checkpoint.status }, restored });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/v1/vault/files", (c) => {
    const files = vault.listIndexableFiles().map((f) => ({ path: f.relPath, source: f.source, size: f.size }));
    return c.json({ files });
  });

  app.get("/v1/vault/file", (c) => {
    const relPath = c.req.query("path") || "";
    if (!relPath) return c.json({ error: "path_required" }, 400);
    try {
      const content = vault.readFileSafe(relPath);
      return c.json({ path: relPath, content });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.post("/v1/vault/open-obsidian", async (c) => {
    const body = z.object({ path: z.string().min(1) }).parse(await c.req.json());
    try {
      const { abs, rel } = vault.assertReadable(body.path);
      const uri = `obsidian://open?path=${encodeURIComponent(abs)}`;
      if (process.platform === "darwin") {
        execFileSync("open", [uri], { timeout: 5000, stdio: "ignore" });
      }
      return c.json({ ok: true, path: rel, uri });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 403);
    }
  });

  app.get("/v1/kb/search", (c) => {
    const q = c.req.query("q") || "";
    const limit = Math.min(20, Math.max(1, Number(c.req.query("limit") || 6)));
    const citations = store.searchVault(vault, q, limit);
    return c.json({ query: q, citations });
  });

  app.post("/v1/sensors/ingest", async (c) => {
    const body = MobileSensorIngestSchema.parse(await c.req.json());
    store.saveMobileEnergy(body);
    return c.json({ ok: true, mobileEnergy: body });
  });

  app.post("/v1/devices/push-token", async (c) => {
    const body = z
      .object({ token: z.string().min(8), platform: z.enum(["ios", "android", "web"]) })
      .parse(await c.req.json());
    store.registerPushDevice(body.token, body.platform);
    return c.json({ ok: true });
  });

  app.get("/v1/events", (c) => {
    const afterSeq = Number(c.req.query("afterSeq") || 0);
    return c.json({ events: store.listEventsAfter(afterSeq) });
  });

  app.post("/v1/tick", async (c) => {
    const res = await runEvolutionTick(new Date());
    return c.json(res);
  });

  // Empty-vault onboarding interview (M6 open-source release)
  app.get("/v1/onboarding/status", (c) => {
    const required = ["profile/values.md", "profile/goals.md", "profile/principles.md", "okr/current.md"];
    const missing = required.filter((p) => {
      const content = vault.readFileSafe(p).trim();
      return !content || content.includes("<!-- 例如");
    });
    return c.json({
      needsOnboarding: missing.length > 0,
      missingFiles: missing,
      vaultPath: vault.root,
    });
  });

  app.post("/v1/onboarding/bootstrap", async (c) => {
    const body = z
      .object({
        topValues: z.array(z.string().min(1)).min(1).max(6),
        threeYearVision: z.string().min(4).max(2000),
        antiIdentity: z.string().min(4).max(2000),
        quarterlyObjectives: z.array(z.string().min(1)).min(1).max(4),
        dailyHabits: z.array(z.string().min(1)).min(1).max(5),
        coachStyle: z.enum(["direct_sharp", "calm_analytical", "tough_coach"]).default("direct_sharp"),
        overwrite: z.boolean().default(false),
      })
      .parse(await c.req.json());

    const existingValues = vault.readFileSafe("profile/values.md").trim();
    if (existingValues && !existingValues.includes("<!-- 例如") && !body.overwrite) {
      return c.json({ error: "vault_already_initialized", hint: "Pass overwrite=true to replace existing Tier 1 files." }, 409);
    }

    const today = formatDateISO(new Date());
    const styleDesc =
      body.coachStyle === "direct_sharp"
        ? "Direct, Sharp Coach — zero fluff, call out drift and excuses with concrete evidence."
        : body.coachStyle === "tough_coach"
          ? "Strict accountability coach — challenge broken streaks and stalls immediately."
          : "Calm analytical partner — present objective gaps and clear trade-offs.";

    const filesToWrite: Array<[string, string]> = [
      [
        "profile/values.md",
        `# Values\n\n_Updated: ${today}_\n\n## Core Priority Order\n\n${body.topValues.map((v, i) => `${i + 1}. **${v}**`).join("\n")}\n`,
      ],
      [
        "profile/goals.md",
        `# 3-Year Identity & Goals\n\n_Updated: ${today}_\n\n## 3-Year Vision\n\n${body.threeYearVision.trim()}\n\n## Anti-Identity (Refuse to Become)\n\n${body.antiIdentity.trim()}\n`,
      ],
      [
        "profile/principles.md",
        `# Operating Principles (For the Agent)\n\n_Updated: ${today}_\n\n## Coach Style\n\n- ${styleDesc}\n\n## Guardrails\n\n- Count with scripts, judge with models.\n- Never silently mutate core identity files; propose changes via DiffApprovalCard.\n`,
      ],
      [
        "okr/current.md",
        `# Current Quarter OKR\n\n_Updated: ${today}_\n\n${body.quarterlyObjectives.map((o, i) => `## O${i + 1}：${o}\n\n- **KR1**：定义可验证完成标准（进度：0%）\n`).join("\n")}\n## 周度进度追踪\n\n| 周次 | ${body.quarterlyObjectives.map((_, i) => `O${i + 1}`).join(" | ")} | 备注 |\n|---|${body.quarterlyObjectives.map(() => "---").join("|")}|---|\n| ${isoWeekId(today)} | ${body.quarterlyObjectives.map(() => "0%").join(" | ")} | 初始化 |\n`,
      ],
      [
        "habits/daily.md",
        `# Daily Habits\n\n_Updated: ${today}_\n\n${body.dailyHabits.map((h) => `- [ ] ${h}`).join("\n")}\n`,
      ],
    ];

    const written: string[] = [];
    for (const [rel, content] of filesToWrite) {
      const target = vault.assertApprovableTarget(rel);
      fs.mkdirSync(path.dirname(target.abs), { recursive: true });
      fs.writeFileSync(target.abs, content, "utf8");
      written.push(target.rel);
    }
    vault.ensureDailyFile(today);
    const commitSha = vault.commitExplicitPaths(written, "chore: bootstrap Identity OS via Life Agent onboarding");
    return c.json({ ok: true, written, commitSha }, 201);
  });

  // Voice transcription (Whisper STT) with optional auto-filing into daily log or thread
  app.post("/v1/voice/transcribe", async (c) => {
    const body = z
      .object({
        audioBase64: z.string().min(4),
        mimeType: z.string().default("audio/m4a"),
        mode: z.enum(["transcribe_only", "checkin", "note", "chat"]).default("transcribe_only"),
        threadId: z.string().default("thread_chat"),
      })
      .parse(await c.req.json());
    if (!provider.transcribeAudio) {
      return c.json({ error: "stt_not_supported_by_provider" }, 501);
    }
    try {
      const bytes = Uint8Array.from(Buffer.from(body.audioBase64, "base64"));
      const stt = await provider.transcribeAudio(bytes, body.mimeType);
      let actionResult: unknown = null;
      if (stt.text) {
        const today = formatDateISO(new Date());
        if (body.mode === "checkin") {
          const res = vault.ingestCheckinText(stt.text, today);
          emit(store.appendEvent({ event: "checkin.updated", checkin: res.state }));
          actionResult = res;
        } else if (body.mode === "note") {
          const target = vault.ensureDailyFile(today);
          vault.appendBulletToSection(target.rel, "## 今日记录", stt.text);
          actionResult = { path: target.rel };
        } else if (body.mode === "chat") {
          actionResult = await handleThreadMessage(body.threadId, { text: stt.text, speed: "fast" });
        }
      }
      return c.json({ text: stt.text, provider: stt.provider, actionResult });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Mobile QR / One-time code device pairing (T3 Connect-inspired)
  app.post("/v1/pairing/create", (c) => {
    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = Date.now() + 5 * 60 * 1000;
    pendingPairings.set(code, { expiresAt });
    const baseUrl = deps.publicBaseUrl || `http://${os.hostname()}:${process.env.LIFE_AGENT_PORT || 8787}`;
    const pairingUri = `lifeagent://pair?url=${encodeURIComponent(baseUrl)}&code=${code}`;
    return c.json({
      code,
      serverUrl: baseUrl,
      pairingUri,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  });

  app.post("/v1/pairing/exchange", async (c) => {
    const body = z
      .object({ code: z.string().length(6), deviceName: z.string().max(80).default("mobile") })
      .parse(await c.req.json());
    const entry = pendingPairings.get(body.code);
    if (!entry || entry.expiresAt < Date.now()) {
      pendingPairings.delete(body.code);
      return c.json({ error: "invalid_or_expired_code" }, 401);
    }
    pendingPairings.delete(body.code);
    const deviceToken = `la_dev_${crypto.randomBytes(24).toString("hex")}`;
    const existing = store.getKv<string[]>("paired_device_tokens", []);
    store.setKv("paired_device_tokens", [...existing.slice(-15), deviceToken]);
    return c.json({ token: deviceToken, deviceName: body.deviceName });
  });

  // Optional built Web/PWA static serving for single-port Electron & Tailscale usage
  if (deps.webDistDir && fs.existsSync(deps.webDistDir)) {
    const distRoot = path.resolve(deps.webDistDir);
    const mimeByExt: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".webmanifest": "application/manifest+json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
    };
    app.get("*", (c) => {
      if (c.req.path.startsWith("/v1/")) return c.json({ error: "not_found" }, 404);
      const reqRel = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
      const candidate = path.resolve(distRoot, reqRel);
      const target =
        candidate.startsWith(distRoot) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
          ? candidate
          : path.join(distRoot, "index.html");
      const ext = path.extname(target);
      return new Response(fs.readFileSync(target), {
        headers: { "Content-Type": mimeByExt[ext] || "application/octet-stream" },
      });
    });
  }

  return { app, runEvolutionTick, getDashboard, isAuthorizedToken };
}
