import { execFileSync, spawn } from "node:child_process";

export type ProviderSpeed = "fast" | "deep";

export interface CompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  speed: ProviderSpeed;
  onDelta?: (delta: string) => void;
}

export interface CompletionResult {
  text: string;
  provider: string;
  model: string;
}

export interface ProviderAdapter {
  readonly name: string;
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

function readKeychainSecret(account: string, service = "personal-ops-kb"): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("security", ["find-generic-password", "-s", service, "-a", account, "-w"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function resolveSecret(envKey: string, keychainAccount?: string): string | null {
  const envVal = process.env[envKey]?.trim();
  if (envVal) return envVal;
  return keychainAccount ? readKeychainSecret(keychainAccount) : null;
}

function whichBinary(name: string): string | null {
  try {
    return execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export class TwoSpeedProviderRouter implements ProviderAdapter {
  public readonly name = "two-speed-router";
  private readonly openaiKey: string | null;
  private readonly openaiBaseUrl: string;
  private readonly openaiFastModel: string;
  private readonly openaiDeepModel: string;
  private readonly anthropicKey: string | null;
  private readonly anthropicFastModel: string;
  private readonly anthropicDeepModel: string;
  private readonly claudeBin: string | null;

  constructor() {
    this.openaiKey = resolveSecret("LIFE_AGENT_OPENAI_API_KEY", "life-agent-openai-key");
    this.openaiBaseUrl = (process.env.LIFE_AGENT_OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    this.openaiFastModel = process.env.LIFE_AGENT_FAST_MODEL || "gpt-4o-mini";
    this.openaiDeepModel = process.env.LIFE_AGENT_DEEP_MODEL || "gpt-4o";

    this.anthropicKey = resolveSecret("LIFE_AGENT_ANTHROPIC_API_KEY", "life-agent-anthropic-key");
    this.anthropicFastModel = process.env.LIFE_AGENT_ANTHROPIC_FAST_MODEL || "claude-3-5-haiku-latest";
    this.anthropicDeepModel = process.env.LIFE_AGENT_ANTHROPIC_DEEP_MODEL || "claude-sonnet-4-5";

    this.claudeBin = whichBinary("claude");
  }

  public activeBackendSummary(): string {
    if (this.openaiKey) return `openai-compat (${this.openaiFastModel} / ${this.openaiDeepModel})`;
    if (this.anthropicKey) return `anthropic (${this.anthropicFastModel} / ${this.anthropicDeepModel})`;
    if (this.claudeBin) return "claude-cli (local fallback)";
    return "offline-deterministic";
  }

  public async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (this.openaiKey) {
      const model = req.speed === "deep" ? this.openaiDeepModel : this.openaiFastModel;
      return this.callOpenAICompat(req, model);
    }
    if (this.anthropicKey) {
      const model = req.speed === "deep" ? this.anthropicDeepModel : this.anthropicFastModel;
      return this.callAnthropic(req, model);
    }
    if (this.claudeBin) {
      return this.callClaudeCli(req);
    }
    const fallback =
      "当前未配置在线 LLM Key（且未检测到本地 claude CLI），已按确定性模式运行。请在 .env 或 macOS Keychain 配置 LIFE_AGENT_OPENAI_API_KEY / LIFE_AGENT_ANTHROPIC_API_KEY。";
    req.onDelta?.(fallback);
    return { text: fallback, provider: "offline", model: "deterministic" };
  }

  private async callOpenAICompat(req: CompletionRequest, model: string): Promise<CompletionResult> {
    const res = await fetch(`${this.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.openaiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        stream: true,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userPrompt },
        ],
      }),
    });
    if (!res.ok || !res.body) {
      throw new Error(`OpenAI-compatible request failed (${res.status}): ${await res.text()}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
          const delta = parsed.choices?.[0]?.delta?.content ?? "";
          if (delta) {
            full += delta;
            req.onDelta?.(delta);
          }
        } catch {
          // ignore keepalive chunks
        }
      }
    }
    return { text: full.trim(), provider: "openai-compat", model };
  }

  private async callAnthropic(req: CompletionRequest, model: string): Promise<CompletionResult> {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.anthropicKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1600,
        system: req.systemPrompt,
        messages: [{ role: "user", content: req.userPrompt }],
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic request failed (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = (payload.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n")
      .trim();
    if (text) req.onDelta?.(text);
    return { text, provider: "anthropic", model };
  }

  private async callClaudeCli(req: CompletionRequest): Promise<CompletionResult> {
    const prompt = `<system>\n${req.systemPrompt}\n</system>\n\n${req.userPrompt}`;
    return new Promise((resolve, reject) => {
      const child = spawn(this.claudeBin || "claude", ["-p", prompt, "--output-format", "text"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        const s = chunk.toString("utf8");
        stdout += s;
        req.onDelta?.(s);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`claude CLI exited ${code}: ${stderr.trim()}`));
          return;
        }
        resolve({ text: stdout.trim(), provider: "claude-cli", model: `claude-${req.speed}` });
      });
    });
  }
}
