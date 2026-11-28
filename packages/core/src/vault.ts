import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  CheckinAction,
  CheckinState,
  CreateDecisionRequest,
  CreateExperimentRequest,
  Decision,
  Experiment,
  IdentityCommit,
  ReviewDecisionRequest,
} from "@life-agent/protocol";

export const TIER1_FILES = [
  "profile/values.md",
  "profile/goals.md",
  "profile/principles.md",
  "okr/current.md",
  "goals.md",
] as const;

const FORBIDDEN_SEGMENTS = new Set(["tmp", ".git", "node_modules", ".trash"]);
const PROTECTED_PREFIXES = ["profile/", "okr/", "relationships/"];

const CHECKIN_HEADING = "## 打卡";
const DAILY_LOG_HEADING = "## 今日记录";
const REVIEW_HEADING = "## 晚间复盘";
const MAIN_OUTPUT_KEY = "Main Output";
const ENGLISH_KEY = "英语听说（精听 / Cambly / MVH）";
const RATING_KEY = "评级";

export function formatDateISO(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysISO(day: string, offsetDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}

export function isoWeekId(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return ascii || "item";
}

export function generateSimpleUnifiedDiff(relPath: string, before: string, after: string): string {
  const oldLines = before.replace(/\r\n/g, "\n").split("\n");
  const newLines = after.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) {
      if (a !== undefined) out.push(` ${a}`);
    } else {
      if (a !== undefined) out.push(`-${a}`);
      if (b !== undefined) out.push(`+${b}`);
    }
  }
  return out.join("\n");
}

export class VaultDriver {
  public readonly root: string;

  constructor(vaultPath: string) {
    this.root = path.resolve(vaultPath);
  }

