import type {
  Anomaly,
  HabitDayPoint,
  MirrorDashboard,
  OkrObjective,
  SensorSnapshot,
} from "@life-agent/protocol";
import { addDaysISO, VaultDriver } from "./vault.js";

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function weekdayZh(day: string): string {
  const dt = new Date(`${day}T12:00:00Z`);
  return WEEKDAYS_ZH[dt.getUTCDay()] ?? "";
}

export function computeHabitStats(vault: VaultDriver, today: string) {
  const history30d: HabitDayPoint[] = [];
  for (let offset = 29; offset >= 0; offset -= 1) {
    const d = addDaysISO(today, -offset);
    const s = vault.parseCheckin(d);
    history30d.push({
      day: d,
      mainOutputDone: s.mainOutputDone,
      englishDone: s.englishDone,
      rating: s.rating,
    });
  }

  const last7 = history30d.slice(-7);
  const todayState = vault.parseCheckin(today);
  const yesterdayState = vault.parseCheckin(addDaysISO(today, -1));

  const mainOutputDoneDays = last7.filter((p) => p.mainOutputDone).length;
  const englishDoneDays = last7.filter((p) => p.englishDone).length;
  const ratings = { A: 0, B: 0, C: 0 };
  for (const p of last7) {
    if (p.rating === "A" || p.rating === "B" || p.rating === "C") {
      ratings[p.rating] += 1;
    }
  }

  const streak = (key: "mainOutputDone" | "englishDone"): number => {
    const startOffset = todayState[key] ? 0 : 1;
    let count = 0;
    for (let offset = startOffset; offset < 60; offset += 1) {
      const s = vault.parseCheckin(addDaysISO(today, -offset));
      if (s[key]) count += 1;
      else break;
    }
    return count;
  };

  return {
    windowDays: 7,
    mainOutputDoneDays,
    mainOutputStreak: streak("mainOutputDone"),
    englishDoneDays,
    englishStreak: streak("englishDone"),
    ratings,
    today: todayState,
    yesterday: yesterdayState,
    history30d,
  };
}

export function analyzeOkrs(vault: VaultDriver): OkrObjective[] {
  const text = vault.readFileSafe("okr/current.md");
  if (!text) return [];

  const map = new Map<string, OkrObjective>();
  let currentCode: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const mObj = line.match(/^##\s+(O\d+)[：:]\s*(.+)$/);
    if (mObj) {
      currentCode = mObj[1];
      map.set(currentCode, {
        code: currentCode,
        title: mObj[2].trim(),
        progressValues: [],
        stalledTwoWeeks: false,
      });
      continue;
    }
    if (currentCode && line.includes("进度")) {
      const mPct = line.match(/进度[：:]\s*(\d+)%/);
      if (mPct) map.get(currentCode)?.progressValues.push(Number(mPct[1]));
    }
  }

  const weekRows: string[][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\|\s*\d{4}-W\d{2}\s*\|/.test(line)) {
      weekRows.push(
        line
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim()),
      );
    }
  }

  if (weekRows.length >= 2) {
    const prev = weekRows[weekRows.length - 2];
    const curr = weekRows[weekRows.length - 1];
    const sortedCodes = Array.from(map.keys()).sort();
    sortedCodes.forEach((code, idx) => {
      const col = idx + 1;
      const v1 = prev[col];
      const v2 = curr[col];
      if (!v1 || !v2) return;
      const stalledZero = (v1 === "0%" || v1 === "-") && (v2 === "0%" || v2 === "-");
      const stalledSame = v1 === v2 && v1.endsWith("%") && v1 !== "100%";
      if (stalledZero || stalledSame) {
        const obj = map.get(code);
        if (obj) obj.stalledTwoWeeks = true;
      }
    });
  }

  return Array.from(map.values());
}

export function findOpenCommitments(vault: VaultDriver, today: string, lookbackDays = 7): Array<{ day: string; item: string }> {
  const items: Array<{ day: string; item: string }> = [];
  const seen = new Set<string>();
  for (let offset = 1; offset <= lookbackDays; offset += 1) {
    const day = addDaysISO(today, -offset);
    const text = vault.readFileSafe(vault.dailyRelPath(day));
    if (!text) continue;
    let inCheckin = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("## ")) {
        inCheckin = line === "## 打卡";
        continue;
      }
      if (inCheckin) continue;
      const m = line.match(/^- \[ \]\s+(.+)$/);
      if (m) {
        const item = m[1].trim();
        if (item && !seen.has(item)) {
          seen.add(item);
          items.push({ day, item });
        }
      }
    }
  }
  return items;
}

