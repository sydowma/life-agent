import { afterEach, describe, expect, it, vi } from "vitest";
import { TwoSpeedProviderRouter } from "../src/index.js";

const origEnv = { ...process.env };

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
});

describe("@life-agent/providers Gemini & local OpenAI-compat proxy", () => {
  it("supports native Gemini REST functionCall tool calling", async () => {
    process.env.LIFE_AGENT_PROVIDER = "gemini";
    process.env.LIFE_AGENT_GEMINI_API_KEY = "test-gemini-key";
    process.env.LIFE_AGENT_GEMINI_FAST_MODEL = "gemini-2.5-flash";

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "get_mirror_snapshot", args: {} } }],
            },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new TwoSpeedProviderRouter();
    expect(router.activeBackendSummary()).toContain("gemini-api");

    const res = await router.complete({
      systemPrompt: "Coach",
      messages: [{ role: "user", content: "Check my drift" }],
      tools: [{ name: "get_mirror_snapshot", description: "Mirror", parameters: { type: "object", properties: {} } }],
      speed: "fast",
    });

    expect(res.provider).toBe("gemini-api");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe("get_mirror_snapshot");
  });

  it("supports local OpenAI-compatible proxy (e.g., Antigravity Tool) without requiring an external key", async () => {
    process.env.LIFE_AGENT_PROVIDER = "openai";
    process.env.LIFE_AGENT_OPENAI_BASE_URL = "http://127.0.0.1:8045/v1";
    delete process.env.LIFE_AGENT_OPENAI_API_KEY;
    process.env.LIFE_AGENT_FAST_MODEL = "gemini-2.5-flash";

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "来自本地代理的回复" } }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new TwoSpeedProviderRouter();
    expect(router.activeBackendSummary()).toContain("openai-compat");

    const res = await router.complete({
      systemPrompt: "Coach",
      messages: [{ role: "user", content: "hi" }],
      speed: "fast",
    });
    expect(res.text).toBe("来自本地代理的回复");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8045/v1/chat/completions",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("streams OpenAI-compatible SSE tokens incrementally and reassembles streamed tool_calls", async () => {
    process.env.LIFE_AGENT_PROVIDER = "openai";
    process.env.LIFE_AGENT_OPENAI_BASE_URL = "http://127.0.0.1:3425/v1";
    delete process.env.LIFE_AGENT_OPENAI_API_KEY;
    process.env.LIFE_AGENT_FAST_MODEL = "auto/gpt-6.2-sol";

    const encoder = new TextEncoder();
    const sseChunks = [
      ": keepalive\n\n",
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，Mark"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_mirror_snapshot","arguments":"{\\"da"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"te\\":\\"2026-11-28\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const deltas: string[] = [];
    const router = new TwoSpeedProviderRouter();
    const res = await router.complete({
      systemPrompt: "Coach",
      messages: [{ role: "user", content: "hi" }],
      speed: "fast",
      onDelta: (d) => deltas.push(d),
    });

    expect(deltas).toEqual(["你好", "，Mark"]);
    expect(res.text).toBe("你好，Mark");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toEqual({
      id: "call_1",
      name: "get_mirror_snapshot",
      arguments: { date: "2026-11-28" },
    });
  });
});
