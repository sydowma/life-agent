import type { DiffApproval, ServerEvent, Thread, TurnItem } from "@life-agent/protocol";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

export const api = {
  health: () => req<{ ok: boolean; provider: string; vaultPath: string }>("/v1/health"),
  threads: () => req<{ threads: Thread[] }>("/v1/threads"),
  createThread: (title: string) =>
    req<{ thread: Thread }>("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ kind: "chat", title }),
    }),
  renameThread: (id: string, title: string) =>
    req<{ thread: Thread }>(`/v1/threads/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  deleteThread: (id: string) =>
    req<{ ok: boolean }>(`/v1/threads/${id}`, {
      method: "DELETE",
    }),
  threadItems: (id: string) => req<{ thread: Thread; items: TurnItem[] }>(`/v1/threads/${id}/items`),
  sendMessage: (id: string, text: string, speed: "fast" | "deep") =>
    req<{ userItem: TurnItem; assistantItem: TurnItem }>(`/v1/threads/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text,
        speed,
        clientRequestId: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      }),
    }),
  resolveApproval: (id: string, decision: "approve" | "reject") =>
    req<{ approval: DiffApproval }>(`/v1/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  createPairing: () =>
    req<{ code: string; serverUrl: string; pairingUri: string; expiresAt: string }>("/v1/pairing/create", {
      method: "POST",
    }),
};

export function connectEventStream(onEvent: (ev: ServerEvent) => void): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${window.location.host}/v1/stream`);
  ws.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(String(msg.data)) as ServerEvent);
    } catch {
      // ignore malformed frames
    }
  };
  return () => ws.close();
}
