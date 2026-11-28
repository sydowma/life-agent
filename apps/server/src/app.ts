import crypto from "node:crypto";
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
import { TwoSpeedProviderRouter, type ChatMessage, type ProviderAdapter } from "@life-agent/providers";
import { collectSensorSnapshot } from "@life-agent/sensors";
import { z } from "zod";
import { executeSelfEvolutionTool, SELF_EVOLUTION_TOOLS } from "./tools.js";

export interface ServerDeps {
  vault: VaultDriver;
  store: RuntimeStore;
  provider?: ProviderAdapter;
  authToken?: string | null;
  publicBaseUrl?: string | null;
  webDistDir?: string | null;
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

    // Load prior multi-turn conversation history BEFORE appending the new user message
    const existingItems = store.listThreadItems(threadId, 60);
    const historyMessages: ChatMessage[] = existingItems
      .filter((it): it is Extract<typeof it, { type: "message" }> => it.type === "message")
      .slice(-16)
      .map((it) => ({ role: it.role, content: it.text }));

    // Auto-title generic sessions from the first user prompt
    if (historyMessages.length === 0 && /^(Session \d|New Session)/.test(thread.title)) {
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
    const systemPrompt = [
      "You are Mark's Self-Evolution Personal Agent (Direct, Sharp Socratic Coach).",
      "Your purpose is NOT to flatter or automate external SaaS busywork — your purpose is to sharpen judgment, expose stated-vs-revealed gaps, and help the user compound.",
      "Reply concisely in Simplified Chinese Markdown unless the user explicitly asks for English.",
      "Use your tools actively: call `record_checkin` when the user reports progress/habits/rating, `create_decision` when logging a decision, `search_vault`/`read_vault_file` when recalling history, `get_mirror_snapshot` when checking drift, and `propose_identity_upgrade` whenever proposing changes to `profile/*` or `okr/current.md`.",
      "Never fabricate streaks, counts, or file edits — execute the tool first, then answer concisely with evidence.",
      `Today: ${today} (${dashboard.weekday})`,
      `Habits(7d): MainOutput=${dashboard.habits.mainOutputDoneDays}/7 (streak ${dashboard.habits.mainOutputStreak}), English=${dashboard.habits.englishDoneDays}/7 (streak ${dashboard.habits.englishStreak})`,
      `Due Decisions: ${dashboard.dueDecisions.map((d) => d.title).join(", ") || "none"}`,
      `Git Activity(7d): ${dashboard.sensors.gitActivity7d.map((g) => `${g.repo}:${g.commits}`).join(", ") || "none"}`,
      `Active Anomalies: ${dashboard.anomalies.map((a) => a.message).join(" | ") || "none"}`,
      "",
      "## Tier 1 Identity OS",
      tier1,
    ].join("\n");

    const conversation: ChatMessage[] = [...historyMessages, { role: "user", content: input.text }];
    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    let finalText = "";
    let lastProvider: string = provider.name;
    let lastModel: string = input.speed;
    const maxSteps = 5;

    for (let step = 0; step < maxSteps; step += 1) {
      if (hooks?.signal?.aborted) break;
      hooks?.onEvent?.("status", { phase: "thinking", label: step === 0 ? "思考中…" : "整合结果中…" });
      let stepStreamed = false;
      const completion = await provider.complete({
        systemPrompt,
        messages: conversation,
        tools: SELF_EVOLUTION_TOOLS,
        speed: input.speed,
        signal: hooks?.signal,
        onDelta: (delta) => {
          stepStreamed = true;
          emit({ seq: 0, event: "run.delta", threadId, runId, delta });
          hooks?.onEvent?.("delta", { threadId, runId, delta });
        },
      });
      lastProvider = completion.provider;
      lastModel = completion.model;

      if (!completion.toolCalls || completion.toolCalls.length === 0) {
        finalText = completion.text;
        break;
      }

      if (stepStreamed) {
        hooks?.onEvent?.("delta_reset", { threadId, runId });
      }

      conversation.push({
        role: "assistant",
        content: completion.text,
        toolCalls: completion.toolCalls,
      });

      for (const tc of completion.toolCalls) {
        if (hooks?.signal?.aborted) break;
        hooks?.onEvent?.("status", { phase: "tool", label: `调用 ${tc.name}…` });
        let toolOutput: unknown;
        try {
          const execRes = executeSelfEvolutionTool(tc, {
            threadId,
            vault,
            store,
            getDashboard,
            emit: emitAndStream,
          });
          toolOutput = execRes.output;
          const toolItem = store.appendTurnItem({
            threadId,
            type: "tool_event",
            tool: tc.name,
            summary: execRes.summary,
            citations: execRes.citations,
          });
          emitAndStream(toolItem.event);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          toolOutput = { error: errMsg };
          const toolItem = store.appendTurnItem({
            threadId,
            type: "tool_event",
            tool: tc.name,
            summary: `Tool error: ${errMsg}`,
            citations: [],
          });
          emitAndStream(toolItem.event);
        }

        conversation.push({
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          content: JSON.stringify(toolOutput),
        });
      }
    }

    if (!finalText) {
      finalText = hooks?.signal?.aborted ? "（已停止生成）" : "已完成工具调用（请查看上方工具记录）。";
    }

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
      provider: lastProvider,
      model: lastModel,
    };
    if (input.clientRequestId && !hooks?.signal?.aborted) store.saveIdempotent(input.clientRequestId, result);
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
