import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ProviderSpeed = "fast" | "deep";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
}

export interface CompletionRequest {
  systemPrompt: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  speed: ProviderSpeed;
  onDelta?: (delta: string) => void;
}

export interface CompletionResult {
  text: string;
  toolCalls: ToolCall[];
  provider: string;
  model: string;
}

export interface TranscriptionResult {
  text: string;
  provider: string;
}

export interface ProviderAdapter {
  readonly name: string;
  complete(req: CompletionRequest): Promise<CompletionResult>;
  transcribeAudio?(audioBytes: Uint8Array, mimeType?: string): Promise<TranscriptionResult>;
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

export function extractInlineToolCalls(raw: string): { cleanText: string; toolCalls: ToolCall[] } {
  const toolCalls: ToolCall[] = [];
  let idx = 0;
  const cleanText = raw
    .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (_full, body: string) => {
      try {
        const parsed = JSON.parse(body.trim()) as { name?: string; arguments?: Record<string, unknown> };
        if (parsed.name) {
          idx += 1;
          toolCalls.push({
            id: `cli_tc_${idx}`,
            name: parsed.name,
            arguments: parsed.arguments && typeof parsed.arguments === "object" ? parsed.arguments : {},
          });
        }
      } catch {
        // ignore malformed block
      }
      return "";
    })
    .trim();
  return { cleanText, toolCalls };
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
    if (this.claudeBin) return "claude-cli (local)";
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
      "当前未配置在线 LLM Key（且未检测到本地 claude CLI）。请在 `.env` 或 macOS Keychain 配置 `LIFE_AGENT_OPENAI_API_KEY` / `LIFE_AGENT_ANTHROPIC_API_KEY`。";
    req.onDelta?.(fallback);
    return { text: fallback, toolCalls: [], provider: "offline", model: "deterministic" };
  }

  private async callOpenAICompat(req: CompletionRequest, model: string): Promise<CompletionResult> {
    const messages: Array<Record<string, unknown>> = [{ role: "system", content: req.systemPrompt }];
    for (const m of req.messages) {
      if (m.role === "tool") {
        messages.push({ role: "tool", tool_call_id: m.toolCallId ?? "tool_0", content: m.content });
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }

    const body: Record<string, unknown> = {
      model,
      temperature: 0.3,
      messages,
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const res = await fetch(`${this.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.openaiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible request failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const text = (msg?.content ?? "").trim();
    const toolCalls: ToolCall[] = [];
    for (const tc of msg?.tool_calls ?? []) {
      const name = tc.function?.name;
      if (!name) continue;
      let args: Record<string, unknown> = {};
      try {
        args = tc.function?.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      toolCalls.push({ id: tc.id || `oa_${toolCalls.length + 1}`, name, arguments: args });
    }
    if (text && toolCalls.length === 0) req.onDelta?.(text);
    return { text, toolCalls, provider: "openai-compat", model };
  }

  private async callAnthropic(req: CompletionRequest, model: string): Promise<CompletionResult> {
    const messages: Array<Record<string, unknown>> = [];
    for (const m of req.messages) {
      if (m.role === "tool") {
        messages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: m.toolCallId ?? "tool_0", content: m.content }],
        });
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls) {
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        }
        messages.push({ role: "assistant", content: blocks });
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: 1800,
      system: req.systemPrompt,
      messages,
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.anthropicKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Anthropic request failed (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    };
    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of payload.content ?? []) {
      if (block.type === "text" && block.text) textParts.push(block.text);
      if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id || `ant_${toolCalls.length + 1}`,
          name: block.name,
          arguments: block.input ?? {},
        });
      }
    }
    const text = textParts.join("\n").trim();
    if (text && toolCalls.length === 0) req.onDelta?.(text);
    return { text, toolCalls, provider: "anthropic", model };
  }

  private async callClaudeCli(req: CompletionRequest): Promise<CompletionResult> {
    const toolProtocol =
      req.tools && req.tools.length > 0
        ? [
            "",
            "## Available Self-Evolution Tools",
            "When you need to read live data, search the vault, record a check-in, log a decision, or propose a protected identity file edit, output one or more tool call blocks using EXACTLY this XML tag format (valid JSON inside) and nothing else until results come back:",
            '<tool_call>{"name":"tool_name","arguments":{...}}</tool_call>',
            "Only call tools when needed. Once you have the tool results, answer the user directly without extra tool tags.",
            "",
            ...req.tools.map(
              (t) => `- \`${t.name}\`: ${t.description} | schema: ${JSON.stringify(t.parameters)}`,
            ),
          ].join("\n")
        : "";

    const transcript = req.messages
      .map((m) => {
        if (m.role === "user") return `[User]\n${m.content}`;
        if (m.role === "tool") return `[Tool Result: ${m.toolName ?? "tool"}]\n${m.content}`;
        const tcText =
          m.toolCalls && m.toolCalls.length > 0
            ? m.toolCalls
                .map((tc) => `<tool_call>${JSON.stringify({ name: tc.name, arguments: tc.arguments })}</tool_call>`)
                .join("\n")
            : "";
        return `[Assistant]\n${[m.content, tcText].filter(Boolean).join("\n")}`;
      })
      .join("\n\n");

    const prompt = `<system>\n${req.systemPrompt}${toolProtocol}\n</system>\n\n${transcript}\n\n[Assistant]\n`;
    return new Promise((resolve, reject) => {
      const child = spawn(this.claudeBin || "claude", ["-p", prompt, "--output-format", "text"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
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
        const { cleanText, toolCalls } = extractInlineToolCalls(stdout.trim());
        if (cleanText && toolCalls.length === 0) req.onDelta?.(cleanText);
        resolve({ text: cleanText, toolCalls, provider: "claude-cli", model: `claude-${req.speed}` });
      });
    });
  }

  public async transcribeAudio(audioBytes: Uint8Array, mimeType = "audio/m4a"): Promise<TranscriptionResult> {
    if (this.openaiKey) {
      const ext = mimeType.includes("webm") ? "webm" : mimeType.includes("wav") ? "wav" : "m4a";
      const form = new FormData();
      form.append("model", process.env.LIFE_AGENT_WHISPER_MODEL || "whisper-1");
      const copy = new Uint8Array(audioBytes.byteLength);
      copy.set(audioBytes);
      form.append("file", new Blob([copy], { type: mimeType }), `voice.${ext}`);
      const res = await fetch(`${this.openaiBaseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.openaiKey}` },
        body: form,
      });
      if (!res.ok) {
        throw new Error(`Whisper transcription failed (${res.status}): ${await res.text()}`);
      }
      const data = (await res.json()) as { text?: string };
      return { text: (data.text || "").trim(), provider: "openai-whisper" };
    }

    const whisperCli = whichBinary("whisper-cli");
    const whisperModel = process.env.LIFE_AGENT_WHISPER_LOCAL_MODEL?.trim();
    if (whisperCli && whisperModel && fs.existsSync(whisperModel)) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "life-agent-stt-"));
      const audioFile = path.join(tmpDir, "input.wav");
      try {
        fs.writeFileSync(audioFile, audioBytes);
        const out = execFileSync(whisperCli, ["-m", whisperModel, "-f", audioFile, "-nt"], {
          encoding: "utf8",
          timeout: 60000,
        });
        return { text: out.trim(), provider: "local-whisper-cli" };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    throw new Error(
      "No Whisper STT backend configured. Set LIFE_AGENT_OPENAI_API_KEY (for cloud Whisper) or LIFE_AGENT_WHISPER_LOCAL_MODEL + whisper-cli.",
    );
  }
}
