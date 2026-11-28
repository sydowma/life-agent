import type {
  CheckinAction,
  CheckinState,
  CreateDecisionRequest,
  Decision,
  DiffApproval,
  MirrorDashboard,
  TurnItem,
} from "@life-agent/protocol";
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
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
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

  dashboard(): Promise<MirrorDashboard> {
    return this.request<MirrorDashboard>("/v1/mirror/dashboard");
  }

  threadItems(threadId: string): Promise<{ items: TurnItem[] }> {
    return this.request<{ items: TurnItem[] }>(`/v1/threads/${threadId}/items`);
  }

  sendMessage(threadId: string, text: string, speed: "fast" | "deep"): Promise<{ assistantItem: TurnItem }> {
    return this.request(`/v1/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, speed, clientRequestId: `mob_msg_${Date.now()}` }),
    });
  }

  async checkinAction(action: CheckinAction): Promise<{ checkin?: CheckinState; queued: boolean }> {
    try {
      const res = await this.request<{ checkin: CheckinState }>("/v1/checkin", {
        method: "POST",
        body: JSON.stringify({ action, clientRequestId: `mob_act_${Date.now()}` }),
      });
      return { checkin: res.checkin, queued: false };
    } catch {
      await this.queue.enqueue("/v1/checkin", { action });
      return { queued: true };
    }
  }

  async checkinText(text: string): Promise<{ checkin?: CheckinState; queued: boolean }> {
    try {
      const res = await this.request<{ checkin: CheckinState }>("/v1/checkin", {
        method: "POST",
        body: JSON.stringify({ text, clientRequestId: `mob_txt_${Date.now()}` }),
      });
      return { checkin: res.checkin, queued: false };
    } catch {
      await this.queue.enqueue("/v1/checkin", { text });
      return { queued: true };
    }
  }

  decisions(): Promise<{ decisions: Decision[] }> {
    return this.request("/v1/decisions");
  }

  async createDecision(payload: CreateDecisionRequest): Promise<{ decision?: Decision; queued: boolean }> {
    try {
      const res = await this.request<{ decision: Decision }>("/v1/decisions", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      return { decision: res.decision, queued: false };
    } catch {
      await this.queue.enqueue("/v1/decisions", payload as unknown as Record<string, unknown>);
      return { queued: true };
    }
  }

  approvals(): Promise<{ approvals: DiffApproval[] }> {
    return this.request("/v1/approvals");
  }

  resolveApproval(id: string, decision: "approve" | "reject"): Promise<{ approval: DiffApproval }> {
    return this.request(`/v1/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    });
  }

  flushOfflineQueue(): Promise<{ sent: number; remaining: number }> {
    return this.queue.flush(async (item) => {
      await this.request(item.endpoint, {
        method: "POST",
        body: JSON.stringify(item.payload),
      });
    });
  }
}
