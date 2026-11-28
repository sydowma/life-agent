import React, { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Thread, TurnItem } from "@life-agent/protocol";
import { api, connectEventStream } from "./api";

declare global {
  interface Window {
    lifeAgentDesktop?: {
      isDesktop: true;
      onNavigateTab: (cb: (tab: string) => void) => () => void;
      onQuickCapture: (cb: () => void) => () => void;
    };
  }
}

const STARTERS = [
  "检查一下我最近 7 天有没有偏离核心目标",
  "做今天的晚间打卡和复盘",
  "我要做一个重要决策，帮我按价值观反问我",
];

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "2-digit", day: "2-digit" });
}

function DiffBlock({ diff }: { diff: string }) {
  return (
    <div className="diff-box">
      {diff.split("\n").map((line, idx) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? "diff-add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "diff-del"
              : "";
        return (
          <div key={idx} className={cls}>
            {line}
          </div>
        );
      })}
    </div>
  );
}

export function App() {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [items, setItems] = useState<TurnItem[]>([]);
  const [streamDelta, setStreamDelta] = useState<string>("");
  const [provider, setProvider] = useState<string>("");
  const [input, setInput] = useState<string>("");
  const [speed, setSpeed] = useState<"fast" | "deep">("fast");
  const [sending, setSending] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");

  // Session management state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState<string>("");
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [pairing, setPairing] = useState<{ code: string; serverUrl: string; expiresAt: string } | null>(null);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const loadThreads = async (preferredId?: string) => {
    const [h, t] = await Promise.all([api.health(), api.threads()]);
    setProvider(h.provider);
    setThreads(t.threads);
    const nextId = preferredId ?? (t.threads.some((x) => x.id === activeId) ? activeId : t.threads[0]?.id ?? "");
    if (nextId && nextId !== activeId) setActiveId(nextId);
  };

  useEffect(() => {
    void loadThreads();
  }, []);

  useEffect(() => {
    if (!activeId) {
      setItems([]);
      return;
    }
    void api.threadItems(activeId).then((res) => setItems(res.items));
  }, [activeId]);

  useEffect(() => {
    const disconnect = connectEventStream((ev) => {
      if (ev.event === "run.delta" && ev.threadId === activeId) {
        setStreamDelta((prev) => prev + ev.delta);
      } else if (ev.event === "item.created") {
        setStreamDelta("");
        if (ev.item.threadId === activeId) {
          setItems((prev) => (prev.some((x) => x.id === ev.item.id) ? prev : [...prev, ev.item]));
        }
        void api.threads().then((t) => setThreads(t.threads));
      } else if (ev.event === "approval.resolved" && activeId) {
        void api.threadItems(activeId).then((res) => setItems(res.items));
      }
    });
    return disconnect;
  }, [activeId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items, streamDelta]);

  useEffect(() => {
    const bridge = window.lifeAgentDesktop;
    if (!bridge) return;
    const offQuick = bridge.onQuickCapture(() => inputRef.current?.focus());
    return () => offQuick();
  }, []);

  const handleNewSession = async () => {
    const label = `Session ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const { thread } = await api.createThread(label);
    setThreads((prev) => [thread, ...prev]);
    setActiveId(thread.id);
    setItems([]);
    setDrawerOpen(false);
    setTimeout(() => inputRef.current?.focus(), 40);
  };

  const handleCommitRename = async (id: string) => {
    const trimmed = renameText.trim();
    setRenamingId(null);
    if (!trimmed) return;
    const { thread } = await api.renameThread(id, trimmed);
    setThreads((prev) => prev.map((t) => (t.id === id ? thread : t)));
  };

  const handleDeleteSession = async (id: string) => {
    await api.deleteThread(id);
    const remaining = threads.filter((t) => t.id !== id);
    if (remaining.length === 0) {
      const { thread } = await api.createThread("New Session");
      setThreads([thread]);
      setActiveId(thread.id);
      setItems([]);
    } else {
      setThreads(remaining);
      if (activeId === id) setActiveId(remaining[0].id);
    }
  };

  const sendText = async (raw: string) => {
    const text = raw.trim();
    if (!text || sending) return;

    let targetId = activeId;
    if (!targetId) {
      const { thread } = await api.createThread(text.slice(0, 28));
      setThreads((prev) => [thread, ...prev]);
      setActiveId(thread.id);
      targetId = thread.id;
    }

    setInput("");
    setErrorMsg("");
    setSending(true);
    setStreamDelta("");
    try {
      await api.sendMessage(targetId, text, speed);
      const [updatedItems, updatedThreads] = await Promise.all([api.threadItems(targetId), api.threads()]);
      setItems(updatedItems.items);
      setThreads(updatedThreads.threads);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setSending(false);
      setStreamDelta("");
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendText(input);
    }
  };

  const handleResolveApproval = async (approvalId: string, decision: "approve" | "reject") => {
    await api.resolveApproval(approvalId, decision);
    if (activeId) {
      const res = await api.threadItems(activeId);
      setItems(res.items);
    }
  };

  const activeThread = threads.find((t) => t.id === activeId);

  return (
    <div className="app">
      {drawerOpen && <div className="backdrop" onClick={() => setDrawerOpen(false)} />}

      <aside className={`sidebar ${drawerOpen ? "open" : ""}`}>
        <div className="sidebar-top">
          <span className="brand">Life Agent</span>
          <button className="new-btn" onClick={() => void handleNewSession()}>
            + New
          </button>
        </div>

        <div className="session-list">
          {threads.map((t) => (
            <div
              key={t.id}
              className={`session-row ${t.id === activeId ? "active" : ""}`}
              onClick={() => {
                if (renamingId !== t.id) {
                  setActiveId(t.id);
                  setDrawerOpen(false);
                }
              }}
            >
              <div className="session-main">
                {renamingId === t.id ? (
                  <input
                    className="rename-input"
                    autoFocus
                    value={renameText}
                    onChange={(e) => setRenameText(e.target.value)}
                    onBlur={() => void handleCommitRename(t.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleCommitRename(t.id);
                      if (e.key === "Escape") setRenamingId(null);
                    }}
                    onClick={(e) => e.stopPropagation()}
                  />
                ) : (
                  <>
                    <span className="session-title">{t.title}</span>
                    <span className="session-time">{formatShortTime(t.updatedAt)}</span>
                  </>
                )}
              </div>
              {renamingId !== t.id && (
                <div className="session-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    className="icon-btn"
                    title="Rename session"
                    onClick={() => {
                      setRenamingId(t.id);
                      setRenameText(t.title);
                    }}
                  >
                    ✎
                  </button>
                  <button
                    className="icon-btn danger"
                    title="Delete session"
                    onClick={() => void handleDeleteSession(t.id)}
                  >
                    ×
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            <span className="status-dot" />
            {provider || "connecting..."}
          </span>
          <button
            className="icon-btn"
            title="Pair Mobile"
            onClick={() => {
              if (pairing) setPairing(null);
              else void api.createPairing().then(setPairing);
            }}
          >
            Pair
          </button>
        </div>
      </aside>

      {pairing && (
        <div className="pair-popover">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 12.5 }}>Pair Mobile (5 min)</strong>
            <button className="icon-btn" onClick={() => setPairing(null)}>
              ×
            </button>
          </div>
          <div className="pair-code">{pairing.code}</div>
          <div style={{ fontSize: 11.5, color: "var(--muted)", wordBreak: "break-all" }}>{pairing.serverUrl}</div>
        </div>
      )}

      <section className="chat-pane">
        <header className="chat-header">
          <div className="chat-header-left">
            <button className="menu-btn" onClick={() => setDrawerOpen((v) => !v)}>
              ☰
            </button>
            <span className="chat-title">{activeThread?.title || "Life Agent"}</span>
          </div>
          <span className="chat-meta">{speed === "deep" ? "deep" : "fast"}</span>
        </header>

        <div className="messages-scroll">
          <div className="messages-inner">
            {items.length === 0 && !streamDelta && (
              <div className="empty-state">
                <h2>Self-Evolution Coach</h2>
                <p>已挂载个人 Tier 1 价值观、OKR、日记与只读现实镜像。直接开始对话。</p>
                <div className="starter-row">
                  {STARTERS.map((s) => (
                    <button key={s} className="starter-chip" onClick={() => void sendText(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {items.map((item) => {
              if (item.type === "message") {
                return (
                  <div key={item.id} className={`msg-row ${item.role}`}>
                    <div className={`bubble ${item.role}`}>
                      {item.role === "assistant" ? (
                        <div className="md">
                          <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
                        </div>
                      ) : (
                        item.text
                      )}
                    </div>
                  </div>
                );
              }
              if (item.type === "tool_event") {
                return (
                  <div key={item.id} className="tool-pill">
                    ⚡ <strong>{item.tool}</strong> — {item.summary}
                    {item.citations.length > 0 && (
                      <span> · {item.citations.map((c) => `${c.path}:${c.line}`).join(", ")}</span>
                    )}
                  </div>
                );
              }
              if (item.type === "approval") {
                return (
                  <div key={item.id} className="approval-card">
                    <div className="approval-head">
                      <span>
                        Diff Approval · <code>{item.path}</code>
                      </span>
                      <span style={{ color: item.status === "approved" ? "var(--ok)" : "var(--muted)" }}>
                        {item.status}
                        {item.commitSha ? ` (${item.commitSha})` : ""}
                      </span>
                    </div>
                    <div style={{ fontSize: 13 }}>{item.reason}</div>
                    <DiffBlock diff={item.diff} />
                    {item.status === "pending" && (
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          className="send-btn"
                          onClick={() => void handleResolveApproval(item.approvalId, "approve")}
                        >
                          Approve &amp; Commit
                        </button>
                        <button
                          className="new-btn"
                          onClick={() => void handleResolveApproval(item.approvalId, "reject")}
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <div key={item.id} className="tool-pill">
                  [{item.widget}] {String((item.payload as { text?: string }).text ?? JSON.stringify(item.payload))}
                </div>
              );
            })}

            {streamDelta && (
              <div className="msg-row assistant">
                <div className="bubble assistant">
                  <div className="md">
                    <Markdown remarkPlugins={[remarkGfm]}>{streamDelta}</Markdown>
                  </div>
                </div>
              </div>
            )}

            {errorMsg && (
              <div className="tool-pill" style={{ color: "var(--danger)", borderColor: "var(--danger)" }}>
                {errorMsg}
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        <div className="composer-wrap">
          <div className="composer">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="发消息给 Life Agent（Enter 发送，Shift+Enter 换行）..."
              disabled={sending}
            />
            <div className="composer-bar">
              <div className="speed-group">
                <button
                  type="button"
                  className={`pill-btn ${speed === "fast" ? "active" : ""}`}
                  onClick={() => setSpeed("fast")}
                >
                  Fast
                </button>
                <button
                  type="button"
                  className={`pill-btn ${speed === "deep" ? "active" : ""}`}
                  onClick={() => setSpeed("deep")}
                >
                  Deep
                </button>
              </div>
              <button
                type="button"
                className="send-btn"
                disabled={sending || !input.trim()}
                onClick={() => void sendText(input)}
              >
                {sending ? "..." : "Send"}
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