  public resolveInside(relPath: string): { abs: string; rel: string } {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const abs = path.resolve(this.root, normalized);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new Error(`Path escapes vault root: ${relPath}`);
    }
    const rel = path.relative(this.root, abs).replace(/\\/g, "/");
    return { abs, rel };
  }

  public assertReadable(relPath: string): { abs: string; rel: string } {
    const { abs, rel } = this.resolveInside(relPath);
    const segments = rel.split("/");
    if (segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) {
      throw new Error(`Reading forbidden path refused: ${rel}`);
    }
    const base = path.basename(rel);
    if (base.startsWith(".env") || base.endsWith(".key") || base.endsWith(".pem") || base.startsWith("secrets.")) {
      throw new Error(`Reading secret-like file refused: ${rel}`);
    }
    return { abs, rel };
  }

  public assertAutoWritable(relPath: string): { abs: string; rel: string } {
    const { abs, rel } = this.assertReadable(relPath);
    if (PROTECTED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      throw new Error(`Protected identity path requires DiffApprovalCard: ${rel}`);
    }
    const allowed =
      /^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel) ||
      /^memory\/\d{4}-W\d{2}\.md$/.test(rel) ||
      /^decisions\/[a-zA-Z0-9._\-\u4e00-\u9fff]+\.md$/.test(rel) ||
      /^experiments\/[a-zA-Z0-9._\-\u4e00-\u9fff]+\.md$/.test(rel) ||
      /^patterns\/[a-zA-Z0-9._\-\u4e00-\u9fff]+\.md$/.test(rel);
    if (!allowed) {
      throw new Error(`Auto-write not permitted for path: ${rel}`);
    }
    return { abs, rel };
  }

  public assertApprovableTarget(relPath: string): { abs: string; rel: string } {
    const { abs, rel } = this.assertReadable(relPath);
    if (!rel.endsWith(".md")) {
      throw new Error(`Only Markdown files can be modified through DiffApproval: ${rel}`);
    }
    return { abs, rel };
  }

  public readFileSafe(relPath: string): string {
    const { abs } = this.assertReadable(relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return "";
    return fs.readFileSync(abs, "utf8");
  }

  public loadTier1Context(maxChars = 6000): string {
    const blocks: string[] = [];
    let remaining = maxChars;
    for (const rel of TIER1_FILES) {
      const content = this.readFileSafe(rel).trim();
      if (!content) continue;
      let block = `### [${rel}]\n${content}\n`;
      if (block.length > remaining) {
        if (remaining < 200) break;
        block = `${block.slice(0, remaining - 20).trimEnd()}\n...[truncated]\n`;
      }
      blocks.push(block);
      remaining -= block.length;
    }
    return blocks.join("\n").trim();
  }

  public listIndexableFiles(): Array<{ source: string; relPath: string; absPath: string; mtimeMs: number; size: number }> {
    const results: Array<{ source: string; relPath: string; absPath: string; mtimeMs: number; size: number }> = [];
    const allowedDirs = new Set([
      "profile",
      "okr",
      "habits",
      "checklists",
      "memory",
      "decisions",
      "experiments",
      "patterns",
      "projects",
      "plans",
      "ops",
    ]);
    const rootFiles = new Set(["goals.md", "MEMORY.md", "ARCHITECTURE.md"]);

    const walk = (dirAbs: string, relDir: string, source: string, depth: number): void => {
      if (depth > 5 || !fs.existsSync(dirAbs)) return;
      for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || FORBIDDEN_SEGMENTS.has(entry.name)) continue;
        if (relDir === "memory" && entry.name === "archive") continue;
        const childAbs = path.join(dirAbs, entry.name);
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (relDir === "" && !allowedDirs.has(entry.name)) continue;
          if (relDir === "ops" && (entry.name === "tests" || entry.name === "eval" || entry.name === "bin")) continue;
          walk(childAbs, childRel, relDir === "" && entry.name === "ops" ? "ops" : source, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          if (relDir === "" && !rootFiles.has(entry.name)) continue;
          const st = fs.statSync(childAbs);
          results.push({ source, relPath: childRel, absPath: childAbs, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    };

    walk(this.root, "", "life-vault", 0);
    return results;
  }

  // ---------- Daily Check-in (`memory/YYYY-MM-DD.md` under `## 打卡`) ----------

  public dailyRelPath(day: string): string {
    return `memory/${day}.md`;
  }

  public ensureDailyFile(day: string): { abs: string; rel: string } {
    const target = this.assertAutoWritable(this.dailyRelPath(day));
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    if (!fs.existsSync(target.abs)) {
      const content = [
        `# ${day}`,
        "",
        CHECKIN_HEADING,
        "",
        `- [ ] ${MAIN_OUTPUT_KEY}：`,
        `- [ ] ${ENGLISH_KEY}：`,
        `- ${RATING_KEY}：`,
        "",
        DAILY_LOG_HEADING,
        "",
        "-",
        "",
      ].join("\n");
      fs.writeFileSync(target.abs, content, "utf8");
    }
    return target;
  }

  public extractSection(text: string, heading: string): string {
    const lines = text.split(/\r?\n/);
    let inside = false;
    const out: string[] = [];
    for (const line of lines) {
      if (line.trim() === heading) {
        inside = true;
        continue;
      }
      if (inside && line.startsWith("## ")) break;
      if (inside) out.push(line);
    }
    return out.join("\n").trim();
  }

  public upsertSection(relPath: string, heading: string, body: string, prependAfterTitle = false): void {
    const { abs } = this.assertAutoWritable(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const existing = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    const block = `${heading}\n\n${body.trim()}`;

    if (!existing.trim()) {
      fs.writeFileSync(abs, `# ${path.basename(relPath, ".md")}\n\n${block}\n`, "utf8");
      return;
    }

    const lines = existing.split(/\r?\n/);
    let startIdx = -1;
    let endIdx = lines.length;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed === heading && startIdx === -1) {
        startIdx = i;
        continue;
      }
      if (startIdx !== -1 && trimmed.startsWith("## ")) {
        endIdx = i;
        break;
      }
    }

    if (startIdx !== -1) {
      const prefix = lines.slice(0, startIdx).join("\n").trimEnd();
      const suffix = lines.slice(endIdx).join("\n").trimStart();
      const parts = [prefix, block, suffix].filter((p) => p.length > 0);
      fs.writeFileSync(abs, `${parts.join("\n\n")}\n`, "utf8");
      return;
    }

    if (prependAfterTitle) {
      const titleIdx = lines.findIndex((l) => l.startsWith("# "));
      if (titleIdx !== -1) {
        const before = lines.slice(0, titleIdx + 1).join("\n").trimEnd();
        const after = lines.slice(titleIdx + 1).join("\n").trim();
        const parts = [before, block, after].filter((p) => p.length > 0);
        fs.writeFileSync(abs, `${parts.join("\n\n")}\n`, "utf8");
        return;
      }
    }

    fs.writeFileSync(abs, `${existing.trimEnd()}\n\n${block}\n`, "utf8");
  }

  public appendBulletToSection(relPath: string, heading: string, text: string): void {
    const bullet = text.trim().startsWith("-") ? text.trim() : `- ${text.trim()}`;
    const existing = this.extractSection(this.readFileSafe(relPath), heading);
    const cleaned = existing
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0 && l.trim() !== "-");
    cleaned.push(bullet);
    this.upsertSection(relPath, heading, cleaned.join("\n"));
  }

  public parseCheckin(day: string): CheckinState {
    const text = this.readFileSafe(this.dailyRelPath(day));
    const state: CheckinState = {
      day,
      mainOutputDone: false,
      mainOutputNote: "",
      englishDone: false,
      englishMode: "",
      rating: "",
      hasSection: false,
    };
    if (!text) return state;
    const section = this.extractSection(text, CHECKIN_HEADING);
    if (!section) return state;
    state.hasSection = true;

    for (const raw of section.split(/\r?\n/)) {
      const line = raw.trim();
      const mMain = line.match(/^- \[(x|X| )\]\s*Main Output\s*[：:]\s*(.*)$/);
      if (mMain) {
        state.mainOutputDone = mMain[1].toLowerCase() === "x";
        state.mainOutputNote = mMain[2].trim();
        continue;
      }
      const mEng = line.match(/^- \[(x|X| )\]\s*英语[^：:]*[：:]\s*(.*)$/);
      if (mEng) {
        state.englishDone = mEng[1].toLowerCase() === "x";
        state.englishMode = mEng[2].trim();
        continue;
      }
      const mRate = line.match(/^-?\s*评级\s*[：:]\s*([ABCabc])\b/);
      if (mRate) {
        state.rating = mRate[1].toUpperCase() as "A" | "B" | "C";
      }
    }
    return state;
  }

  public writeCheckin(state: CheckinState): string {
    const target = this.ensureDailyFile(state.day);
    const mBox = state.mainOutputDone ? "x" : " ";
    const eBox = state.englishDone ? "x" : " ";
    const body = [
      `- [${mBox}] ${MAIN_OUTPUT_KEY}：${state.mainOutputNote}`.trimEnd(),
      `- [${eBox}] ${ENGLISH_KEY}：${state.englishMode}`.trimEnd(),
      `- ${RATING_KEY}：${state.rating}`.trimEnd(),
    ].join("\n");
    this.upsertSection(target.rel, CHECKIN_HEADING, body, true);
    return target.rel;
  }

  public applyCheckinAction(action: CheckinAction, day: string): { state: CheckinState; relPath: string } {
    const state = this.parseCheckin(day);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (action === "toggle_main") state.mainOutputDone = !state.mainOutputDone;
    else if (action === "main_done") state.mainOutputDone = true;
    else if (action === "english_std") {
      state.englishDone = true;
      state.englishMode = weekday === 2 || weekday === 4 ? "Cambly" : "精听";
    } else if (action === "english_mvh") {
      state.englishDone = true;
      state.englishMode = "MVH";
    } else if (action === "english_skip") {
      state.englishDone = false;
      state.englishMode = "跳过";
    } else if (action === "rate_A" || action === "rate_B" || action === "rate_C") {
      state.rating = action.slice(5) as "A" | "B" | "C";
    }
    const relPath = this.writeCheckin(state);
    return { state, relPath };
  }

  public ingestCheckinText(rawText: string, day: string): { state: CheckinState; relPath: string } {
    const text = rawText.trim();
    const lower = text.toLowerCase();
    const state = this.parseCheckin(day);

    if (/(未完成|没完成|没做完|跳过主产出|main skip)/i.test(text)) state.mainOutputDone = false;
    else if (/(完成|交付|搞定|\bdone\b|main ok)/i.test(text)) state.mainOutputDone = true;

    if (lower.includes("cambly")) {
      state.englishDone = true;
      state.englishMode = "Cambly";
    } else if (/(mvh|10分钟|快速模式)/i.test(text)) {
      state.englishDone = true;
      state.englishMode = "MVH";
    } else if (/(精听|听力|英语完成|口语)/.test(text)) {
      state.englishDone = true;
      state.englishMode = "精听";
    } else if (/(英语跳过|没练英语|跳过英语)/.test(text)) {
      state.englishDone = false;
      state.englishMode = "跳过";
    }

    const mRate = text.match(/(?:评级\s*[：:]?\s*|\b)([ABCabc])(?:\b|级)/);
    if (mRate) state.rating = mRate[1].toUpperCase() as "A" | "B" | "C";

    const mMain = text.match(/(?:main\s*output|主产出|交付)[：:]\s*([^；;\n]+)/i);
    if (mMain) state.mainOutputNote = mMain[1].trim();

    const relPath = this.writeCheckin(state);
    this.appendBulletToSection(relPath, REVIEW_HEADING, text);
    return { state, relPath };
  }

  public writeWeeklyReport(day: string, content: string): string {
    const relPath = `memory/${isoWeekId(day)}.md`;
    const target = this.assertAutoWritable(relPath);
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    fs.writeFileSync(target.abs, `${content.trimEnd()}\n`, "utf8");
    return target.rel;
  }

  // ---------- Decisions Ledger (`decisions/YYYY-MM-DD-<slug>.md`) ----------

  public listDecisions(today: string): Decision[] {
    const dirAbs = path.join(this.root, "decisions");
    if (!fs.existsSync(dirAbs)) return [];
    const items: Decision[] = [];
    for (const file of fs.readdirSync(dirAbs).sort().reverse()) {
      if (!file.endsWith(".md")) continue;
      const rel = `decisions/${file}`;
      const text = this.readFileSafe(rel);
      const parsed = this.parseDecisionMarkdown(file.replace(/\.md$/, ""), rel, text, today);
      if (parsed) items.push(parsed);
    }
    return items;
  }

  public createDecision(req: CreateDecisionRequest, today: string): Decision {
    const id = `${today}-${slugify(req.title)}`;
    const reviewAt = addDaysISO(today, req.reviewInDays);
    const rel = `decisions/${id}.md`;
    const target = this.assertAutoWritable(rel);
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });

    const md = [
      "---",
      `id: ${id}`,
      `created_at: ${today}`,
      `review_at: ${reviewAt}`,
      `status: open`,
      "---",
      "",
      `# ${req.title}`,
      "",
      "## 论点（Thesis）",
      "",
      req.thesis.trim(),
      "",
      "## 预期结果（Expected Outcome）",
      "",
      req.expectedOutcome.trim(),
      "",
      "## 核心风险（Key Risk）",
      "",
      req.keyRisk.trim(),
      "",
    ].join("\n");
    fs.writeFileSync(target.abs, md, "utf8");
    return {
      id,
      path: rel,
      createdAt: today,
      reviewAt,
      title: req.title,
      thesis: req.thesis.trim(),
      expectedOutcome: req.expectedOutcome.trim(),
      keyRisk: req.keyRisk.trim(),
      status: "open",
      isDue: reviewAt <= today,
    };
  }

  public reviewDecision(id: string, req: ReviewDecisionRequest, today: string): Decision {
    const rel = `decisions/${id}.md`;
    const target = this.assertAutoWritable(rel);
    if (!fs.existsSync(target.abs)) throw new Error(`Decision not found: ${id}`);
    const existing = fs.readFileSync(target.abs, "utf8").replace(/^status:\s*open$/m, "status: reviewed");
    const reviewSection = [
      `## 校准复盘（${today}）`,
      "",
      `- **实际结果（Outcome）**：${req.outcome.trim()}`,
      `- **认知升级（Lesson）**：${req.lesson.trim()}`,
    ].join("\n");
    fs.writeFileSync(target.abs, `${existing.trimEnd()}\n\n${reviewSection}\n`, "utf8");
    const updated = this.parseDecisionMarkdown(id, rel, fs.readFileSync(target.abs, "utf8"), today);
    if (!updated) throw new Error(`Failed to re-parse reviewed decision: ${id}`);
    return updated;
  }

  private parseDecisionMarkdown(id: string, rel: string, text: string, today: string): Decision | null {
    const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
    if (!fmMatch) return null;
    const fm: Record<string, string> = {};
    for (const line of fmMatch[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) fm[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const createdAt = fm["created_at"];
    const reviewAt = fm["review_at"];
    if (!createdAt || !reviewAt) return null;
    const titleMatch = text.match(/^#\s+(.+)$/m);
    const status = fm["status"] === "reviewed" ? "reviewed" : "open";
    const outcomeMatch = text.match(/\*\*实际结果（Outcome）\*\*[：:]\s*(.+)/);
    const lessonMatch = text.match(/\*\*认知升级（Lesson）\*\*[：:]\s*(.+)/);
    return {
      id: fm["id"] || id,
      path: rel,
      createdAt,
      reviewAt,
      title: titleMatch ? titleMatch[1].trim() : id,
      thesis: this.extractSection(text, "## 论点（Thesis）"),
      expectedOutcome: this.extractSection(text, "## 预期结果（Expected Outcome）"),
      keyRisk: this.extractSection(text, "## 核心风险（Key Risk）"),
      status,
      outcome: outcomeMatch?.[1]?.trim(),
      lesson: lessonMatch?.[1]?.trim(),
      isDue: status === "open" && reviewAt <= today,
    };
  }

  // ---------- Personal Experiments (`experiments/<slug>.md`) ----------

  public listExperiments(): Experiment[] {
    const dirAbs = path.join(this.root, "experiments");
    if (!fs.existsSync(dirAbs)) return [];
    const out: Experiment[] = [];
    for (const file of fs.readdirSync(dirAbs).sort().reverse()) {
      if (!file.endsWith(".md")) continue;
      const rel = `experiments/${file}`;
      const text = this.readFileSafe(rel);
      const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
      if (!fmMatch) continue;
      const fm: Record<string, string> = {};
      for (const line of fmMatch[1].split("\n")) {
        const idx = line.indexOf(":");
        if (idx > 0) fm[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
      if (!fm["start_date"] || !fm["end_date"]) continue;
      const titleMatch = text.match(/^#\s+(.+)$/m);
      const evidenceSection = this.extractSection(text, "## 实验证据");
      const evidenceCount = evidenceSection
        ? evidenceSection.split(/\r?\n/).filter((l) => l.trim().startsWith("- ")).length
        : 0;
      const status = (["active", "kept", "killed", "mutated"].includes(fm["status"] ?? "")
        ? fm["status"]
        : "active") as Experiment["status"];
      out.push({
        id: fm["id"] || file.replace(/\.md$/, ""),
        path: rel,
        title: titleMatch ? titleMatch[1].trim() : file,
        hypothesis: this.extractSection(text, "## 假设（Hypothesis）"),
        metric: fm["metric"] || this.extractSection(text, "## 衡量指标（Metric）"),
        startDate: fm["start_date"],
        endDate: fm["end_date"],
        status,
        evidenceCount,
      });
    }
    return out;
  }

  public createExperiment(req: CreateExperimentRequest, today: string): Experiment {
    const id = `${today}-${slugify(req.title)}`;
    const endDate = addDaysISO(today, req.durationDays);
    const rel = `experiments/${id}.md`;
    const target = this.assertAutoWritable(rel);
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    const md = [
      "---",
      `id: ${id}`,
      `start_date: ${today}`,
      `end_date: ${endDate}`,
      `status: active`,
      `metric: ${req.metric.replace(/\n/g, " ")}`,
      "---",
      "",
      `# ${req.title}`,
      "",
      "## 假设（Hypothesis）",
      "",
      req.hypothesis.trim(),
      "",
      "## 衡量指标（Metric）",
      "",
      req.metric.trim(),
      "",
      "## 实验证据",
      "",
    ].join("\n");
    fs.writeFileSync(target.abs, md, "utf8");
    return {
      id,
      path: rel,
      title: req.title,
      hypothesis: req.hypothesis.trim(),
      metric: req.metric.trim(),
      startDate: today,
      endDate,
      status: "active",
      evidenceCount: 0,
    };
  }

  // ---------- Approved Patch Application + Explicit-Path Git Commit ----------

  public applyApprovedPatch(relPath: string, proposedContent: string, commitMessage: string): string | null {
    const { abs, rel } = this.assertApprovableTarget(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, proposedContent.endsWith("\n") ? proposedContent : `${proposedContent}\n`, "utf8");
    return this.commitExplicitPaths([rel], commitMessage);
  }

  public commitExplicitPaths(relPaths: string[], commitMessage: string): string | null {
    if (!fs.existsSync(path.join(this.root, ".git")) || relPaths.length === 0) return null;
    try {
      execFileSync("git", ["-C", this.root, "add", "--", ...relPaths], { stdio: "pipe" });
      const status = execFileSync("git", ["-C", this.root, "diff", "--cached", "--name-only"], {
        encoding: "utf8",
      }).trim();
      if (!status) return null;
      execFileSync("git", ["-C", this.root, "commit", "-m", commitMessage], { stdio: "pipe" });
      return execFileSync("git", ["-C", this.root, "rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
      }).trim();
    } catch {
      return null;
    }
  }

  public getIdentityTimeline(limit = 12): IdentityCommit[] {
    if (!fs.existsSync(path.join(this.root, ".git"))) return [];
    try {
      const raw = execFileSync(
        "git",
        [
          "-C",
          this.root,
          "log",
          `-${limit}`,
          "--name-only",
          "--pretty=format:COMMIT|%h|%ad|%s",
          "--date=short",
          "--",
          "profile",
          "okr",
          "habits",
        ],
        { encoding: "utf8" },
      );
      const commits: IdentityCommit[] = [];
      let current: IdentityCommit | null = null;
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("COMMIT|")) {
          if (current) commits.push(current);
          const [, sha, date, subject] = line.split("|");
          current = { sha: sha ?? "", date: date ?? "", subject: subject ?? "", files: [] };
        } else if (current && line.trim()) {
          current.files.push(line.trim());
        }
      }
      if (current) commits.push(current);
      return commits;
    } catch {
      return [];
    }
  }
}
