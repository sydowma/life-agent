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

export interface StreamMessageHandlers {
  onStatus?: (status: { phase: string; label: string }) => void;
  onItem?: (item: TurnItem) => void;
  onDelta?: (delta: string) => void;
  onDeltaReset?: () => void;
  onDone?: (payload: { userItem: TurnItem; assistantItem: TurnItem; provider?: string; model?: string }) => void;
}

export const api = {
  health: () =>
    req<{ ok: boolean; provider: string; vaultPath: string; vaultName?: string; permissionMode?: string }>("/v1/health"),
  vaultFiles: () => req<{ files: Array<{ path: string; source: string; size: number }> }>("/v1/vault/files"),
  vaultFile: (relPath: string) =>
    req<{ path: string; content: string }>(`/v1/vault/file?path=${encodeURIComponent(relPath)}`),
  openInObsidian: (relPath: string) =>
    req<{ ok: boolean; path: string; uri: string }>("/v1/vault/open-obsidian", {
      method: "POST",
      body: JSON.stringify({ path: relPath }),
    }),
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
  streamMessage: async (
    id: string,
    text: string,
    speed: "fast" | "deep",
    handlers: StreamMessageHandlers,
    signal?: AbortSignal,
  ): Promise<void> => {
    const res = await fetch(`/v1/threads/${id}/messages/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        text,
        speed,
        clientRequestId: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    if (!res.body) {
      throw new Error("Server did not return a readable SSE stream");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";
    let dataLines: string[] = [];

    const dispatch = () => {
      if (dataLines.length === 0) {
        currentEvent = "message";
        return;
      }
      const raw = dataLines.join("\n");
      dataLines = [];
      const evName = currentEvent;
      currentEvent = "message";

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (evName === "status") {
        handlers.onStatus?.(parsed as { phase: string; label: string });
      } else if (evName === "item") {
        handlers.onItem?.(parsed as TurnItem);
      } else if (evName === "delta") {
        const d = (parsed as { delta?: string }).delta;
        if (d) handlers.onDelta?.(d);
      } else if (evName === "delta_reset") {
        handlers.onDeltaReset?.();
      } else if (evName === "done") {
        handlers.onDone?.(
          parsed as { userItem: TurnItem; assistantItem: TurnItem; provider?: string; model?: string },
        );
      } else if (evName === "error") {
        throw new Error((parsed as { error?: string }).error || "Stream failed");
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (line === "") {
            dispatch();
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
          idx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const rawLine of buffer.split(/\r?\n/)) {
          if (rawLine.startsWith("event:")) currentEvent = rawLine.slice(6).trim();
          else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      dispatch();
    } finally {
      reader.releaseLock();
    }
  },
  resolveApproval: (id: string, decision: "approve" | "reject") =>
    req<{ approval: DiffApproval }>(`/v1/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  resolveAction: (id: string, decision: "approve" | "reject") =>
    req<{ action: Record<string, unknown> }>(`/v1/actions/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  revertCheckpoint: (id: string) =>
    req<{ ok: boolean; restored: string[] }>(`/v1/checkpoints/${id}/revert`, {
      method: "POST",
    }),
  createPairing: () =>
    req<{ code: string; serverUrl: string; pairingUri: string; expiresAt: string }>("/v1/pairing/create", {
      method: "POST",
    }),
};

export function connectEventStream(onEvent: (ev: ServerEvent) => void): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let retryMs = 1000;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${window.location.host}/v1/stream`);
    ws.onopen = () => {
      retryMs = 1000;
    };
    ws.onmessage = (msg) => {
      try {
        onEvent(JSON.parse(String(msg.data)) as ServerEvent);
      } catch {
        // ignore malformed frames
      }
    };
    ws.onclose = () => {
      if (closed) return;
      timer = setTimeout(() => {
        retryMs = Math.min(15000, retryMs * 2);
        connect();
      }, retryMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
