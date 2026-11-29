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
  "/morning",
  "/mirror",
  "/evening",
  "帮我看下当前 Mac 状态并检查我最近 7 天有没有偏离 O1",
];

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "2-digit", day: "2-digit" });
}

function transformWikiLinks(md: string): string {
  return md.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, target: string, alias?: string) => {
    const clean = target.trim();
    const label = (alias ?? clean).trim();
    return `[${label}](vault://${encodeURIComponent(clean)})`;
  });
}

function VaultMarkdown({ text, onOpenFile }: { text: string; onOpenFile: (relPath: string) => void }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children, ...props }) => {
          const target = href ?? "";
          const isVaultLink = target.startsWith("vault://") || (!/^[a-z]+:/i.test(target) && target.endsWith(".md"));
          if (isVaultLink) {
            return (
              <a
                {...props}
                href={target}
                onClick={(e) => {
                  e.preventDefault();
                  const raw = target.startsWith("vault://") ? decodeURIComponent(target.slice(8)) : target;
                  onOpenFile(raw);
                }}
              >
                {children}
              </a>
            );
          }
          return (
            <a {...props} href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
      }}
    >
      {transformWikiLinks(text)}
    </Markdown>
  );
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

function WidgetCard({
  widget,
  payload,
  onResolveAction,
}: {
  widget: string;
  payload: Record<string, unknown>;
  onResolveAction?: (actionId: string, decision: "approve" | "reject") => void;
}) {
  if (widget === "command_approval") {
    const id = String(payload.id ?? "");
    const kind = String(payload.kind ?? "shell");
    const command = String(payload.command ?? "");
    const cwd = String(payload.cwd ?? "");
    const reason = String(payload.reason ?? "");
    const status = String(payload.status ?? "pending");
    const exitCode = payload.exitCode;
    const output = typeof payload.output === "string" ? payload.output : "";

    return (
      <div className="approval-card">
        <div className="approval-head">
          <span>
            Computer Action · <code>{kind}</code>
          </span>
          <span style={{ color: status === "approved" ? "var(--ok)" : "var(--muted)" }}>
            {status}
            {typeof exitCode === "number" ? ` (exit ${exitCode})` : ""}
          </span>
        </div>
        {reason && <div style={{ fontSize: 13 }}>{reason}</div>}
        <div className="diff-box">
          {cwd && <div style={{ color: "var(--muted)", marginBottom: 4 }}>cwd: {cwd}</div>}
          <div>$ {command}</div>
        </div>
        {output && (
          <div className="diff-box" style={{ maxHeight: 220, overflowY: "auto" }}>
            {output}
          </div>
        )}
        {status === "pending" && onResolveAction && (
          <div style={{ display: "flex", gap: 8 }}>
            <button className="send-btn" onClick={() => onResolveAction(id, "approve")}>
              Approve &amp; Run
            </button>
            <button className="new-btn" onClick={() => onResolveAction(id, "reject")}>
              Reject
            </button>
          </div>
        )}
      </div>
    );
  }

  const labelMap: Record<string, string> = {
    morning_card: "08:00 晨间卡片",
    checkin_card: "21:30 晚间打卡",
    weekly_stats: "周镜像复盘",
    decision_card: "决策台账",
  };
  const label = labelMap[widget] || widget;
  const text =
    typeof payload.text === "string"
      ? payload.text
      : typeof payload.summary === "string"
        ? payload.summary
        : widget === "checkin_card"
          ? `今日（${String(payload.date ?? "")}）晚间打卡时间到。直接回复你的 Main Output、英语听说、漂移点与 A/B/C 评级，我会写入当日日记。`
          : JSON.stringify(payload, null, 2);

  return (
    <div className="loop-card">
      <div className="loop-card-head">{label}</div>
      <div className="md">
        <Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown>
      </div>
    </div>
  );
}

