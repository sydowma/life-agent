import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { WebSocketServer, type WebSocket } from "ws";
import { RuntimeStore, VaultDriver } from "@life-agent/core";
import type { ServerEvent } from "@life-agent/protocol";
import { createLifeAgentRuntime } from "./app.js";

// Load gitignored repo-root .env automatically when present (Node 24 built-in)
const rootEnv = path.resolve(import.meta.dirname, "../../../.env");
if (fs.existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

function expandHome(input: string): string {
  return input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input;
}

const vaultPath = expandHome(process.env.VAULT_PATH || path.resolve(process.cwd(), "../sydow_assistant"));
if (!fs.existsSync(vaultPath)) {
  console.error(`[life-agent-server] VAULT_PATH does not exist: ${vaultPath}`);
  process.exit(1);
}

const dataDir = expandHome(process.env.LIFE_AGENT_DATA_DIR || "~/.local/share/life-agent");
const host = process.env.LIFE_AGENT_HOST || "127.0.0.1";
const port = Number(process.env.LIFE_AGENT_PORT || 8787);
const authToken = process.env.LIFE_AGENT_AUTH_TOKEN?.trim() || null;
const gitRepoDirs = process.env.LIFE_AGENT_GIT_REPOS
  ? process.env.LIFE_AGENT_GIT_REPOS.split(",").map((s) => expandHome(s.trim())).filter(Boolean)
  : undefined;

const vault = new VaultDriver(vaultPath);
const store = new RuntimeStore(dataDir);

const clients = new Set<WebSocket>();
const broadcast = (event: ServerEvent) => {
  const payload = JSON.stringify(event);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
};

const webDistDir = path.resolve(import.meta.dirname, "../../web/dist");
const publicBaseUrl = process.env.LIFE_AGENT_PUBLIC_URL?.trim() || null;

const { app, runEvolutionTick, isAuthorizedToken } = createLifeAgentRuntime({
  vault,
  store,
  dataDir,
  authToken,
  publicBaseUrl,
  webDistDir,
  enableNotifications: process.env.LIFE_AGENT_ENABLE_NOTIFICATIONS !== "0",
  permissionMode: process.env.LIFE_AGENT_PERMISSION_MODE === "approval" ? "approval" : "bypass",
  gitRepoDirs,
  broadcast,
});

const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
  console.log(`[life-agent-server] listening on http://${host}:${port} (vault: ${vault.root})`);
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);
  if (url.pathname !== "/v1/stream") {
    socket.destroy();
    return;
  }
  if (authToken) {
    const token = url.searchParams.get("token") || req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!isAuthorizedToken(token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    clients.add(ws);
    const afterSeq = Number(url.searchParams.get("afterSeq") || 0);
    if (afterSeq > 0) {
      for (const missed of store.listEventsAfter(afterSeq)) {
        ws.send(JSON.stringify(missed));
      }
    }
    ws.on("close", () => clients.delete(ws));
  });
});

// Startup catch-up check (5s after boot) + 15-minute heartbeat loop
const startupTick = setTimeout(() => {
  void runEvolutionTick(new Date()).catch((err) => {
    console.error("[life-agent-server] startup tick error:", err);
  });
}, 5000);
const tickTimer = setInterval(() => {
  void runEvolutionTick(new Date()).catch((err) => {
    console.error("[life-agent-server] tick error:", err);
  });
}, 15 * 60 * 1000);

const shutdown = () => {
  clearTimeout(startupTick);
  clearInterval(tickTimer);
  wss.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
