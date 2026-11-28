import crypto from "node:crypto";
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

export interface ServerDeps {
  vault: VaultDriver;
  store: RuntimeStore;
  provider?: ProviderAdapter;
  authToken?: string | null;
  enableCalendar?: boolean;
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
  const provider = deps.provider ?? new TwoSpeedProviderRouter();
  const emit = deps.broadcast ?? (() => {});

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

  const runEvolutionTick = async (now = new Date()) => {
    const today = formatDateISO(now);
    const weekId = isoWeekId(today);
    const hour = now.getHours();
    const minute = now.getMinutes();
    const wm = store.getKv<SchedulerWatermarks>("scheduler_watermarks", {});
    const actions: string[] = [];

    const morningDue = hour > 8 || (hour === 8 && minute >= 0);
    if (morningDue && hour < 16 && wm.lastMorningDate !== today) {
      vault.ensureDailyFile(today);
      const dashboard = getDashboard(today);
      const card = formatMorningCard(dashboard);
      const { event } = store.appendTurnItem({
        threadId: "thread_daily",
        type: "widget",
        widget: "morning_card",
        payload: { date: today, text: card, okrs: dashboard.okrs, habits: dashboard.habits },
      });
      emit(event);
      wm.lastMorningDate = today;
      actions.push("morning");
    }

    const eveningDue = hour > 21 || (hour === 21 && minute >= 30);
    if (eveningDue && wm.lastEveningDate !== today) {
      vault.ensureDailyFile(today);
      const checkin = vault.parseCheckin(today);
      const { event } = store.appendTurnItem({
        threadId: "thread_daily",
        type: "widget",
        widget: "checkin_card",
        payload: { date: today, checkin },
      });
      emit(event);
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
      wm.lastWeeklyId = weekId;
      actions.push("weekly");
    }

    if (hour >= 12 && wm.lastAnomalyDate !== today) {
      const anomalies = detectAnomalies(vault, today, getSensors(), eveningDue);
      if (anomalies.length > 0) {
        const { event } = store.appendTurnItem({
          threadId: "thread_mirror",
          type: "message",
          role: "assistant",
          text: `🚨 镜像异常提醒（${today}）\n${anomalies.map((a) => `- ${a.message}`).join("\n")}`,
        });
        emit(event);
        actions.push("anomaly");
      }
      wm.lastAnomalyDate = today;
    }

    store.setKv("scheduler_watermarks", wm);
    return { timestamp: now.toISOString(), actions };
  };

  const handleThreadMessage = async (
    threadId: string,
    input: { text: string; speed: "fast" | "deep"; clientRequestId?: string },
  ) => {
    if (input.clientRequestId) {
      const cached = store.getIdempotent<{ userItem: unknown; assistantItem: unknown }>(input.clientRequestId);
      if (cached) return cached;
    }

    const thread = store.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    const userCreated = store.appendTurnItem({
      threadId,
      type: "message",
      role: "user",
      text: input.text,
    });
    emit(userCreated.event);

    const today = formatDateISO(new Date());
    const citations = store.searchVault(vault, input.text, 5);
    if (citations.length > 0) {
      const toolCreated = store.appendTurnItem({
        threadId,
        type: "tool_event",
        tool: "vault_fts5_search",
        summary: `命中 ${citations.length} 条历史证据`,
        citations,
      });
      emit(toolCreated.event);
    }

    const tier1 = vault.loadTier1Context(5000);
    const dashboard = getDashboard(today);
    const systemPrompt = [
      "You are the user's Self-Evolution Personal Agent (Direct, Sharp Socratic Coach).",
      "Your purpose is NOT to flatter or automate busywork — your purpose is to sharpen judgment, expose stated-vs-revealed gaps, and help the user compound.",
      "Reply concisely in Simplified Chinese unless the user explicitly asks for English.",
      "Cite concrete vault evidence when relevant. Never fabricate counts.",
      `Today: ${today} (${dashboard.weekday})`,
      `Habits(7d): MainOutput=${dashboard.habits.mainOutputDoneDays}/7 (streak ${dashboard.habits.mainOutputStreak}), English=${dashboard.habits.englishDoneDays}/7 (streak ${dashboard.habits.englishStreak})`,
      `Due Decisions: ${dashboard.dueDecisions.map((d) => d.title).join(", ") || "none"}`,
      `Git Activity(7d): ${dashboard.sensors.gitActivity7d.map((g) => `${g.repo}:${g.commits}`).join(", ") || "none"}`,
      "",
      "## Tier 1 Identity OS",
      tier1,
    ].join("\n");

    const evidenceBlock =
      citations.length > 0
        ? `\n\n## Retrieved Vault Evidence\n${citations.map((c) => `[${c.path}:${c.line}] ${c.snippet}`).join("\n")}`
        : "";

    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const completion = await provider.complete({
      systemPrompt,
      userPrompt: `${input.text}${evidenceBlock}`,
      speed: input.speed,
      onDelta: (delta) => {
        emit({ seq: 0, event: "run.delta", threadId, runId, delta });
      },
    });

    const assistantCreated = store.appendTurnItem({
      threadId,
      type: "message",
      role: "assistant",
      text: completion.text,
    });
    emit(assistantCreated.event);

    const result = {
      userItem: userCreated.item,
      assistantItem: assistantCreated.item,
      provider: completion.provider,
      model: completion.model,
    };
    if (input.clientRequestId) store.saveIdempotent(input.clientRequestId, result);
    return result;
  };

  const app = new Hono();
  app.use(
    "*",
    cors({
      origin: "*",
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "OPTIONS"],
    }),
  );

  // Optional Bearer token guard when exposed beyond localhost (e.g., over Tailscale)
  if (deps.authToken) {
    const expected = `Bearer ${deps.authToken}`;
    app.use("/v1/*", async (c, next) => {
      if (c.req.path === "/v1/health") return next();
      const auth = c.req.header("Authorization");
      if (auth !== expected) return c.json({ error: "unauthorized" }, 401);
      return next();
    });
  }

  app.get("/v1/health", (c) =>
    c.json({
      ok: true,
      service: "life-agent-server",
      version: "0.1.0",
      vaultPath: vault.root,
      provider:
        provider instanceof TwoSpeedProviderRouter ? provider.activeBackendSummary() : provider.name,
      now: new Date().toISOString(),
    }),
  );

  app.get("/v1/mirror/dashboard", (c) => {
    const day = c.req.query("date") || formatDateISO(new Date());
    return c.json(getDashboard(day));
  });

  app.get("/v1/threads", (c) => c.json({ threads: store.listThreads() }));

  app.post("/v1/threads", async (c) => {
    const body = z
      .object({ kind: ThreadKindSchema.default("chat"), title: z.string().min(1).max(120) })
      .parse(await c.req.json());
    const thread = store.createThread(body.kind, body.title);
    return c.json({ thread }, 201);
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
        userPrompt: `决策：${decision.title}\n论点：${decision.thesis}\n预期：${decision.expectedOutcome}\n风险：${decision.keyRisk}`,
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

  return { app, runEvolutionTick, getDashboard };
}
