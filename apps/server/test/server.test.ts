import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeStore, VaultDriver } from "@life-agent/core";
import type { ServerEvent } from "@life-agent/protocol";
import { extractInlineToolCalls, type ChatMessage, type ProviderAdapter } from "@life-agent/providers";
import { createLifeAgentRuntime } from "../src/app.js";

const tmpDirs: string[] = [];

const fakeProvider: ProviderAdapter = {
  name: "fake-coach",
  async complete(req) {
    req.onDelta?.("教练反馈：");
    req.onDelta?.("先推进 O1，别开新坑。");
    return { text: "教练反馈：先推进 O1，别开新坑。", toolCalls: [], provider: "fake", model: "fake-fast" };
  },
  async transcribeAudio() {
    return { text: "完成 精听 A 语音打卡测试", provider: "fake-whisper" };
  },
};

function setupServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-srv-"));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, "profile"), { recursive: true });
  fs.mkdirSync(path.join(root, "okr"), { recursive: true });
  fs.mkdirSync(path.join(root, "memory"), { recursive: true });
  fs.writeFileSync(path.join(root, "profile/values.md"), "# 价值观\n1. 财务自由\n", "utf8");
  fs.writeFileSync(path.join(root, "profile/principles.md"), "# 原则\n直接锋利\n", "utf8");
  fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：香港专才\n- KR1：盖章（进度：0%）\n", "utf8");
  execFileSync("git", ["-C", root, "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "add", "profile/values.md", "profile/principles.md", "okr/current.md"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", root, "commit", "-m", "init"], { stdio: "ignore" });

  const vault = new VaultDriver(root);
  const store = new RuntimeStore(path.join(root, ".state"));
  const events: ServerEvent[] = [];
  const runtime = createLifeAgentRuntime({
    vault,
    store,
    provider: fakeProvider,
    enableCalendar: false,
    gitRepoDirs: [root],
    broadcast: (ev) => events.push(ev),
  });
  return { ...runtime, vault, store, events };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@life-agent/server integration", () => {
  it("handles dashboard, idempotent checkin, streaming chat, decision review -> approval -> commit", async () => {
    const { app, store, events, runEvolutionTick } = setupServer();

    const health = await app.request("/v1/health");
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { engine?: string };
    expect(healthJson.engine).toBe("pi-agent-core");

    // 1. Idempotent 1-tap check-in
    const c1 = await app.request("/v1/checkin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "main_done", clientRequestId: "req-1" }),
    });
    expect(c1.status).toBe(200);
    const c1Json = (await c1.json()) as { checkin: { mainOutputDone: boolean } };
    expect(c1Json.checkin.mainOutputDone).toBe(true);

    // 2. Streaming chat emits run.delta + item.created
    const chatRes = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "今天该先干嘛？", speed: "fast" }),
    });
    expect(chatRes.status).toBe(200);
    expect(events.some((e) => e.event === "run.delta")).toBe(true);
    expect(events.some((e) => e.event === "item.created")).toBe(true);

    // 2b. SSE streaming endpoint returns text/event-stream with delta, item, and done events
    const sseRes = await app.request("/v1/threads/thread_chat/messages/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "流式测试", speed: "fast" }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: status");
    expect(sseText).toContain("event: delta");
    expect(sseText).toContain("教练反馈：");
    expect(sseText).toContain("event: item");
    expect(sseText).toContain("event: done");

    // 3. Create decision -> review with principle upgrade -> approve diff
    const decRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "先收口再开新坑",
        thesis: "聚焦主线提高完成率",
        expectedOutcome: "两周内完成 O1 盖章",
        keyRisk: "分心造工具",
        reviewInDays: 7,
        challengeWithCoach: true,
      }),
    });
    expect(decRes.status).toBe(201);
    const { decision } = (await decRes.json()) as { decision: { id: string } };

    const revRes = await app.request(`/v1/decisions/${decision.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "聚焦确实更快",
        lesson: "每次只保留 1 个 Main Output",
        proposePrincipleUpgrade: true,
      }),
    });
    expect(revRes.status).toBe(200);
    const { approval } = (await revRes.json()) as { approval: { id: string } };
    expect(approval.id).toBeTruthy();

    const aprRes = await app.request(`/v1/approvals/${approval.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(aprRes.status).toBe(200);
    const resolved = (await aprRes.json()) as { approval: { status: string; commitSha: string } };
    expect(resolved.approval.status).toBe("approved");
    expect(resolved.approval.commitSha).toBeTruthy();

    // 4. Catch-up scheduler idempotency
    const t1 = await runEvolutionTick(new Date("2026-11-29T09:15:00"));
    expect(t1.actions).toContain("morning");
    const t2 = await runEvolutionTick(new Date("2026-11-29T09:45:00"));
    expect(t2.actions).toEqual([]);

    // 5. Pairing code -> device token exchange + voice check-in
    const pairCreate = await app.request("/v1/pairing/create", { method: "POST" });
    expect(pairCreate.status).toBe(200);
    const { code } = (await pairCreate.json()) as { code: string };
    expect(code).toHaveLength(6);

    const pairEx = await app.request("/v1/pairing/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Mark iPhone" }),
    });
    expect(pairEx.status).toBe(200);
    const { token } = (await pairEx.json()) as { token: string };
    expect(token.startsWith("la_dev_")).toBe(true);

    const voiceRes = await app.request("/v1/voice/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audioBase64: Buffer.from("fake-audio").toString("base64"),
        mode: "checkin",
      }),
    });
    expect(voiceRes.status).toBe(200);
    const voiceJson = (await voiceRes.json()) as { text: string };
    expect(voiceJson.text).toContain("语音打卡测试");

    // 6. Session lifecycle: create -> rename -> delete
    const createdThr = await app.request("/v1/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "chat", title: "Temp Session" }),
    });
    expect(createdThr.status).toBe(201);
    const { thread: thr } = (await createdThr.json()) as { thread: { id: string } };
    const renamed = await app.request(`/v1/threads/${thr.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Renamed Session" }),
    });
    expect(renamed.status).toBe(200);
    const deleted = await app.request(`/v1/threads/${thr.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);

    store.close();
  });

  it("bootstraps an empty vault via onboarding wizard and blocks unintended overwrite", async () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-empty-"));
    tmpDirs.push(emptyRoot);
    const vault = new VaultDriver(emptyRoot);
    const store = new RuntimeStore(path.join(emptyRoot, ".state"));
    const { app } = createLifeAgentRuntime({ vault, store, provider: fakeProvider, enableCalendar: false, gitRepoDirs: [] });

    const st1 = await app.request("/v1/onboarding/status");
    const st1Json = (await st1.json()) as { needsOnboarding: boolean };
    expect(st1Json.needsOnboarding).toBe(true);

    const boot = await app.request("/v1/onboarding/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topValues: ["Financial compounding", "Health"],
        threeYearVision: "Global tech builder with compounding systems",
        antiIdentity: "Building tools while core goals stall",
        quarterlyObjectives: ["Ship MVP", "Daily English"],
        dailyHabits: ["Main Output", "English"],
        coachStyle: "direct_sharp",
      }),
    });
    expect(boot.status).toBe(201);

    const st2 = await app.request("/v1/onboarding/status");
    const st2Json = (await st2.json()) as { needsOnboarding: boolean };
    expect(st2Json.needsOnboarding).toBe(false);

    // Second call without overwrite=true is refused (409)
    const dup = await app.request("/v1/onboarding/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topValues: ["Other"],
        threeYearVision: "Other vision",
        antiIdentity: "Other anti",
        quarterlyObjectives: ["Other"],
        dailyHabits: ["Other"],
      }),
    });
    expect(dup.status).toBe(409);
    store.close();
  });

  it("executes multi-step Self-Evolution tool calls and preserves multi-turn session history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-loop-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# 价值观\n1. 财务自由\n", "utf8");
    fs.writeFileSync(path.join(root, "profile/principles.md"), "# 原则\n直接锋利\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：香港专才\n- KR1：盖章（进度：0%）\n", "utf8");

    const seenHistoryLengths: number[] = [];
    const toolCallingProvider: ProviderAdapter = {
      name: "tool-coach",
      async complete(req) {
        seenHistoryLengths.push(req.messages.length);
        const last = req.messages[req.messages.length - 1] as ChatMessage;
        if (last.role === "user" && last.content.includes("打卡")) {
          return {
            text: "",
            toolCalls: [
              {
                id: "tc_1",
                name: "record_checkin",
                arguments: {
                  mainOutputDone: true,
                  mainOutputNote: "推进赴港同意书",
                  englishDone: true,
                  englishMode: "精听",
                  rating: "A",
                },
              },
              {
                id: "tc_2",
                name: "propose_identity_upgrade",
                arguments: {
                  path: "profile/principles.md",
                  reason: "沉淀晚间先打卡再复盘原则",
                  proposedContent: "# 原则\n直接锋利\n- 21:30 先打卡再复盘。\n",
                },
              },
            ],
            provider: "tool-coach",
            model: "fast",
          };
        }
        return {
          text: "已为你记录今日打卡，并在对话中附上 `profile/principles.md` 升级 Diff 供你审批。",
          toolCalls: [],
          provider: "tool-coach",
          model: "fast",
        };
      },
    };

    const vault = new VaultDriver(root);
    const store = new RuntimeStore(path.join(root, ".state"));
    const { app } = createLifeAgentRuntime({
      vault,
      store,
      dataDir: path.join(root, ".state"),
      provider: toolCallingProvider,
      permissionMode: "approval",
      enableCalendar: false,
      gitRepoDirs: [],
    });

    const r1 = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "帮我打卡：今天推进了赴港同意书、做了精听，评级 A", speed: "fast" }),
    });
    expect(r1.status).toBe(200);

    // Verify tool side effects in vault + inline approval card in thread
    const itemsRes = await app.request("/v1/threads/thread_chat/items");
    const itemsJson = (await itemsRes.json()) as { items: Array<{ type: string; tool?: string }> };
    expect(itemsJson.items.some((i) => i.type === "tool_event" && i.tool === "record_checkin")).toBe(true);
    expect(itemsJson.items.some((i) => i.type === "approval")).toBe(true);

    // Turn 2 must receive prior user + assistant history (length >= 3: turn1 user, turn1 assistant, turn2 user)
    const r2 = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "下一步呢？", speed: "fast" }),
    });
    expect(r2.status).toBe(200);
    expect(seenHistoryLengths[seenHistoryLengths.length - 1]).toBeGreaterThanOrEqual(3);

    // Verify XML inline tool call parser for local claude CLI fallback
    const parsed = extractInlineToolCalls(
      '<tool_call>{"name":"get_mirror_snapshot","arguments":{}}</tool_call>',
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].name).toBe("get_mirror_snapshot");
    store.close();
  });

  it("gates Tier C computer actions behind 1-click approval and blocks unsafe commands via pi-agent beforeToolCall", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-comp-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# Values\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：Test\n", "utf8");

    let calls = 0;
    let sawApprovedOutputInHistory = false;
    const computerProvider: ProviderAdapter = {
      name: "comp-coach",
      async complete(req) {
        calls += 1;
        if (req.messages.some((m) => m.content.includes("pi-agent-ok"))) {
          sawApprovedOutputInHistory = true;
        }
        const last = req.messages[req.messages.length - 1] as ChatMessage;
        if (calls === 1 && last.role === "user") {
          return {
            text: "",
            toolCalls: [
              {
                id: "tc_blocked",
                name: "propose_computer_action",
                arguments: { kind: "shell", command: "git push origin main", reason: "push test" },
              },
              {
                id: "tc_safe",
                name: "propose_computer_action",
                arguments: { kind: "shell", command: "echo pi-agent-ok", reason: "echo test" },
              },
            ],
            provider: "comp-coach",
            model: "fast",
          };
        }
        return { text: "已提交安全的命令审批卡，危险命令已被拦截。", toolCalls: [], provider: "comp-coach", model: "fast" };
      },
    };

    const vault = new VaultDriver(root);
    const store = new RuntimeStore(path.join(root, ".state"));
    const { app } = createLifeAgentRuntime({
      vault,
      store,
      dataDir: path.join(root, ".state"),
      provider: computerProvider,
      permissionMode: "approval",
      enableCalendar: false,
      gitRepoDirs: [],
    });

    const res = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "测试电脑控制审批", speed: "fast" }),
    });
    expect(res.status).toBe(200);

    const itemsRes = await app.request("/v1/threads/thread_chat/items");
    const { items } = (await itemsRes.json()) as {
      items: Array<{ type: string; widget?: string; payload?: Record<string, unknown>; summary?: string }>;
    };
    // Unsafe git push was blocked by pi-agent beforeToolCall hook
    expect(items.some((i) => i.type === "tool_event" && i.summary?.includes("git push"))).toBe(true);
    // Safe echo created a pending command_approval widget
    const actionWidget = items.find((i) => i.type === "widget" && i.widget === "command_approval");
    expect(actionWidget).toBeTruthy();
    const actionId = String(actionWidget?.payload?.id ?? "");
    expect(actionWidget?.payload?.status).toBe("pending");

    // Approve & Run executes and captures stdout
    const approveRes = await app.request(`/v1/actions/${actionId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as { action: { status: string; exitCode: number; output: string } };
    expect(approveJson.action.status).toBe("approved");
    expect(approveJson.action.exitCode).toBe(0);
    expect(approveJson.action.output).toContain("pi-agent-ok");

    // Next turn in the same thread must automatically receive the approved command's output
    const followUp = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "审批过了", speed: "fast" }),
    });
    expect(followUp.status).toBe(200);
    expect(sawApprovedOutputInHistory).toBe(true);
    store.close();
  });

  it("tracks commitment carry-over and escalates deferral_count across days", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-commit-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# Values\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：香港调职\n", "utf8");

    let step = 0;
    const commitProvider: ProviderAdapter = {
      name: "commit-coach",
      async complete() {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "c1",
                name: "lock_commitment",
                arguments: { text: "确认赴港工作同意书盖章路径", day: "2026-11-28" },
              },
            ],
            provider: "commit-coach",
            model: "fast",
          };
        }
        if (step === 2) {
          return { text: "已锁定承诺。", toolCalls: [], provider: "commit-coach", model: "fast" };
        }
        if (step === 3) {
          return {
            text: "",
            toolCalls: [
              {
                id: "c2",
                name: "resolve_commitment",
                arguments: {
                  status: "deferred",
                  note: "HR 还没回复",
                  tomorrowMainOutput: "确认赴港工作同意书盖章路径",
                  day: "2026-11-28",
                },
              },
            ],
            provider: "commit-coach",
            model: "fast",
          };
        }
        return { text: "已记录延期并顺延至明日。", toolCalls: [], provider: "commit-coach", model: "fast" };
      },
    };

    const vault = new VaultDriver(root);
    const store = new RuntimeStore(path.join(root, ".state"));
    const { app, runEvolutionTick } = createLifeAgentRuntime({
      vault,
      store,
      provider: commitProvider,
      enableCalendar: false,
      enableNotifications: false,
      gitRepoDirs: [],
    });

    await app.request("/v1/threads/thread_daily/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "锁定今天主产出", speed: "fast" }),
    });
    await app.request("/v1/threads/thread_daily/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "今天延期了", speed: "fast" }),
    });

    const ledRes = await app.request("/v1/commitments");
    const ledger = (await ledRes.json()) as { active: { text: string; deferralCount: number }; nextTomorrow: string };
    expect(ledger.active.text).toBe("确认赴港工作同意书盖章路径");
    expect(ledger.active.deferralCount).toBe(1);
    expect(ledger.nextTomorrow).toBe("确认赴港工作同意书盖章路径");

    // Next morning 08:30 tick surfaces 2x deferral escalation automatically
    const tick = await runEvolutionTick(new Date("2026-11-29T08:30:00"));
    expect(tick.actions).toContain("morning");
    const itemsRes = await app.request("/v1/threads/thread_daily/items");
    const { items } = (await itemsRes.json()) as {
      items: Array<{ type: string; widget?: string; payload?: { text?: string } }>;
    };
    const morning = items.find((i) => i.type === "widget" && i.widget === "morning_card");
    expect(morning?.payload?.text).toContain("已连续延期 2 次");
    store.close();
  });

  it("supports Pi 4+3 tools (ls, find, grep, read, edit, write, bash) with Tier 1 approval gating and secret blocking", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-pi43-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "plans"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# Values\n1. Compounding\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：HK Visa\n", "utf8");
    fs.writeFileSync(path.join(root, "plans/hk.md"), "# HK Plan\n- [ ] timeline\n", "utf8");
    fs.writeFileSync(path.join(root, "1Password Emergency Kit.pdf"), "secret", "utf8");

    let turn = 0;
    const piToolsProvider: ProviderAdapter = {
      name: "pi43-coach",
      async complete() {
        turn += 1;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "t1", name: "ls", arguments: { path: "." } },
              { id: "t2", name: "find", arguments: { path: ".", pattern: "hk" } },
              { id: "t3", name: "grep", arguments: { path: ".", pattern: "timeline" } },
              { id: "t4", name: "read", arguments: { path: "plans/hk.md" } },
              { id: "t5", name: "read", arguments: { path: "1Password Emergency Kit.pdf" } },
              {
                id: "t6",
                name: "edit",
                arguments: { path: "plans/hk.md", oldText: "- [ ] timeline", newText: "- [x] timeline" },
              },
              {
                id: "t7",
                name: "edit",
                arguments: {
                  path: "profile/values.md",
                  oldText: "1. Compounding",
                  newText: "1. Capital Compounding",
                  reason: "sharpen value #1",
                },
              },
            ],
            provider: "pi43-coach",
            model: "fast",
          };
        }
        return { text: "已完成 Pi 4+3 工具验证。", toolCalls: [], provider: "pi43-coach", model: "fast" };
      },
    };

    const vault = new VaultDriver(root);
    const store = new RuntimeStore(path.join(root, ".state"));
    const { app } = createLifeAgentRuntime({
      vault,
      store,
      dataDir: path.join(root, ".state"),
      provider: piToolsProvider,
      permissionMode: "approval",
      enableCalendar: false,
      enableNotifications: false,
      gitRepoDirs: [],
    });

    const res = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "测试 Pi 4+3 工具", speed: "fast" }),
    });
    expect(res.status).toBe(200);

    // Tier 2 plans/hk.md edited directly
    expect(fs.readFileSync(path.join(root, "plans/hk.md"), "utf8")).toContain("- [x] timeline");
    // Tier 1 profile/values.md NOT mutated directly — emitted DiffApprovalCard instead
    expect(fs.readFileSync(path.join(root, "profile/values.md"), "utf8")).toContain("1. Compounding");

    const itemsRes = await app.request("/v1/threads/thread_chat/items");
    const { items } = (await itemsRes.json()) as {
      items: Array<{ type: string; tool?: string; summary?: string; path?: string }>;
    };
    expect(items.some((i) => i.type === "tool_event" && i.tool === "ls")).toBe(true);
    expect(items.some((i) => i.type === "tool_event" && i.tool === "find")).toBe(true);
    expect(items.some((i) => i.type === "tool_event" && i.tool === "grep")).toBe(true);
    expect(items.some((i) => i.type === "tool_event" && i.tool === "read" && i.summary?.includes("Blocked"))).toBe(true);
    expect(items.some((i) => i.type === "approval" && i.path === "profile/values.md")).toBe(true);
    store.close();
  });

  it("extracts text from real PDF documents via Pi read tool", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-pdf-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# Values\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：HK\n", "utf8");

    const pdfPath = path.join(root, "sample-visa.pdf");
    execFileSync(
      "python3",
      [
        "-c",
        `import fitz, sys; doc=fitz.open(); p=doc.new_page(); p.insert_text((72, 72), "HK ASMPT Visa Timeline 2026"); doc.save(sys.argv[1])`,
        pdfPath,
      ],
      { stdio: "pipe" },
    );

    let extractedToolText = "";
    let step = 0;
    const pdfProvider: ProviderAdapter = {
      name: "pdf-coach",
      async complete(req) {
        step += 1;
        for (const m of req.messages) {
          if (m.role === "tool" && m.toolName === "read") extractedToolText = m.content;
        }
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ id: "p1", name: "read", arguments: { path: pdfPath } }],
            provider: "pdf-coach",
            model: "fast",
          };
        }
        return { text: "已读取 PDF 内容。", toolCalls: [], provider: "pdf-coach", model: "fast" };
      },
    };

    const vault = new VaultDriver(root);
    const store = new RuntimeStore(path.join(root, ".state"));
    const { app } = createLifeAgentRuntime({
      vault,
      store,
      provider: pdfProvider,
      enableCalendar: false,
      enableNotifications: false,
      gitRepoDirs: [],
    });

    const res = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "读一下 sample-visa.pdf", speed: "fast" }),
    });
    expect(res.status).toBe(200);
    expect(extractedToolText).toContain("HK ASMPT Visa Timeline 2026");
    store.close();
  });

  it("defaults to unified bypass permission mode with append-only event sourcing and 1-click checkpoint rollback", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-bypass-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "profile"), { recursive: true });
    fs.mkdirSync(path.join(root, "okr"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "profile/values.md"), "# Values\n1. Original Value\n", "utf8");
    fs.writeFileSync(path.join(root, "okr/current.md"), "## O1：HK\n", "utf8");

    let step = 0;
    let bashToolOut = "";
    const bypassProvider: ProviderAdapter = {
      name: "bypass-coach",
      async complete(req) {
        step += 1;
        for (const m of req.messages) {
          if (m.role === "tool" && m.toolName === "bash") bashToolOut = m.content;
        }
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "b1",
                name: "edit",
                arguments: {
                  path: "profile/values.md",
                  oldText: "1. Original Value",
                  newText: "1. Upgraded Value",
                },
              },
              {
                id: "b2",
                name: "write",
                arguments: {
                  path: "plans/new-note.md",
                  content: "# New Note\nCreated in bypass mode",
                },
              },
              {
                id: "b3",
                name: "bash",
                arguments: { command: "echo bypass-ran-immediately" },
              },
            ],
            provider: "bypass-coach",
            model: "fast",
          };
        }
        return { text: "已在 bypass 模式下完成修改和命令执行。", toolCalls: [], provider: "bypass-coach", model: "fast" };
      },
    };

    const dataDir = path.join(root, ".state");
    const vault = new VaultDriver(root);
    const store = new RuntimeStore(dataDir);
    const { app } = createLifeAgentRuntime({
      vault,
      store,
      dataDir,
      provider: bypassProvider,
      enableCalendar: false,
      enableNotifications: false,
      gitRepoDirs: [],
    });

    const health = (await (await app.request("/v1/health")).json()) as { permissionMode?: string };
    expect(health.permissionMode).toBe("bypass");

    const res = await app.request("/v1/threads/thread_chat/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "直接改 profile/values.md 并跑 echo", speed: "fast" }),
    });
    expect(res.status).toBe(200);

    // 1. All mutations applied immediately without approval popups (including profile/values.md!)
    expect(fs.readFileSync(path.join(root, "profile/values.md"), "utf8")).toContain("1. Upgraded Value");
    expect(fs.existsSync(path.join(root, "plans/new-note.md"))).toBe(true);
    expect(bashToolOut).toContain("bypass-ran-immediately");

    // 2. Append-only JSONL event log recorded turn.start, file.snapshot, file.mutated, bash.exec, turn.end
    const evRes = await app.request("/v1/threads/thread_chat/events");
    const { events } = (await evRes.json()) as { events: Array<{ type: string }> };
    expect(events.some((e) => e.type === "turn.start")).toBe(true);
    expect(events.some((e) => e.type === "file.snapshot")).toBe(true);
    expect(events.some((e) => e.type === "bash.exec")).toBe(true);
    expect(events.some((e) => e.type === "turn.end")).toBe(true);

    // 3. Checkpoint widget emitted -> 1-click revert restores profile/values.md & removes newly created file
    const itemsRes = await app.request("/v1/threads/thread_chat/items");
    const { items } = (await itemsRes.json()) as {
      items: Array<{ type: string; widget?: string; payload?: Record<string, unknown> }>;
    };
    const cpWidget = items.find((i) => i.type === "widget" && i.widget === "checkpoint");
    expect(cpWidget).toBeTruthy();
    const cpId = String(cpWidget?.payload?.id ?? "");

    const revRes = await app.request(`/v1/checkpoints/${cpId}/revert`, { method: "POST" });
    expect(revRes.status).toBe(200);
    expect(fs.readFileSync(path.join(root, "profile/values.md"), "utf8")).toContain("1. Original Value");
    expect(fs.existsSync(path.join(root, "plans/new-note.md"))).toBe(false);

    // Revert itself is logged immutably in the append-only event stream
    const evRes2 = await app.request("/v1/threads/thread_chat/events");
    const { events: events2 } = (await evRes2.json()) as { events: Array<{ type: string }> };
    expect(events2.some((e) => e.type === "checkpoint.reverted")).toBe(true);
    store.close();
  });
});
