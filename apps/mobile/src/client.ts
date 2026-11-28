import type { DiffApproval, Thread, TurnItem } from "@life-agent/protocol";
import { MemoryQueueStorage, OfflineMutationQueue } from "./offlineQueue";

export interface ConnectionConfig {
  serverUrl: string;
  token: string;
}

export class MobileAgentClient {
  public readonly queue = new OfflineMutationQueue(new MemoryQueueStorage());

  constructor(public config: ConnectionConfig) {}

  private headers(): Record<string, string> {
    const base: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.token) base.Authorization = `Bearer ${this.config.token}`;
    return base;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const base = this.config.serverUrl.replace(/\/$/, "");
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init?.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  async pairWithCode(serverUrl: string, code: string, deviceName = "iPhone"): Promise<ConnectionConfig> {
    const cleanUrl = serverUrl.replace(/\/$/, "");
    const res = await fetch(`${cleanUrl}/v1/pairing/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName }),
    });
    if (!res.ok) throw new Error(`Pairing failed (${res.status})`);
    const data = (await res.json()) as { token: string };
    this.config = { serverUrl: cleanUrl, token: data.token };
    return this.config;
  }

  threads(): Promise<{ threads: Thread[] }> {
    return this.request("/v1/threads");
  }

  createThread(title: string): Promise<{ thread: Thread }> {
    return this.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ kind: "chat", title }),
    });
  }

  deleteThread(id: string): Promise<{ ok: boolean }> {
    return this.request(`/v1/threads/${id}`, { method: "DELETE" });
  }

  threadItems(threadId: string): Promise<{ items: TurnItem[] }> {
    return this.request(`/v1/threads/${threadId}/items`);
  }

  sendMessage(threadId: string, text: string, speed: "fast" | "deep"): Promise<{ assistantItem: TurnItem }> {
    return this.request(`/v1/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, speed, clientRequestId: `mob_msg_${Date.now()}` }),
    });
  }

  resolveApproval(id: string, decision: "approve" | "reject"): Promise<{ approval: DiffApproval }> {
    return this.request(`/v1/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    });
  }
}
