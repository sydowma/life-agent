import { execFileSync } from "node:child_process";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ToolCall as PiToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import type { ChatMessage, ProviderAdapter, ProviderSpeed, ToolDefinition } from "@life-agent/providers";

export interface PiBackendConfig {
  summary: string;
  useNativePi: boolean;
  providerId: string;
  api: Api;
  baseUrl: string;
  apiKey?: string;
  fastModel: string;
  deepModel: string;
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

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

function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}

export function resolvePiBackendConfig(): PiBackendConfig {
  const forced = process.env.LIFE_AGENT_PROVIDER?.trim().toLowerCase() || null;

  const explicitOpenAiBase = process.env.LIFE_AGENT_OPENAI_BASE_URL?.trim() || "";
  const openaiKey = resolveSecret("LIFE_AGENT_OPENAI_API_KEY", "life-agent-openai-key");
  const openaiBaseUrl = (explicitOpenAiBase || "https://api.openai.com/v1").replace(/\/$/, "");
  const openaiFast = process.env.LIFE_AGENT_FAST_MODEL || "gemini-2.5-flash";
  const openaiDeep = process.env.LIFE_AGENT_DEEP_MODEL || "gemini-2.5-pro";
  const hasOpenAi = Boolean(openaiKey || (explicitOpenAiBase && isLoopbackUrl(explicitOpenAiBase)));

  const explicitGeminiBase = process.env.LIFE_AGENT_GEMINI_BASE_URL?.trim() || "";
  const geminiKey =
    resolveSecret("LIFE_AGENT_GEMINI_API_KEY", "life-agent-gemini-key") || process.env.GEMINI_API_KEY?.trim() || null;
  const geminiBaseUrl = (explicitGeminiBase || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
  const geminiFast = process.env.LIFE_AGENT_GEMINI_FAST_MODEL || "gemini-2.5-flash";
  const geminiDeep = process.env.LIFE_AGENT_GEMINI_DEEP_MODEL || "gemini-2.5-pro";
  const hasGemini = Boolean(geminiKey || (explicitGeminiBase && isLoopbackUrl(explicitGeminiBase)));

  const anthropicKey = resolveSecret("LIFE_AGENT_ANTHROPIC_API_KEY", "life-agent-anthropic-key");
  const anthropicFast = process.env.LIFE_AGENT_ANTHROPIC_FAST_MODEL || "claude-3-5-haiku-latest";
  const anthropicDeep = process.env.LIFE_AGENT_ANTHROPIC_DEEP_MODEL || "claude-sonnet-4-5";

  const pickOpenAi = (): PiBackendConfig => ({
    summary: `pi-agent (openai-compat: ${openaiFast} / ${openaiDeep})`,
    useNativePi: true,
    providerId: "openai",
    api: "openai-completions",
    baseUrl: openaiBaseUrl,
    apiKey: openaiKey || (isLoopbackUrl(openaiBaseUrl) ? "local" : undefined),
    fastModel: openaiFast,
    deepModel: openaiDeep,
  });

  const pickGemini = (): PiBackendConfig => ({
    summary: `pi-agent (gemini: ${geminiFast} / ${geminiDeep})`,
    useNativePi: true,
    providerId: "google",
    api: "google-generative-ai",
    baseUrl: geminiBaseUrl,
    apiKey: geminiKey || (isLoopbackUrl(geminiBaseUrl) ? "local" : undefined),
    fastModel: geminiFast,
    deepModel: geminiDeep,
  });

  const pickAnthropic = (): PiBackendConfig => ({
    summary: `pi-agent (anthropic: ${anthropicFast} / ${anthropicDeep})`,
    useNativePi: true,
    providerId: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKey: anthropicKey ?? undefined,
    fastModel: anthropicFast,
    deepModel: anthropicDeep,
  });

  if (forced === "openai" && hasOpenAi) return pickOpenAi();
  if (forced === "gemini" && hasGemini) return pickGemini();
  if (forced === "anthropic" && anthropicKey) return pickAnthropic();

  if (hasOpenAi) return pickOpenAi();
  if (hasGemini) return pickGemini();
  if (anthropicKey) return pickAnthropic();

  return {
    summary: "pi-agent (adapter-fallback)",
    useNativePi: false,
    providerId: "adapter",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1",
    fastModel: "fast",
    deepModel: "deep",
  };
}

export function buildPiModel(cfg: PiBackendConfig, speed: ProviderSpeed): Model<Api> {
  const id = speed === "deep" ? cfg.deepModel : cfg.fastModel;
  return {
    id,
    name: id,
    api: cfg.api,
    provider: cfg.providerId,
    baseUrl: cfg.baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

/**
 * Native pi-ai multi-provider stream dispatcher supporting openai-completions (including magpie/Ollama),
 * google-generative-ai, and anthropic-messages.
 */
export const nativePiStreamFn: StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => {
  if (model.api === "google-generative-ai") {
    return streamGoogle(model as Model<"google-generative-ai">, context, options);
  }
  if (model.api === "anthropic-messages") {
    return streamAnthropic(model as Model<"anthropic-messages">, context, options);
  }
  return streamOpenAICompletions(model as Model<"openai-completions">, context, options);
};

/**
 * Bridges a legacy/mock ProviderAdapter into a pi-ai AssistantMessageEventStream so both
 * tests and CLI fallbacks still execute through the real pi-agent-core Agent loop.
 */
export function createAdapterStreamFn(adapter: ProviderAdapter, speed: ProviderSpeed): StreamFn {
  return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();
    const now = Date.now();
    const partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { ...ZERO_USAGE },
      stopReason: "stop",
      timestamp: now,
    };

    void (async () => {
      try {
        let systemPrompt = "";
        const tools: ToolDefinition[] = [];
        const messages: ChatMessage[] = [];

        for (const msg of context.messages) {
          if (msg.role === "system") {
            const sysText = getSystemMessageText(msg);
            if (sysText) systemPrompt = systemPrompt ? `${systemPrompt}\n\n${sysText}` : sysText;
            if (msg.toolsAdded) {
              for (const t of msg.toolsAdded) {
                tools.push({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters as Record<string, unknown>,
                });
              }
            }
          } else if (msg.role === "user") {
            const text =
              typeof msg.content === "string"
                ? msg.content
                : msg.content
                    .filter((b): b is TextContent => b.type === "text")
                    .map((b) => b.text)
                    .join("\n");
            messages.push({ role: "user", content: text });
          } else if (msg.role === "assistant") {
            const text = msg.content
              .filter((b): b is TextContent => b.type === "text")
              .map((b) => b.text)
              .join("\n");
            const toolCalls = msg.content
              .filter((b): b is PiToolCall => b.type === "toolCall")
              .map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments as Record<string, unknown>,
              }));
            messages.push({ role: "assistant", content: text, toolCalls: toolCalls.length > 0 ? toolCalls : undefined });
          } else if (msg.role === "toolResult") {
            const text = msg.content
              .filter((b): b is TextContent => b.type === "text")
              .map((b) => b.text)
              .join("\n");
            messages.push({
              role: "tool",
              toolCallId: msg.toolCallId,
              toolName: msg.toolName,
              content: text,
            });
          }
        }

        stream.push({ type: "start", partial });
        let textBlockStarted = false;
        let streamedText = "";

        const res = await adapter.complete({
          systemPrompt,
          messages,
          tools,
          speed,
          signal: options?.signal,
          onDelta: (delta) => {
            if (!textBlockStarted) {
              textBlockStarted = true;
              partial.content.push({ type: "text", text: "" });
              stream.push({ type: "text_start", contentIndex: 0, partial });
            }
            streamedText += delta;
            (partial.content[0] as TextContent).text = streamedText;
            stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
          },
        });

        partial.provider = res.provider;
        partial.model = res.model;

        if (res.text && !textBlockStarted) {
          partial.content.push({ type: "text", text: res.text });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          stream.push({ type: "text_delta", contentIndex: 0, delta: res.text, partial });
          stream.push({ type: "text_end", contentIndex: 0, content: res.text, partial });
        } else if (textBlockStarted) {
          stream.push({ type: "text_end", contentIndex: 0, content: streamedText, partial });
        }

        for (const tc of res.toolCalls) {
          const contentIndex = partial.content.length;
          const toolCall: PiToolCall = {
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as PiToolCall["arguments"],
          };
          partial.content.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex, partial });
          stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
        }

        const reason = res.toolCalls.length > 0 ? "toolUse" : "stop";
        partial.stopReason = reason;
        stream.push({ type: "done", reason, message: partial });
        stream.end(partial);
      } catch (err) {
        const aborted = Boolean(options?.signal?.aborted);
        partial.stopReason = aborted ? "aborted" : "error";
        partial.errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({ type: "error", reason: partial.stopReason, error: partial });
        stream.end(partial);
      }
    })();

    return stream;
  };
}

