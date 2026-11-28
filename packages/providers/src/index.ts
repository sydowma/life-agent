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
  signal?: AbortSignal;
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

function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}

async function consumeSseLines(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string | null, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | null = null;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length > 0) {
      onEvent(currentEvent, dataLines.join("\n"));
      dataLines = [];
    }
    currentEvent = null;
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
          flush();
        } else if (line.startsWith(":")) {
          // SSE keepalive comment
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
      for (const raw of buffer.split(/\r?\n/)) {
        if (raw.startsWith("data:")) dataLines.push(raw.slice(5).trimStart());
      }
    }
    flush();
  } finally {
    reader.releaseLock();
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
  private readonly forcedProvider: string | null;

  private readonly openaiKey: string | null;
  private readonly openaiBaseUrl: string;
  private readonly openaiFastModel: string;
  private readonly openaiDeepModel: string;
  private readonly hasOpenAiEndpoint: boolean;

  private readonly geminiKey: string | null;
  private readonly geminiBaseUrl: string;
  private readonly geminiFastModel: string;
  private readonly geminiDeepModel: string;
  private readonly hasGeminiEndpoint: boolean;

  private readonly anthropicKey: string | null;
  private readonly anthropicFastModel: string;
  private readonly anthropicDeepModel: string;

  private readonly geminiBin: string | null;
  private readonly claudeBin: string | null;

  constructor() {
    this.forcedProvider = process.env.LIFE_AGENT_PROVIDER?.trim().toLowerCase() || null;

    const explicitOpenAiBase = process.env.LIFE_AGENT_OPENAI_BASE_URL?.trim() || "";
    this.openaiKey = resolveSecret("LIFE_AGENT_OPENAI_API_KEY", "life-agent-openai-key");
    this.openaiBaseUrl = (explicitOpenAiBase || "https://api.openai.com/v1").replace(/\/$/, "");
    this.openaiFastModel = process.env.LIFE_AGENT_FAST_MODEL || "gemini-2.5-flash";
    this.openaiDeepModel = process.env.LIFE_AGENT_DEEP_MODEL || "gemini-2.5-pro";
    // Allow local OpenAI-compatible proxies (e.g. Antigravity Tool / Ollama) even without an explicit API key
    this.hasOpenAiEndpoint = Boolean(this.openaiKey || (explicitOpenAiBase && isLoopbackUrl(explicitOpenAiBase)));

    const explicitGeminiBase = process.env.LIFE_AGENT_GEMINI_BASE_URL?.trim() || "";
    this.geminiKey = resolveSecret("LIFE_AGENT_GEMINI_API_KEY", "life-agent-gemini-key") || process.env.GEMINI_API_KEY?.trim() || null;
    this.geminiBaseUrl = (explicitGeminiBase || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    this.geminiFastModel = process.env.LIFE_AGENT_GEMINI_FAST_MODEL || "gemini-2.5-flash";
    this.geminiDeepModel = process.env.LIFE_AGENT_GEMINI_DEEP_MODEL || "gemini-2.5-pro";
    this.hasGeminiEndpoint = Boolean(this.geminiKey || (explicitGeminiBase && isLoopbackUrl(explicitGeminiBase)));

    this.anthropicKey = resolveSecret("LIFE_AGENT_ANTHROPIC_API_KEY", "life-agent-anthropic-key");
    this.anthropicFastModel = process.env.LIFE_AGENT_ANTHROPIC_FAST_MODEL || "claude-3-5-haiku-latest";
    this.anthropicDeepModel = process.env.LIFE_AGENT_ANTHROPIC_DEEP_MODEL || "claude-sonnet-4-5";

    this.geminiBin = whichBinary("gemini");
    this.claudeBin = whichBinary("claude");
  }

  private resolveBackend(): "openai" | "gemini" | "anthropic" | "gemini-cli" | "claude-cli" | "offline" {
    if (this.forcedProvider === "openai" && this.hasOpenAiEndpoint) return "openai";
    if (this.forcedProvider === "gemini" && this.hasGeminiEndpoint) return "gemini";
    if (this.forcedProvider === "anthropic" && this.anthropicKey) return "anthropic";
    if (this.forcedProvider === "gemini-cli" && this.geminiBin) return "gemini-cli";
    if (this.forcedProvider === "claude-cli" && this.claudeBin) return "claude-cli";

    if (this.hasOpenAiEndpoint) return "openai";
    if (this.hasGeminiEndpoint) return "gemini";
    if (this.anthropicKey) return "anthropic";
    if (this.geminiBin) return "gemini-cli";
    if (this.claudeBin) return "claude-cli";
    return "offline";
  }

  public activeBackendSummary(): string {
    const backend = this.resolveBackend();
    if (backend === "openai") return `openai-compat (${this.openaiFastModel} / ${this.openaiDeepModel})`;
    if (backend === "gemini") return `gemini-api (${this.geminiFastModel} / ${this.geminiDeepModel})`;
    if (backend === "anthropic") return `anthropic (${this.anthropicFastModel} / ${this.anthropicDeepModel})`;
    if (backend === "gemini-cli") return "gemini-cli (local)";
    if (backend === "claude-cli") return "claude-cli (local)";
    return "offline-deterministic";
  }

  public async complete(req: CompletionRequest): Promise<CompletionResult> {
    const backend = this.resolveBackend();
    if (backend === "openai") {
      const model = req.speed === "deep" ? this.openaiDeepModel : this.openaiFastModel;
      return this.callOpenAICompat(req, model);
    }
    if (backend === "gemini") {
      const model = req.speed === "deep" ? this.geminiDeepModel : this.geminiFastModel;
      return this.callGeminiApi(req, model);
    }
    if (backend === "anthropic") {
      const model = req.speed === "deep" ? this.anthropicDeepModel : this.anthropicFastModel;
      return this.callAnthropic(req, model);
    }
    if (backend === "gemini-cli") {
      return this.callCliToolLoop(this.geminiBin || "gemini", "gemini-cli", req);
    }
    if (backend === "claude-cli") {
      return this.callCliToolLoop(this.claudeBin || "claude", "claude-cli", req);
    }
    const fallback =
      "当前未配置在线 LLM API（也未检测到本地 gemini / claude CLI）。请在 `.env` 配置 `LIFE_AGENT_OPENAI_BASE_URL`（如本地 Antigravity Tool API）或 `LIFE_AGENT_GEMINI_API_KEY`。";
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

    const wantStream = Boolean(req.onDelta);
    const body: Record<string, unknown> = {
      model,
      temperature: 0.3,
      messages,
      ...(wantStream ? { stream: true } : {}),
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.openaiKey) headers.Authorization = `Bearer ${this.openaiKey}`;
    else if (isLoopbackUrl(this.openaiBaseUrl)) headers.Authorization = "Bearer local";

    const res = await fetch(`${this.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible request failed (${res.status}): ${await res.text()}`);
    }

    const contentType = res.headers?.get?.("content-type") || "";
    if (wantStream && res.body && contentType.includes("text/event-stream")) {
      let fullText = "";
      const streamedTools = new Map<number, { id: string; name: string; argsRaw: string }>();

      await consumeSseLines(res.body, (_ev, data) => {
        if (!data || data === "[DONE]") return;
        let chunk: {
          choices?: Array<{
            delta?: {
              content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        try {
          chunk = JSON.parse(data);
        } catch {
          return;
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) return;
        if (delta.content) {
          fullText += delta.content;
          req.onDelta?.(delta.content);
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const prev = streamedTools.get(idx) ?? {
              id: tc.id || `oa_${idx + 1}`,
              name: "",
              argsRaw: "",
            };
            if (tc.id) prev.id = tc.id;
            if (tc.function?.name) prev.name += tc.function.name;
            if (tc.function?.arguments) prev.argsRaw += tc.function.arguments;
            streamedTools.set(idx, prev);
          }
        }
      });

      const toolCalls: ToolCall[] = [];
      for (const [, tc] of [...streamedTools.entries()].sort((a, b) => a[0] - b[0])) {
        if (!tc.name) continue;
        let args: Record<string, unknown> = {};
        try {
          args = tc.argsRaw ? (JSON.parse(tc.argsRaw) as Record<string, unknown>) : {};
        } catch {
          args = {};
        }
        toolCalls.push({ id: tc.id, name: tc.name, arguments: args });
      }
      return { text: fullText.trim(), toolCalls, provider: "openai-compat", model };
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

  private async callGeminiApi(req: CompletionRequest, model: string): Promise<CompletionResult> {
    const contents: Array<Record<string, unknown>> = [];
    for (const m of req.messages) {
      if (m.role === "user") {
        contents.push({ role: "user", parts: [{ text: m.content }] });
      } else if (m.role === "tool") {
        let parsedResp: Record<string, unknown>;
        try {
          parsedResp = JSON.parse(m.content) as Record<string, unknown>;
        } catch {
          parsedResp = { result: m.content };
        }
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: m.toolName || "tool",
                response: parsedResp,
              },
            },
          ],
        });
      } else {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
        }
        if (parts.length > 0) contents.push({ role: "model", parts });
      }
    }

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: req.systemPrompt }] },
      contents,
      generationConfig: { temperature: 0.3 },
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const wantStream = Boolean(req.onDelta);
    const params = new URLSearchParams();
    if (this.geminiKey) params.set("key", this.geminiKey);
    if (wantStream) params.set("alt", "sse");
    const qs = params.toString() ? `?${params.toString()}` : "";
    const endpoint = wantStream ? "streamGenerateContent" : "generateContent";
    const url = `${this.geminiBaseUrl}/models/${encodeURIComponent(model)}:${endpoint}${qs}`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.geminiKey) headers["x-goog-api-key"] = this.geminiKey;

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(`Gemini API request failed (${res.status}): ${await res.text()}`);
    }

    const contentType = res.headers?.get?.("content-type") || "";
    if (wantStream && res.body && contentType.includes("text/event-stream")) {
      let fullText = "";
      const toolCalls: ToolCall[] = [];
      await consumeSseLines(res.body, (_ev, data) => {
        if (!data || data === "[DONE]") return;
        let payload: {
          candidates?: Array<{
            content?: {
              parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }>;
            };
          }>;
        };
        try {
          payload = JSON.parse(data);
        } catch {
          return;
        }
        for (const part of payload.candidates?.[0]?.content?.parts ?? []) {
          if (part.text) {
            fullText += part.text;
            req.onDelta?.(part.text);
          }
          if (part.functionCall?.name) {
            toolCalls.push({
              id: `gem_${toolCalls.length + 1}`,
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {},
            });
          }
        }
      });
      return { text: fullText.trim(), toolCalls, provider: "gemini-api", model };
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }>;
        };
      }>;
    };

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const part of payload.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) textParts.push(part.text);
      if (part.functionCall?.name) {
        toolCalls.push({
          id: `gem_${toolCalls.length + 1}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
        });
      }
    }
    const text = textParts.join("\n").trim();
    if (text && toolCalls.length === 0) req.onDelta?.(text);
    return { text, toolCalls, provider: "gemini-api", model };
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

    const wantStream = Boolean(req.onDelta);
    const body: Record<string, unknown> = {
      model,
      max_tokens: 1800,
      system: req.systemPrompt,
      messages,
      ...(wantStream ? { stream: true } : {}),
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
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(`Anthropic request failed (${res.status}): ${await res.text()}`);
    }

    const contentType = res.headers?.get?.("content-type") || "";
    if (wantStream && res.body && contentType.includes("text/event-stream")) {
      let fullText = "";
      const streamedTools = new Map<number, { id: string; name: string; argsRaw: string }>();
      await consumeSseLines(res.body, (_ev, data) => {
        if (!data || data === "[DONE]") return;
        let ev: {
          type?: string;
          index?: number;
          content_block?: { type?: string; id?: string; name?: string };
          delta?: { type?: string; text?: string; partial_json?: string };
        };
        try {
          ev = JSON.parse(data);
        } catch {
          return;
        }
        if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
          streamedTools.set(ev.index ?? 0, {
            id: ev.content_block.id || `ant_${(ev.index ?? 0) + 1}`,
            name: ev.content_block.name || "",
            argsRaw: "",
          });
        } else if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta" && ev.delta.text) {
            fullText += ev.delta.text;
            req.onDelta?.(ev.delta.text);
          } else if (ev.delta?.type === "input_json_delta" && ev.delta.partial_json) {
            const prev = streamedTools.get(ev.index ?? 0);
            if (prev) prev.argsRaw += ev.delta.partial_json;
          }
        }
      });

      const toolCalls: ToolCall[] = [];
      for (const [, tc] of [...streamedTools.entries()].sort((a, b) => a[0] - b[0])) {
        if (!tc.name) continue;
        let args: Record<string, unknown> = {};
        try {
          args = tc.argsRaw ? (JSON.parse(tc.argsRaw) as Record<string, unknown>) : {};
        } catch {
          args = {};
        }
        toolCalls.push({ id: tc.id, name: tc.name, arguments: args });
      }
      return { text: fullText.trim(), toolCalls, provider: "anthropic", model };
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

  private async callCliToolLoop(
    binary: string,
    providerLabel: "gemini-cli" | "claude-cli",
    req: CompletionRequest,
  ): Promise<CompletionResult> {
    const toolProtocol =
      req.tools && req.tools.length > 0
        ? [
            "",
            "## Available Self-Evolution Tools",
            "When you need to read live data, search the vault, record a check-in, log a decision, or propose a protected identity file edit, output one or more tool call blocks using EXACTLY this XML tag format (valid JSON inside) and nothing else until results come back:",
            '<tool_call>{"name":"tool_name","arguments":{...}}</tool_call>',
            "Only call tools when needed. Once you have the tool results, answer the user directly without extra tool tags.",
            "",
            ...req.tools.map((t) => `- \`${t.name}\`: ${t.description} | schema: ${JSON.stringify(t.parameters)}`),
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
    const cliArgs = providerLabel === "gemini-cli" ? ["-p", prompt] : ["-p", prompt, "--output-format", "text"];

    return new Promise((resolve, reject) => {
      const child = spawn(binary, cliArgs, {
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
          reject(new Error(`${providerLabel} exited ${code}: ${stderr.trim()}`));
          return;
        }
        const { cleanText, toolCalls } = extractInlineToolCalls(stdout.trim());
        if (cleanText && toolCalls.length === 0) req.onDelta?.(cleanText);
        resolve({ text: cleanText, toolCalls, provider: providerLabel, model: `${providerLabel}-${req.speed}` });
      });
    });
  }

  public async transcribeAudio(audioBytes: Uint8Array, mimeType = "audio/m4a"): Promise<TranscriptionResult> {
    if (this.hasOpenAiEndpoint) {
      const ext = mimeType.includes("webm") ? "webm" : mimeType.includes("wav") ? "wav" : "m4a";
      const form = new FormData();
      form.append("model", process.env.LIFE_AGENT_WHISPER_MODEL || "whisper-1");
      const copy = new Uint8Array(audioBytes.byteLength);
      copy.set(audioBytes);
      form.append("file", new Blob([copy], { type: mimeType }), `voice.${ext}`);
      const headers: Record<string, string> = {};
      if (this.openaiKey) headers.Authorization = `Bearer ${this.openaiKey}`;
      const res = await fetch(`${this.openaiBaseUrl}/audio/transcriptions`, {
        method: "POST",
        headers,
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
