import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeOkrs, computeHabitStats, detectAnomalies, RuntimeStore, VaultDriver } from "../src/index.js";

const tmpDirs: string[] = [];

function makeTempVault(): { vault: VaultDriver; store: RuntimeStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-core-"));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, "profile"), { recursive: true });
  fs.mkdirSync(path.join(root, "okr"), { recursive: true });
  fs.mkdirSync(path.join(root, "memory"), { recursive: true });
  fs.writeFileSync(path.join(root, "profile/values.md"), "# 价值观\n1. 财务自由与资产复利\n", "utf8");
  fs.writeFileSync(path.join(root, "profile/principles.md"), "# 原则\n直接锋利\n", "utf8");
  fs.writeFileSync(
    path.join(root, "okr/current.md"),
    [
      "# OKR",
      "## O1：香港专才",
      "- KR1：赴港工作同意书（进度：0%）",
      "## O2：工作英语",
      "- KR1：精听复盘（进度：40%）",
      "| 周次 | O1 | O2 | 备注 |",
      "|---|---|---|---|",
      "| 2026-W47 | 0% | 20% | - |",
      "| 2026-W48 | 0% | 40% | - |",
    ].join("\n"),
    "utf8",
  );
  execFileSync("git", ["-C", root, "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "add", "profile/values.md", "profile/principles.md", "okr/current.md"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", root, "commit", "-m", "init"], { stdio: "ignore" });

  const dataDir = path.join(root, ".runtime-state");
  return { vault: new VaultDriver(root), store: new RuntimeStore(dataDir), root };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@life-agent/core", () => {
  it("blocks auto-writes to protected identity & tmp paths", () => {
    const { vault, store } = makeTempVault();
    expect(() => vault.assertAutoWritable("profile/values.md")).toThrow(/DiffApprovalCard/);
    expect(() => vault.assertAutoWritable("okr/current.md")).toThrow(/DiffApprovalCard/);
    expect(() => vault.assertAutoWritable("relationships/family.md")).toThrow(/DiffApprovalCard/);
    expect(() => vault.assertAutoWritable("tmp/secret.md")).toThrow(/forbidden/);
    expect(() => vault.assertReadable(".env")).toThrow(/secret-like/);
    expect(() => vault.assertAutoWritable("memory/2026-11-28.md")).not.toThrow();
    store.close();
  });

  it("parses check-ins, computes streaks, OKR stalls, and decision due alerts", () => {
    const { vault, store } = makeTempVault();
    vault.applyCheckinAction("main_done", "2026-11-26");
    vault.applyCheckinAction("english_std", "2026-11-26");
    vault.applyCheckinAction("rate_A", "2026-11-26");

    vault.ingestCheckinText("完成 精听 B 明天推进赴港同意书", "2026-11-27");

    const stats = computeHabitStats(vault, "2026-11-28");
    expect(stats.mainOutputDoneDays).toBe(2);
    expect(stats.mainOutputStreak).toBe(2);
    expect(stats.englishDoneDays).toBe(2);
    expect(stats.ratings).toEqual({ A: 1, B: 1, C: 0 });

    const okrs = analyzeOkrs(vault);
    expect(okrs.find((o) => o.code === "O1")?.stalledTwoWeeks).toBe(true);
    expect(okrs.find((o) => o.code === "O2")?.stalledTwoWeeks).toBe(false);

    // Create a decision already due on 2026-11-28
    vault.createDecision(
      {
        title: "专注香港专才与英语",
        thesis: "先收口核心再开新坑",
        expectedOutcome: "12月完成盖章",
        keyRisk: "被新工具分心",
        reviewInDays: 1,
        challengeWithCoach: false,
      },
      "2026-11-25",
    );

    const anomalies = detectAnomalies(
      vault,
      "2026-11-28",
      {
        capturedAt: new Date().toISOString(),
        calendarEvents: [],
        gitActivity7d: [],
        aiUsage: { codexThreadsToday: 0, codexTokensToday: 0, codexThreads7d: 0 },
        mobileEnergy: null,
      },
      true,
    );
    expect(anomalies.some((a) => a.kind === "okr_stall")).toBe(true);
    expect(anomalies.some((a) => a.kind === "decision_due")).toBe(true);
    expect(anomalies.some((a) => a.kind === "streak_break")).toBe(true);
    store.close();
  });

  it("runs DiffApprovalCard end-to-end with atomic write + explicit git commit + FTS5 recall", () => {
    const { vault, store } = makeTempVault();
    store.ensureDefaultThreads();
    const { approval } = store.createApproval(vault, {
      threadId: "thread_decisions",
      path: "profile/principles.md",
      reason: "决策复盘沉淀：连续 2 周零进展必须裁决",
      proposedContent: "# 原则\n直接锋利\n- 连续 2 周零进展的 OKR 必须二选一：砍掉或立即排期。\n",
    });
    expect(approval.status).toBe("pending");
    expect(approval.diff).toContain("+");

    const { approval: resolved } = store.resolveApproval(vault, approval.id, "approve");
    expect(resolved.status).toBe("approved");
    expect(resolved.commitSha).toBeTruthy();
    expect(vault.readFileSafe("profile/principles.md")).toContain("连续 2 周零进展");
    expect(vault.getIdentityTimeline(5).length).toBeGreaterThanOrEqual(2);

    const hits = store.searchVault(vault, "连续 2 周零进展", 5);
    expect(hits.some((h) => h.path === "profile/principles.md")).toBe(true);
    store.close();
  });

  it("returns the most recent N thread items in chronological order (no history amnesia)", () => {
    const { store } = makeTempVault();
    store.ensureDefaultThreads();
    for (let i = 1; i <= 12; i += 1) {
      store.appendTurnItem({
        threadId: "thread_daily",
        type: "message",
        role: i % 2 === 1 ? "user" : "assistant",
        text: `msg-${i}`,
      });
    }
    const recent = store.listThreadItems("thread_daily", 4);
    expect(recent).toHaveLength(4);
    expect(recent.map((it) => (it.type === "message" ? it.text : ""))).toEqual([
      "msg-9",
      "msg-10",
      "msg-11",
      "msg-12",
    ]);
    store.close();
  });
});