export interface RunPiAgentParams {
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  userText: string;
  tools: AgentTool<any>[];
  speed: ProviderSpeed;
  sessionId: string;
  backend: PiBackendConfig;
  fallbackAdapter?: ProviderAdapter;
  useFallbackAdapter?: boolean;
  signal?: AbortSignal;
  beforeToolCall?: (toolName: string, args: unknown) => { block?: boolean; reason?: string } | undefined;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: () => void;
  onDeltaReset?: () => void;
  onStatus?: (phase: string, label: string) => void;
  onToolEnd?: (ev: {
    toolName: string;
    args: unknown;
    details: unknown;
    isError: boolean;
    errorText?: string;
  }) => void;
}

export interface RunPiAgentResult {
  text: string;
  provider: string;
  model: string;
  aborted: boolean;
}

export async function runPiAgentTurn(params: RunPiAgentParams): Promise<RunPiAgentResult> {
  const useAdapter = Boolean(params.useFallbackAdapter && params.fallbackAdapter);
  const model = buildPiModel(params.backend, params.speed);
  const streamFn: StreamFn = useAdapter
    ? createAdapterStreamFn(params.fallbackAdapter!, params.speed)
    : nativePiStreamFn;

  const baseTimestamp = Date.now() - params.history.length * 1000;
  const seedMessages: AgentMessage[] = params.history.map((m, idx) =>
    m.role === "user"
      ? { role: "user", content: m.text, timestamp: baseTimestamp + idx * 1000 }
      : {
          role: "assistant",
          content: [{ type: "text", text: m.text }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { ...ZERO_USAGE },
          stopReason: "stop",
          timestamp: baseTimestamp + idx * 1000,
        },
  );

  const agent = new Agent({
    streamFn,
    sessionId: params.sessionId,
    toolExecution: "sequential",
    getApiKey: () => params.backend.apiKey,
    initialState: {
      systemPrompt: params.systemPrompt,
      model,
      tools: params.tools,
      messages: seedMessages,
      thinkingLevel: "off",
    },
    beforeToolCall: async (ctx) => {
      if (!params.beforeToolCall) return undefined;
      return params.beforeToolCall(ctx.toolCall.name, ctx.args);
    },
  });

  const onAbort = () => agent.abort();
  if (params.signal) {
    if (params.signal.aborted) agent.abort();
    else params.signal.addEventListener("abort", onAbort, { once: true });
  }

  let turnIdx = 0;
  let turnStreamedText = false;
  let lastAssistantMessage: AssistantMessage | null = null;
  let fatalError: string | null = null;

  const unsubscribe = agent.subscribe((event: AgentEvent) => {
    if (event.type === "turn_start") {
      turnIdx += 1;
      turnStreamedText = false;
      params.onStatus?.("thinking", turnIdx === 1 ? "思考中…" : "整合结果中…");
    } else if (event.type === "message_update") {
      const aev = event.assistantMessageEvent;
      if (aev.type === "thinking_delta") {
        params.onThinkingDelta?.();
      } else if (aev.type === "text_delta" && aev.delta) {
        turnStreamedText = true;
        params.onTextDelta?.(aev.delta);
      }
    } else if (event.type === "tool_execution_start") {
      if (turnStreamedText) {
        params.onDeltaReset?.();
        turnStreamedText = false;
      }
      params.onStatus?.("tool", `调用 ${event.toolName}…`);
    } else if (event.type === "tool_execution_end") {
      const contentArr = Array.isArray(event.result?.content) ? event.result.content : [];
      const errorText = event.isError
        ? contentArr
            .filter((b: { type?: string; text?: string }) => b?.type === "text" && typeof b.text === "string")
            .map((b: { text: string }) => b.text)
            .join(" ")
        : undefined;
      params.onToolEnd?.({
        toolName: event.toolName,
        args: undefined,
        details: event.result?.details,
        isError: event.isError,
        errorText,
      });
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const am = event.message as AssistantMessage;
      lastAssistantMessage = am;
      if (am.stopReason === "error" && am.errorMessage) {
        fatalError = am.errorMessage;
      }
    }
  });

  try {
    await agent.prompt(params.userText);
  } finally {
    unsubscribe();
    params.signal?.removeEventListener("abort", onAbort);
  }

  const aborted = Boolean(params.signal?.aborted || (lastAssistantMessage as AssistantMessage | null)?.stopReason === "aborted");
  if (fatalError && !aborted) {
    throw new Error(fatalError);
  }

  const finalMsg = lastAssistantMessage as AssistantMessage | null;
  const text = finalMsg
    ? finalMsg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim()
    : "";

  return {
    text,
    provider: finalMsg?.provider || model.provider,
    model: finalMsg?.model || model.id,
    aborted,
  };
}