export function detectAnomalies(
  vault: VaultDriver,
  today: string,
  sensors: SensorSnapshot,
  isEvening = false,
): Anomaly[] {
  const anomalies: Anomaly[] = [];
  const habits = computeHabitStats(vault, today);
  const okrs = analyzeOkrs(vault);
  const dueDecisions = vault.listDecisions(today).filter((d) => d.isDue);

  if (isEvening) {
    if (habits.yesterday.mainOutputDone && !habits.today.mainOutputDone) {
      anomalies.push({
        kind: "streak_break",
        severity: "high",
        message: `Main Output 昨天已完成（连续 ${habits.mainOutputStreak} 天），今天尚未打卡。`,
      });
    }
    if (habits.yesterday.englishDone && !habits.today.englishDone) {
      anomalies.push({
        kind: "streak_break",
        severity: "medium",
        message: `英语听说昨天已完成（连续 ${habits.englishStreak} 天），今天尚未打卡（低能量可切 10 分钟 MVH）。`,
      });
    }
  }

  for (const okr of okrs) {
    if (okr.stalledTwoWeeks) {
      anomalies.push({
        kind: "okr_stall",
        severity: "high",
        message: `OKR ${okr.code}（${okr.title}）连续 2 周零进展——是排期阻塞还是该砍掉？`,
      });
    }
  }

  for (const dec of dueDecisions.slice(0, 3)) {
    anomalies.push({
      kind: "decision_due",
      severity: "high",
      message: `决策校准到期（${dec.reviewAt}）：「${dec.title}」——对比当时预期与实际结果。`,
    });
  }

  const stale = findOpenCommitments(vault, today, 7).filter((c) => {
    const diffDays = (new Date(`${today}T00:00:00Z`).getTime() - new Date(`${c.day}T00:00:00Z`).getTime()) / 86400000;
    return diffDays >= 3;
  });
  if (stale.length > 0) {
    anomalies.push({
      kind: "open_commitment",
      severity: "medium",
      message: `近 7 天有 ${stale.length} 条超过 3 天未闭环待跟进：${stale
        .slice(0, 2)
        .map((s) => `${s.day} ${s.item}`)
        .join("；")}`,
    });
  }

  // Stated vs. revealed preference drift check from read-only Git sensor
  const totalCommits = sensors.gitActivity7d.reduce((acc, r) => acc + r.commits, 0);
  if (totalCommits >= 8 && habits.mainOutputDoneDays === 0) {
    anomalies.push({
      kind: "alignment_drift",
      severity: habits.englishDoneDays === 0 ? "high" : "medium",
      message: `言行镜像提醒（纠偏 #1）：近 7 天写代码提交 ${totalCommits} 次，但 Main Output 打卡为 0/7——检查是否在用造工具逃避核心主线。`,
    });
  }

  // Parallelism overload check (Guardrail #2: > 3 active repos in 7d)
  const activeRepos = sensors.gitActivity7d.filter((r) => r.commits > 0);
  if (activeRepos.length > 3) {
    anomalies.push({
      kind: "alignment_drift",
      severity: "medium",
      message: `并行过载提醒（纠偏 #2）：近 7 天同时在 ${activeRepos.length} 个仓库提交（${activeRepos
        .slice(0, 4)
        .map((r) => `${r.repo}:${r.commits}`)
        .join(", ")}）——超过 3 个并行项，先收一个口再开新的。`,
    });
  }

  return anomalies;
}

export function buildMirrorDashboard(
  vault: VaultDriver,
  today: string,
  sensors: SensorSnapshot,
  pendingApprovalsCount: number,
): MirrorDashboard {
  const habits = computeHabitStats(vault, today);
  const okrs = analyzeOkrs(vault);
  const dueDecisions = vault.listDecisions(today).filter((d) => d.isDue);
  const activeExperiments = vault.listExperiments().filter((e) => e.status === "active");
  const anomalies = detectAnomalies(vault, today, sensors, false);
  const identityTimeline = vault.getIdentityTimeline(10);

  return {
    date: today,
    weekday: weekdayZh(today),
    vaultPath: vault.root,
    habits: {
      windowDays: habits.windowDays,
      mainOutputDoneDays: habits.mainOutputDoneDays,
      mainOutputStreak: habits.mainOutputStreak,
      englishDoneDays: habits.englishDoneDays,
      englishStreak: habits.englishStreak,
      ratings: habits.ratings,
      today: habits.today,
      history30d: habits.history30d,
    },
    okrs,
    dueDecisions,
    activeExperiments,
    pendingApprovalsCount,
    anomalies,
    identityTimeline,
    sensors,
  };
}

export function formatMorningCard(dashboard: MirrorDashboard): string {
  const lines: string[] = [`🌅 ${dashboard.date} ${dashboard.weekday} · 每日聚焦卡`];
  if (dashboard.sensors.calendarEvents.length > 0) {
    const titles = dashboard.sensors.calendarEvents
      .slice(0, 2)
      .map((e) => e.title)
      .join(" / ");
    lines.push(`📅 日程：${titles}`);
  } else {
    lines.push("📅 日程：无阻塞日程，优先保护深度工作块");
  }
  if (dashboard.okrs.length > 0) {
    lines.push(
      `🎯 主线：${dashboard.okrs
        .slice(0, 2)
        .map((o) => `${o.code} ${o.title.slice(0, 16)}`)
        .join(" | ")}`,
    );
  }
  lines.push(
    `✅ 习惯：Main Output(连 ${dashboard.habits.mainOutputStreak} 天) | 英语(近7天 ${dashboard.habits.englishDoneDays}/7)`,
  );
  if (dashboard.dueDecisions.length > 0) {
    lines.push(`🧭 到期决策校准：${dashboard.dueDecisions[0].title}`);
  }
  const high = dashboard.anomalies.find((a) => a.severity === "high");
  if (high) lines.push(`🚨 镜像提醒：${high.message}`);
  return lines.join("\n");
}
