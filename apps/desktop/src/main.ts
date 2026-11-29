import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  globalShortcut,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from "electron";
import WebSocket from "ws";

const SERVER_HOST = process.env.LIFE_AGENT_HOST || "127.0.0.1";
const SERVER_PORT = Number(process.env.LIFE_AGENT_PORT || 8787);
const SERVER_URL = `http://${SERVER_HOST}:${SERVER_PORT}`;
const UI_URL = process.env.LIFE_AGENT_WEB_URL || SERVER_URL;

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverChild: ChildProcess | null = null;
let wsClient: WebSocket | null = null;
let isQuitting = false;

async function isServerHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${SERVER_URL}/v1/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureLocalServer(): Promise<void> {
  if (await isServerHealthy()) return;
  const serverEntry = path.resolve(__dirname, "../../server/dist/index.js");
  if (!fs.existsSync(serverEntry)) {
    console.warn(`[desktop] server dist not found at ${serverEntry}; expecting external server at ${SERVER_URL}`);
    return;
  }
  serverChild = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      LIFE_AGENT_HOST: SERVER_HOST,
      LIFE_AGENT_PORT: String(SERVER_PORT),
    },
    stdio: "inherit",
  });
  for (let i = 0; i < 20; i += 1) {
    if (await isServerHealthy()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function showWindow(tab?: string, quickCapture = false): void {
  if (!mainWindow) createMainWindow();
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (tab) mainWindow.webContents.send("life-agent:navigate", tab);
  if (quickCapture) mainWindow.webContents.send("life-agent:quick-capture");
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 760,
    minHeight: 540,
    backgroundColor: "#212121",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.resolve(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  void mainWindow.loadURL(UI_URL);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("close", (event) => {
    if (!isQuitting && process.platform === "darwin") {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

function setupTray(): void {
  const icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setTitle("◉ LA");
  tray.setToolTip("Life Agent — Self-Evolution OS");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Life Agent (Cmd+Shift+L)", click: () => showWindow("coach", true) },
      { type: "separator" },
      {
        label: "Quit Life Agent",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function connectNativeNotifications(): void {
  const wsUrl = `ws://${SERVER_HOST}:${SERVER_PORT}/v1/stream`;
  const connect = () => {
    if (isQuitting) return;
    wsClient = new WebSocket(wsUrl);
    wsClient.on("message", (raw) => {
      try {
        const ev = JSON.parse(String(raw)) as {
          event?: string;
          item?: { type?: string; widget?: string; reason?: string; path?: string; text?: string };
        };
        if (ev.event === "item.created" && ev.item) {
          if (ev.item.type === "widget" && ev.item.widget === "morning_card") {
            new Notification({ title: "Life Agent · 晨间聚焦", body: "设定今日唯一 Main Output" }).show();
          } else if (ev.item.type === "widget" && ev.item.widget === "checkin_card") {
            new Notification({ title: "Life Agent · 21:30 晚间打卡", body: "3 秒一键记录今日证据" }).show();
          } else if (ev.item.type === "widget" && ev.item.widget === "command_approval") {
            new Notification({
              title: "Life Agent · 待审批电脑操作",
              body: "有新的本机命令/脚本请求等待确认",
            }).show();
          } else if (ev.item.type === "approval") {
            new Notification({
              title: `待审批原则升级 · ${ev.item.path ?? ""}`,
              body: ev.item.reason ?? "点击查看 Diff 并确认",
            }).show();
          }
        }
      } catch {
        // ignore
      }
    });
    wsClient.on("close", () => {
      if (!isQuitting) setTimeout(connect, 5000);
    });
    wsClient.on("error", () => {
      // handled by close reconnect
    });
  };
  connect();
}

app.whenReady().then(async () => {
  await ensureLocalServer();
  createMainWindow();
  setupTray();
  connectNativeNotifications();

  globalShortcut.register("CommandOrControl+Shift+L", () => {
    if (mainWindow?.isFocused()) {
      mainWindow.hide();
    } else {
      showWindow("coach", true);
    }
  });

  app.on("activate", () => showWindow());
});

app.on("before-quit", () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  wsClient?.close();
  serverChild?.kill();
});
