import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MobileSensorIngest, SensorSnapshot } from "@life-agent/protocol";

export interface SensorOptions {
  vaultPath: string;
  gitRepoDirs?: string[];
  enableCalendar?: boolean;
  latestMobileEnergy?: MobileSensorIngest | null;
}

let calendarCache: { expiresAt: number; events: SensorSnapshot["calendarEvents"] } | null = null;

export function readCalendarSensor(vaultPath: string, days = 2): SensorSnapshot["calendarEvents"] {
  if (calendarCache && calendarCache.expiresAt > Date.now()) {
    return calendarCache.events;
  }
  const script = path.join(vaultPath, "scripts", "calendar.sh");
  if (!fs.existsSync(script)) return [];
  try {
    const out = execFileSync(script, [String(days)], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const events: SensorSnapshot["calendarEvents"] = [];
    let current: Record<string, string> = {};
    for (const raw of out.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "---") {
        if (current.title) {
          events.push({
            calendar: current.calendar ?? "",
            title: current.title,
            start: current.start ?? "",
            end: current.end ?? "",
          });
        }
        current = {};
        continue;
      }
      const idx = line.indexOf(":");
      if (idx > 0) {
        current[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
    }
    if (current.title) {
      events.push({
        calendar: current.calendar ?? "",
        title: current.title,
        start: current.start ?? "",
        end: current.end ?? "",
      });
    }
    const result = events.slice(0, 12);
    calendarCache = { expiresAt: Date.now() + 5 * 60 * 1000, events: result };
    return result;
  } catch {
    calendarCache = { expiresAt: Date.now() + 5 * 60 * 1000, events: [] };
    return [];
  }
}

export function readGitActivitySensor(repoDirs: string[]): SensorSnapshot["gitActivity7d"] {
  const results: SensorSnapshot["gitActivity7d"] = [];
  for (const dir of repoDirs) {
    const resolved = path.resolve(dir);
    if (!fs.existsSync(path.join(resolved, ".git"))) continue;
    try {
      const countRaw = execFileSync(
        "git",
        ["-C", resolved, "rev-list", "--count", "--since=7 days ago", "HEAD"],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      const commits = Number(countRaw) || 0;
      if (commits === 0) continue;
      const lastCommitAt = execFileSync(
        "git",
        ["-C", resolved, "log", "-1", "--format=%cI"],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      results.push({
        repo: path.basename(resolved),
        commits,
        lastCommitAt,
      });
    } catch {
      continue;
    }
  }
  return results.sort((a, b) => b.commits - a.commits);
}

export function readCodexUsageSensor(): SensorSnapshot["aiUsage"] {
  const empty = { codexThreadsToday: 0, codexTokensToday: 0, codexThreads7d: 0 };
  const dbPath = path.join(os.homedir(), ".codex", "state_5.sqlite");
  if (!fs.existsSync(dbPath)) return empty;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const now = new Date();
    const startToday = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000);
    const start7d = startToday - 6 * 86400;
    const todayRow = db
      .prepare("SELECT count(*) AS n, coalesce(sum(tokens_used), 0) AS tokens FROM threads WHERE updated_at >= ?")
      .get(startToday) as { n: number; tokens: number } | undefined;
    const weekRow = db
      .prepare("SELECT count(*) AS n FROM threads WHERE updated_at >= ?")
      .get(start7d) as { n: number } | undefined;
    return {
      codexThreadsToday: Number(todayRow?.n ?? 0),
      codexTokensToday: Number(todayRow?.tokens ?? 0),
      codexThreads7d: Number(weekRow?.n ?? 0),
    };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

export function discoverSiblingGitRepos(vaultPath: string, explicitDirs?: string[]): string[] {
  if (explicitDirs && explicitDirs.length > 0) return explicitDirs;
  const parent = path.dirname(path.resolve(vaultPath));
  if (!fs.existsSync(parent)) return [vaultPath];
  const repos: string[] = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "_archive") continue;
    const candidate = path.join(parent, entry.name);
    if (fs.existsSync(path.join(candidate, ".git"))) repos.push(candidate);
  }
  return repos.slice(0, 12);
}

export function collectSensorSnapshot(options: SensorOptions): SensorSnapshot {
  const repoDirs = discoverSiblingGitRepos(options.vaultPath, options.gitRepoDirs);
  return {
    capturedAt: new Date().toISOString(),
    calendarEvents: options.enableCalendar === false ? [] : readCalendarSensor(options.vaultPath, 2),
    gitActivity7d: readGitActivitySensor(repoDirs),
    aiUsage: readCodexUsageSensor(),
    mobileEnergy: options.latestMobileEnergy ?? null,
  };
}
