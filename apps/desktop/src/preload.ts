import { contextBridge, ipcRenderer } from "electron";

export interface DesktopBridge {
  readonly isDesktop: true;
  onNavigateTab(callback: (tab: string) => void): () => void;
  onQuickCapture(callback: () => void): () => void;
}

const bridge: DesktopBridge = {
  isDesktop: true,
  onNavigateTab(callback) {
    const handler = (_event: Electron.IpcRendererEvent, tab: string) => callback(tab);
    ipcRenderer.on("life-agent:navigate", handler);
    return () => ipcRenderer.removeListener("life-agent:navigate", handler);
  },
  onQuickCapture(callback) {
    const handler = () => callback();
    ipcRenderer.on("life-agent:quick-capture", handler);
    return () => ipcRenderer.removeListener("life-agent:quick-capture", handler);
  },
};

contextBridge.exposeInMainWorld("lifeAgentDesktop", bridge);
