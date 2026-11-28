/**
 * Thin Telegram Adapter Plugin for Life Agent Server.
 * Zero business logic here — forwards check-ins and Pocket Coach messages to apps/server HTTP API.
 */

const SERVER_URL = (process.env.LIFE_AGENT_SERVER_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const AUTH_TOKEN = process.env.LIFE_AGENT_AUTH_TOKEN?.trim() || "";
const BOT_TOKEN = process.env.LIFE_AGENT_TELEGRAM_TOKEN?.trim() || "";
const ALLOWED_CHAT_ID = process.env.LIFE_AGENT_TELEGRAM_CHAT_ID?.trim() || "";

if (!BOT_TOKEN || !ALLOWED_CHAT_ID) {
  console.error("Set LIFE_AGENT_TELEGRAM_TOKEN and LIFE_AGENT_TELEGRAM_CHAT_ID to start the Telegram adapter.");
  process.exit(1);
}

const tgBase = `https://api.telegram.org/bot${BOT_TOKEN}`;

async function tgCall<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${tgBase}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description ?? "unknown"}`);
  return data.result;
}

async function serverCall<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (AUTH_TOKEN) headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  const res = await fetch(`${SERVER_URL}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) } });
  if (!res.ok) throw new Error(`Server ${path} failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as T;
}

async function handleText(text: string): Promise<string> {
  if (text === "/status") {
    const d = await serverCall<{
      date: string;
      weekday: string;
      habits: { mainOutputDoneDays: number; mainOutputStreak: number; englishDoneDays: number; englishStreak: number };
      anomalies: Array<{ message: string }>;
    }>("/v1/mirror/dashboard");
    const lines = [
      `📊 ${d.date} ${d.weekday}`,
      `Main Output: ${d.habits.mainOutputDoneDays}/7 (连 ${d.habits.mainOutputStreak} 天)`,
      `英语: ${d.habits.englishDoneDays}/7 (连 ${d.habits.englishStreak} 天)`,
    ];
    if (d.anomalies.length > 0) {
      lines.push("🚨 镜像提醒：");
      for (const a of d.anomalies) lines.push(`- ${a.message}`);
    }
    return lines.join("\n");
  }

  if (text.startsWith("/checkin ") || text.startsWith("打卡 ")) {
    const body = text.split(" ", 2)[1] ? text.slice(text.indexOf(" ") + 1).trim() : "";
    const res = await serverCall<{ checkin: { mainOutputDone: boolean; englishDone: boolean; englishMode: string; rating: string } }>(
      "/v1/checkin",
      { method: "POST", body: JSON.stringify({ text: body }) },
    );
    const c = res.checkin;
    return `已更新打卡：${c.mainOutputDone ? "✅" : "⬜"} Main Output | ${c.englishDone ? "✅" : "⬜"} 英语(${c.englishMode || "-"}) | 评级 ${c.rating || "-"}`;
  }

  const speed = text.startsWith("/deep ") ? "deep" : "fast";
  const prompt = speed === "deep" ? text.slice(6).trim() : text;
  const res = await serverCall<{ assistantItem: { text: string } }>("/v1/threads/thread_chat/messages", {
    method: "POST",
    body: JSON.stringify({ text: prompt, speed }),
  });
  return res.assistantItem.text;
}

async function main(): Promise<void> {
  const me = await tgCall<{ username?: string }>("getMe");
  console.log(`[telegram-adapter] connected as @${me.username} -> ${SERVER_URL}`);
  let offset: number | undefined;
  while (true) {
    try {
      const updates = await tgCall<Array<{ update_id: number; message?: { chat?: { id?: number }; text?: string } }>>(
        "getUpdates",
        { timeout: 25, ...(offset !== undefined ? { offset } : {}) },
      );
      for (const u of updates) {
        offset = u.update_id + 1;
        const chatId = String(u.message?.chat?.id ?? "");
        const text = u.message?.text?.trim();
        if (chatId !== ALLOWED_CHAT_ID || !text) continue;
        try {
          const reply = await handleText(text);
          await tgCall("sendMessage", { chat_id: ALLOWED_CHAT_ID, text: reply.slice(0, 3900) });
        } catch (err) {
          await tgCall("sendMessage", {
            chat_id: ALLOWED_CHAT_ID,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    } catch (err) {
      console.error("[telegram-adapter] poll error:", err);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

void main();