export function App() {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [items, setItems] = useState<TurnItem[]>([]);
  const [streamDelta, setStreamDelta] = useState<string>("");
  const [statusLabel, setStatusLabel] = useState<string>("");
  const [provider, setProvider] = useState<string>("");
  const [input, setInput] = useState<string>("");
  const [speed, setSpeed] = useState<"fast" | "deep">("fast");
  const [sending, setSending] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");

  // Session & theme state
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = window.localStorage.getItem("life-agent-theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState<string>("");
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [pairing, setPairing] = useState<{ code: string; serverUrl: string; expiresAt: string } | null>(null);

  // Slide-over Vault / Obsidian Knowledge Viewer state
  const [vaultOpen, setVaultOpen] = useState<boolean>(false);
  const [vaultName, setVaultName] = useState<string>("Vault");
  const [vaultFiles, setVaultFiles] = useState<Array<{ path: string; source: string; size: number }>>([]);
  const [vaultQuery, setVaultQuery] = useState<string>("");
  const [activeVaultFile, setActiveVaultFile] = useState<{ path: string; content: string } | null>(null);
  const [vaultLoading, setVaultLoading] = useState<boolean>(false);

  const loadVaultFiles = async () => {
    const res = await api.vaultFiles();
    setVaultFiles(res.files);
    return res.files;
  };

  const openVaultFile = async (rawTarget: string) => {
    setVaultOpen(true);
    setVaultLoading(true);
    try {
      const files = vaultFiles.length > 0 ? vaultFiles : await loadVaultFiles();
      const cleaned = rawTarget.replace(/^\/+/, "");
      const exact =
        files.find((f) => f.path === cleaned || f.path === `${cleaned}.md`) ??
        files.find((f) => f.path.endsWith(`/${cleaned}`) || f.path.endsWith(`/${cleaned}.md`));
      const targetPath = exact?.path ?? (cleaned.endsWith(".md") ? cleaned : `${cleaned}.md`);
      const doc = await api.vaultFile(targetPath);
      setActiveVaultFile(doc);
    } catch (err) {
      setActiveVaultFile({
        path: rawTarget,
        content: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setVaultLoading(false);
    }
  };

  const toggleVaultDrawer = () => {
    const next = !vaultOpen;
    setVaultOpen(next);
    if (next && vaultFiles.length === 0) {
      void loadVaultFiles();
    }
  };

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    window.localStorage.setItem("life-agent-theme", theme);
  }, [theme]);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeStreamThreadRef = useRef<string | null>(null);

  const upsertItem = (item: TurnItem) => {
    setItems((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, item]));
  };

  const loadThreads = async (preferredId?: string) => {
    const [h, t] = await Promise.all([api.health(), api.threads()]);
    setProvider(h.provider);
    if (h.vaultName) setVaultName(h.vaultName);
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
      // Avoid double-appending deltas while this tab is already streaming via SSE
      if (ev.event === "run.delta" && ev.threadId === activeId && activeStreamThreadRef.current !== activeId) {
        setStreamDelta((prev) => prev + ev.delta);
      } else if (ev.event === "item.created") {
        if (ev.item.threadId === activeId) {
          if (ev.item.type === "message" && ev.item.role === "assistant") {
            setStreamDelta("");
          }
          upsertItem(ev.item);
        }
        void api.threads().then((t) => setThreads(t.threads));
      } else if (ev.event === "item.updated" && ev.item.threadId === activeId) {
        setItems((prev) => prev.map((x) => (x.id === ev.item.id ? ev.item : x)));
      } else if (ev.event === "approval.resolved" && activeId) {
        void api.threadItems(activeId).then((res) => setItems(res.items));
      }
    });
    return disconnect;
  }, [activeId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: streamDelta ? "auto" : "smooth" });
  }, [items, streamDelta, statusLabel]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  }, [input]);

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

  const handleStop = () => {
    abortRef.current?.abort();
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

    const controller = new AbortController();
    abortRef.current = controller;
    activeStreamThreadRef.current = targetId;

    setInput("");
    setErrorMsg("");
    setSending(true);
    setStreamDelta("");
    setStatusLabel("思考中…");

    try {
      await api.streamMessage(
        targetId,
        text,
        speed,
        {
          onStatus: (st) => setStatusLabel(st.label),
          onItem: (item) => {
            if (item.type === "message" && item.role === "assistant") {
              setStreamDelta("");
              setStatusLabel("");
            }
            upsertItem(item);
          },
          onDelta: (delta) => {
            setStatusLabel("");
            setStreamDelta((prev) => prev + delta);
          },
          onDeltaReset: () => setStreamDelta(""),
          onDone: () => {
            setStreamDelta("");
            setStatusLabel("");
          },
        },
        controller.signal,
      );
      const updatedThreads = await api.threads();
      setThreads(updatedThreads.threads);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorMsg(err instanceof Error ? err.message : "Failed to send message");
      }
      // Re-sync thread state in case partial items were persisted
      const [updatedItems, updatedThreads] = await Promise.all([api.threadItems(targetId), api.threads()]);
      setItems(updatedItems.items);
      setThreads(updatedThreads.threads);
    } finally {
      abortRef.current = null;
      activeStreamThreadRef.current = null;
      setSending(false);
      setStreamDelta("");
      setStatusLabel("");
      setTimeout(() => inputRef.current?.focus(), 30);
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

  const handleResolveAction = async (actionId: string, decision: "approve" | "reject") => {
    try {
      await api.resolveAction(actionId, decision);
      if (activeId) {
        const res = await api.threadItems(activeId);
        setItems(res.items);
        if (decision === "approve") {
          void sendText("已批准并执行上述操作，请结合执行结果直接继续。");
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to resolve action");
    }
  };

  const activeThread = threads.find((t) => t.id === activeId);

  const isDesktop = Boolean(window.lifeAgentDesktop?.isDesktop);

  return (
    <div className={`app ${isDesktop ? "desktop-shell" : ""}`}>
      {drawerOpen && <div className="backdrop" onClick={() => setDrawerOpen(false)} />}

      <aside className={`sidebar ${drawerOpen ? "open" : ""}`}>
        <div className="sidebar-top">
          <span className="brand">
            <span className="brand-mark" />
            Life Agent
          </span>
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
          <span className="footer-status" title={provider || "connecting..."}>
            <span className="status-dot" />
            {provider || "connecting..."}
          </span>
          <div className="footer-actions">
            <button
              className="icon-btn"
              title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
            >
              {theme === "dark" ? "☀" : "☾"}
            </button>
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
          <div className="chat-header-right">
            <span className="chat-meta">{speed === "deep" ? "deep" : "fast"}</span>
            <button
              type="button"
              className={`header-btn ${vaultOpen ? "active" : ""}`}
              title="Browse Git/Obsidian Markdown Vault"
              onClick={toggleVaultDrawer}
            >
              Vault
            </button>
          </div>
        </header>

        <div className="messages-scroll">
          <div className="messages-inner">
            {items.length === 0 && !streamDelta && !statusLabel && (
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
                          <VaultMarkdown text={item.text} onOpenFile={(p) => void openVaultFile(p)} />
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
                      <span>
                        {" · "}
                        {item.citations.map((c, idx) => (
                          <React.Fragment key={`${c.path}-${idx}`}>
                            {idx > 0 ? ", " : ""}
                            <button
                              type="button"
                              className="cite-link"
                              onClick={() => void openVaultFile(c.path)}
                            >
                              {c.path}:{c.line}
                            </button>
                          </React.Fragment>
                        ))}
                      </span>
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
                <WidgetCard
                  key={item.id}
                  widget={item.widget}
                  payload={item.payload}
                  onResolveAction={(actionId, decision) => void handleResolveAction(actionId, decision)}
                />
              );
            })}

            {statusLabel && !streamDelta && (
              <div className="status-pill">
                <span className="pulse-dot" />
                {statusLabel}
              </div>
            )}

            {streamDelta && (
              <div className="msg-row assistant">
                <div className="bubble assistant streaming">
                  <div className="md">
                    <VaultMarkdown text={streamDelta} onOpenFile={(p) => void openVaultFile(p)} />
                    <span className="stream-cursor" aria-hidden="true" />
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
              {sending ? (
                <button type="button" className="stop-btn" onClick={handleStop}>
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn"
                  disabled={!input.trim()}
                  onClick={() => void sendText(input)}
                >
                  Send
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {vaultOpen && (
        <aside className="vault-drawer">
          <div className="vault-head">
            <span className="vault-head-title">
              {activeVaultFile ? activeVaultFile.path : `Vault · ${vaultName}`}
            </span>
            <div className="vault-head-actions">
              {activeVaultFile && (
                <>
                  <button
                    type="button"
                    className="header-btn"
                    onClick={() => setActiveVaultFile(null)}
                  >
                    ← Files
                  </button>
                  <button
                    type="button"
                    className="header-btn"
                    title="Open this note directly in Obsidian"
                    onClick={() => void api.openInObsidian(activeVaultFile.path)}
                  >
                    Obsidian ↗
                  </button>
                  <button
                    type="button"
                    className="header-btn"
                    onClick={() => {
                      setInput(`请结合 \`${activeVaultFile.path}\` 帮我分析：`);
                      setVaultOpen(false);
                      setTimeout(() => inputRef.current?.focus(), 30);
                    }}
                  >
                    Ask
                  </button>
                </>
              )}
              <button
                type="button"
                className="icon-btn"
                title="Close Vault Viewer"
                onClick={() => setVaultOpen(false)}
              >
                ×
              </button>
            </div>
          </div>

          {!activeVaultFile ? (
            <>
              <div className="vault-search-wrap">
                <input
                  className="vault-search"
                  placeholder="搜索 Markdown 知识库文件..."
                  value={vaultQuery}
                  onChange={(e) => setVaultQuery(e.target.value)}
                />
              </div>
              <div className="vault-body">
                {(() => {
                  const q = vaultQuery.trim().toLowerCase();
                  const filtered = vaultFiles.filter((f) => !q || f.path.toLowerCase().includes(q));
                  const grouped = new Map<string, typeof filtered>();
                  for (const f of filtered) {
                    const dir = f.path.includes("/") ? f.path.split("/")[0] : "root";
                    const list = grouped.get(dir) ?? [];
                    list.push(f);
                    grouped.set(dir, list);
                  }
                  if (filtered.length === 0) {
                    return <div style={{ color: "var(--muted)", fontSize: 13 }}>未找到匹配文件</div>;
                  }
                  return Array.from(grouped.entries()).map(([dir, list]) => (
                    <div key={dir} className="vault-group">
                      <div className="vault-group-label">{dir}</div>
                      {list.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className="vault-file-row"
                          onClick={() => void openVaultFile(f.path)}
                        >
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {f.path.includes("/") ? f.path.slice(dir.length + 1) : f.path}
                          </span>
                          <span className="vault-file-size">{Math.max(1, Math.round(f.size / 1024))} KB</span>
                        </button>
                      ))}
                    </div>
                  ));
                })()}
              </div>
            </>
          ) : (
            <div className="vault-body">
              {vaultLoading ? (
                <div className="status-pill">
                  <span className="pulse-dot" />
                  读取中…
                </div>
              ) : (
                <div className="md">
                  <VaultMarkdown text={activeVaultFile.content} onOpenFile={(p) => void openVaultFile(p)} />
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
