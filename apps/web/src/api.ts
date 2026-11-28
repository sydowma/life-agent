import type {
  CheckinAction,
  CheckinState,
  CreateDecisionRequest,
  Decision,
  DiffApproval,
  EvidenceCitation,
  Experiment,
  MirrorDashboard,
  ServerEvent,
  Thread,
  TurnItem,
} from "@life-agent/protocol";

const API_BASE = "";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${url}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as T;
}

export const api = {
  health: () => req<{ ok: boolean; provider: string; vaultPath: string }>("/v1/health"),
  dashboard: () => req<MirrorDashboard>("/v1/mirror/dashboard"),
  threads: () => req<{ threads: Thread[] }>("/v1/threads"),
  threadItems: (id: string) => req<{ thread: Thread; items: TurnItem[] }>(`/v1/threads/${id}/items`),
  sendMessage: (id: string, text: string, speed: "fast" | "deep") =>
    req<{ userItem: TurnItem; assistantItem: TurnItem }>(`/v1/threads/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, speed, clientRequestId: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }),
    }),
  checkinAction: (action: CheckinAction) =>
    req<{ checkin: CheckinState; path: string }>("/v1/checkin", {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  checkinText: (text: string) =>
    req<{ checkin: CheckinState; path: string }>("/v1/checkin", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  decisions: () => req<{ decisions: Decision[] }>("/v1/decisions"),
  createDecision: (payload: CreateDecisionRequest) =>
    req<{ decision: Decision; coachChallenge: string | null }>("/v1/decisions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  reviewDecision: (id: string, outcome: string, lesson: string, proposePrincipleUpgrade: boolean) =>
    req<{ decision: Decision; approval: DiffApproval | null }>(`/v1/decisions/${id}/review`, {
      method: "POST",
      body: JSON.stringify({ outcome, lesson, proposePrincipleUpgrade }),
    }),
  experiments: () => req<{ experiments: Experiment[] }>("/v1/experiments"),
  approvals: () => req<{ approvals: DiffApproval[] }>("/v1/approvals"),
  resolveApproval: (id: string, decision: "approve" | "reject") =>
    req<{ approval: DiffApproval }>(`/v1/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  vaultFiles: () => req<{ files: Array<{ path: string; source: string; size: number }> }>("/v1/vault/files"),
  vaultFile: (filePath: string) =>
    req<{ path: string; content: string }>(`/v1/vault/file?path=${encodeURIComponent(filePath)}`),
  kbSearch: (q: string) => req<{ query: string; citations: EvidenceCitation[] }>(`/v1/kb/search?q=${encodeURIComponent(q)}`),
  createPairing: () =>
    req<{ code: string; serverUrl: string; pairingUri: string; expiresAt: string }>("/v1/pairing/create", {
      method: "POST",
    }),
  onboardingStatus: () =>
    req<{ needsOnboarding: boolean; missingFiles: string[]; vaultPath: string }>("/v1/onboarding/status"),
  onboardingBootstrap: (payload: {
    topValues: string[];
    threeYearVision: string;
    antiIdentity: string;
    quarterlyObjectives: string[];
    dailyHabits: string[];
    coachStyle: "direct_sharp" | "calm_analytical" | "tough_coach";
  }) =>
    req<{ ok: boolean; written: string[]; commitSha: string | null }>("/v1/onboarding/bootstrap", {
      method: "POST",
      body: JSON.stringify(payload),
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
