import React, { useEffect, useState } from "react";
import type { Decision, DiffApproval, MirrorDashboard, Thread, TurnItem } from "@life-agent/protocol";
import { api, connectEventStream } from "./api";

type Tab = "mirror" | "coach" | "decisions" | "approvals" | "vault" | "pair";

declare global {
  interface Window {
    lifeAgentDesktop?: {
      isDesktop: true;
      onNavigateTab: (cb: (tab: string) => void) => () => void;
      onQuickCapture: (cb: () => void) => () => void;
    };
  }
}

function DiffView({ diff }: { diff: string }) {
  return (
    <div className="diff-box">
      {diff.split("\n").map((line, i) => {
        const cls = line.startsWith("+") && !line.startsWith("+++")
          ? "diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "diff-del"
            : "";
        return (
          <div key={i} className={cls}>
            {line}
          </div>
        );
      })}
    </div>
  );
}

export function App() {
  const [tab, setTab] = useState<Tab>("mirror");
  const [dashboard, setDashboard] = useState<MirrorDashboard | null>(null);
  const [providerLabel, setProviderLabel] = useState<string>("");
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>("thread_chat");
  const [items, setItems] = useState<TurnItem[]>([]);
  const [streamDelta, setStreamDelta] = useState<string>("");
  const [chatInput, setChatInput] = useState<string>("");
  const [chatSpeed, setChatSpeed] = useState<"fast" | "deep">("fast");
  const [sending, setSending] = useState<boolean>(false);
  const [checkinNote, setCheckinNote] = useState<string>("");
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [approvals, setApprovals] = useState<DiffApproval[]>([]);
  const [vaultFiles, setVaultFiles] = useState<Array<{ path: string; source: string; size: number }>>([]);
  const [selectedFile, setSelectedFile] = useState<string>("profile/values.md");
  const [fileContent, setFileContent] = useState<string>("");
  const [kbQuery, setKbQuery] = useState<string>("");
  const [kbResults, setKbResults] = useState<Array<{ path: string; line: number; snippet: string }>>([]);

  // Decision Guard form state
  const [decTitle, setDecTitle] = useState("");
  const [decThesis, setDecThesis] = useState("");
  const [decExpected, setDecExpected] = useState("");
  const [decRisk, setDecRisk] = useState("");
  const [decDays, setDecDays] = useState(30);
  const [decChallenge, setDecChallenge] = useState<string | null>(null);
  const [pairing, setPairing] = useState<{ code: string; serverUrl: string; pairingUri: string; expiresAt: string } | null>(
    null,
  );
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const [obValues, setObValues] = useState("Financial freedom & compounding\nHealth & energy\nHonesty with reality");
  const [obVision, setObVision] = useState("");
  const [obAnti, setObAnti] = useState("Building tools while core goals stall");
  const [obOkrs, setObOkrs] = useState("Ship core milestone\nDaily skill compounding");
  const [obHabits, setObHabits] = useState("Daily Main Output\nCore Skill Practice");
  const chatInputRef = React.useRef<HTMLInputElement | null>(null);

  const refreshCore = async () => {
    const [h, d, t, decs, aprs, ob] = await Promise.all([
      api.health(),
      api.dashboard(),
      api.threads(),
      api.decisions(),
      api.approvals(),
      api.onboardingStatus(),
    ]);
    setProviderLabel(h.provider);
    setDashboard(d);
    setThreads(t.threads);
    setDecisions(decs.decisions);
    setApprovals(aprs.approvals);
    setNeedsOnboarding(ob.needsOnboarding);
  };

  useEffect(() => {
    void refreshCore();
    const disconnect = connectEventStream((ev) => {
      if (ev.event === "run.delta") {
        setStreamDelta((prev) => prev + ev.delta);
      } else if (ev.event === "item.created") {
        setStreamDelta("");
        if (ev.item.threadId === activeThreadId) {
          setItems((prev) => (prev.some((x) => x.id === ev.item.id) ? prev : [...prev, ev.item]));
        }
      } else if (ev.event === "checkin.updated" || ev.event === "approval.resolved") {
        void refreshCore();
      }
    });
    return disconnect;
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId) return;
    void api.threadItems(activeThreadId).then((res) => setItems(res.items));
  }, [activeThreadId]);

  useEffect(() => {
    if (tab !== "vault") return;
    void api.vaultFiles().then((r) => setVaultFiles(r.files));
    void api.vaultFile(selectedFile).then((r) => setFileContent(r.content)).catch(() => setFileContent(""));
  }, [tab, selectedFile]);

  useEffect(() => {
    const bridge = window.lifeAgentDesktop;
    if (!bridge) return;
    const offNav = bridge.onNavigateTab((next) => {
      if (["mirror", "coach", "decisions", "approvals", "vault", "pair"].includes(next)) {
        setTab(next as Tab);
      }
    });
    const offQuick = bridge.onQuickCapture(() => {
      setTab("coach");
      setTimeout(() => chatInputRef.current?.focus(), 50);
    });
    return () => {
      offNav();
      offQuick();
    };
  }, []);

  const handleAction = async (action: Parameters<typeof api.checkinAction>[0]) => {
    await api.checkinAction(action);
    await refreshCore();
  };

  const handleCheckinNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkinNote.trim()) return;
    await api.checkinText(checkinNote.trim());
    setCheckinNote("");
    await refreshCore();
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim() || sending) return;
    const text = chatInput.trim();
    setChatInput("");
    setSending(true);
    setStreamDelta("");
    try {
      await api.sendMessage(activeThreadId, text, chatSpeed);
      const updated = await api.threadItems(activeThreadId);
      setItems(updated.items);
    } finally {
      setSending(false);
      setStreamDelta("");
    }
  };

  const handleCreateDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decTitle.trim() || !decThesis.trim()) return;
    const res = await api.createDecision({
      title: decTitle.trim(),
      thesis: decThesis.trim(),
      expectedOutcome: decExpected.trim() || "待观察",
      keyRisk: decRisk.trim() || "待补充",
      reviewInDays: decDays,
      challengeWithCoach: false,
    });
    setDecChallenge(res.coachChallenge);
    setDecTitle("");
    setDecThesis("");
    setDecExpected("");
    setDecRisk("");
    await refreshCore();
  };

  const handleResolveApproval = async (id: string, decision: "approve" | "reject") => {
    await api.resolveApproval(id, decision);
    await refreshCore();
    const updated = await api.threadItems(activeThreadId);
    setItems(updated.items);
  };

  const handleKbSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbQuery.trim()) return;
    const res = await api.kbSearch(kbQuery.trim());
    setKbResults(res.citations);
  };

  const handleOnboardingSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await api.onboardingBootstrap({
      topValues: obValues.split("\n").map((s) => s.trim()).filter(Boolean),
      threeYearVision: obVision.trim() || "Build compounding career, capital, and skills.",
      antiIdentity: obAnti.trim() || "Busy without real output.",
      quarterlyObjectives: obOkrs.split("\n").map((s) => s.trim()).filter(Boolean),
      dailyHabits: obHabits.split("\n").map((s) => s.trim()).filter(Boolean),
      coachStyle: "direct_sharp",
    });
    await refreshCore();
  };

  const pendingApprovals = approvals.filter((a) => a.status === "pending");

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <h1>Life Agent</h1>
          <p>Self-Evolution OS · {providerLabel || "..."}</p>
        </div>
        <nav className="nav">
          <button className={tab === "mirror" ? "active" : ""} onClick={() => setTab("mirror")}>
            <span>Mirror</span>
            {dashboard && dashboard.anomalies.length > 0 && (
              <span className="pill warn">{dashboard.anomalies.length}</span>
            )}
          </button>
          <button className={tab === "coach" ? "active" : ""} onClick={() => setTab("coach")}>
            <span>Coach</span>
          </button>
          <button className={tab === "decisions" ? "active" : ""} onClick={() => setTab("decisions")}>
            <span>Decisions</span>
            {dashboard && dashboard.dueDecisions.length > 0 && (
              <span className="pill danger">{dashboard.dueDecisions.length}</span>
            )}
          </button>
          <button className={tab === "approvals" ? "active" : ""} onClick={() => setTab("approvals")}>
            <span>Approvals</span>
            {pendingApprovals.length > 0 && <span className="pill warn">{pendingApprovals.length}</span>}
          </button>
          <button className={tab === "vault" ? "active" : ""} onClick={() => setTab("vault")}>
            <span>Vault</span>
          </button>
          <button
            className={tab === "pair" ? "active" : ""}
            onClick={() => {
              setTab("pair");
              void api.createPairing().then(setPairing);
            }}
          >
            <span>Pair Mobile</span>
          </button>
        </nav>
      </aside>

      <main className="main">
        {needsOnboarding && (
          <form className="card" onSubmit={handleOnboardingSubmit}>
            <div className="card-title">
              <span>Welcome · Bootstrap Your Identity OS (Empty Vault Detected)</span>
              <span className="pill warn">2-min Setup</span>
            </div>
            <div className="grid-2">
              <textarea className="textarea" rows={3} value={obValues} onChange={(e) => setObValues(e.target.value)} placeholder="Core values (one per line)" />
              <textarea className="textarea" rows={3} value={obOkrs} onChange={(e) => setObOkrs(e.target.value)} placeholder="Quarterly OKRs (one per line)" />
            </div>
            <input className="input" value={obVision} onChange={(e) => setObVision(e.target.value)} placeholder="3-year identity vision (who do you want to become?)" />
            <div className="grid-2">
              <input className="input" value={obAnti} onChange={(e) => setObAnti(e.target.value)} placeholder="Anti-identity (what failure mode must the Coach call out?)" />
              <input className="input" value={obHabits} onChange={(e) => setObHabits(e.target.value)} placeholder="Core habits (one per line)" />
            </div>
            <div className="btn-row">
              <button className="btn primary" type="submit">
                Generate Identity OS Markdown Files
              </button>
            </div>
          </form>
        )}
        {tab === "mirror" && dashboard && (
          <>
            <div className="card">
              <div className="card-title">
                <span>
                  {dashboard.date} {dashboard.weekday} · 3-Second Evidence Check-in
                </span>
                <span className="pill ok">
                  Main {dashboard.habits.mainOutputDoneDays}/7 · English {dashboard.habits.englishDoneDays}/7
                </span>
              </div>
              <div className="btn-row">
                <button
                  className={`btn ${dashboard.habits.today.mainOutputDone ? "active" : ""}`}
                  onClick={() => void handleAction("toggle_main")}
                >
                  {dashboard.habits.today.mainOutputDone ? "✅" : "⬜"} Main Output (连 {dashboard.habits.mainOutputStreak} 天)
                </button>
                <button
                  className={`btn ${dashboard.habits.today.englishDone && dashboard.habits.today.englishMode !== "MVH" ? "active" : ""}`}
                  onClick={() => void handleAction("english_std")}
                >
                  🎧 英语标准
                </button>
                <button
                  className={`btn ${dashboard.habits.today.englishMode === "MVH" ? "active" : ""}`}
                  onClick={() => void handleAction("english_mvh")}
                >
                  ⚡ 英语 MVH
                </button>
                {(["A", "B", "C"] as const).map((r) => (
                  <button
                    key={r}
                    className={`btn ${dashboard.habits.today.rating === r ? "active" : ""}`}
                    onClick={() => void handleAction(`rate_${r}`)}
                  >
                    评级 {r}
                  </button>
                ))}
              </div>
              <form onSubmit={handleCheckinNote} className="btn-row">
                <input
                  className="input"
                  value={checkinNote}
                  onChange={(e) => setCheckinNote(e.target.value)}
                  placeholder="快速记一句今日交付 / 最大漂移 / 明日 Main Output..."
                />
                <button className="btn primary" type="submit">
                  写入日记
                </button>
              </form>
            </div>

            {dashboard.anomalies.length > 0 && (
              <div className="card">
                <div className="card-title">
                  <span>Mirror Alerts (Deterministic Reality Check)</span>
                  <span className="pill warn">{dashboard.anomalies.length} active</span>
                </div>
                {dashboard.anomalies.map((a, idx) => (
                  <div key={idx} className="cite">
                    [{a.kind}] {a.message}
                  </div>
                ))}
              </div>
            )}

            <div className="grid-2">
              <div className="card">
                <div className="card-title">
                  <span>Stated OKRs</span>
                  <span className="pill">okr/current.md</span>
                </div>
                {dashboard.okrs.map((o) => (
                  <div key={o.code} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <span>
                      <strong>{o.code}</strong> {o.title}
                    </span>
                    <span className={`pill ${o.stalledTwoWeeks ? "danger" : "ok"}`}>
                      {o.stalledTwoWeeks ? "2w stall" : `${o.progressValues[0] ?? 0}%`}
                    </span>
                  </div>
                ))}
              </div>

              <div className="card">
                <div className="card-title">
                  <span>Revealed Behavior (7d Read-Only Sensors)</span>
                  <span className="pill">Git + Codex</span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                  Codex today: {dashboard.sensors.aiUsage.codexThreadsToday} threads ·{" "}
                  {dashboard.sensors.aiUsage.codexTokensToday.toLocaleString()} tokens
                </div>
                {dashboard.sensors.gitActivity7d.length === 0 ? (
                  <div style={{ color: "var(--muted)", fontSize: 12.5 }}>No commits detected in last 7 days.</div>
                ) : (
                  dashboard.sensors.gitActivity7d.slice(0, 5).map((g) => (
                    <div key={g.repo} style={{ display: "flex", justifyContent: "space-between" }}>
                      <span>{g.repo}</span>
                      <span className="pill">{g.commits} commits</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="grid-2">
              <div className="card">
                <div className="card-title">
                  <span>30-Day Consistency Heatmap</span>
                  <span className="pill">
                    A:{dashboard.habits.ratings.A} B:{dashboard.habits.ratings.B} C:{dashboard.habits.ratings.C}
                  </span>
                </div>
                <div className="heatmap">
                  {dashboard.habits.history30d.map((pt) => {
                    const score = (pt.mainOutputDone ? 1 : 0) + (pt.englishDone ? 1 : 0);
                    return (
                      <div
                        key={pt.day}
                        title={`${pt.day} | Main:${pt.mainOutputDone ? "Y" : "N"} | Eng:${pt.englishDone ? "Y" : "N"} | ${pt.rating || "-"}`}
                        className={`heat-cell ${score === 2 ? "l2" : score === 1 ? "l1" : ""}`}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="card">
                <div className="card-title">
                  <span>Identity Evolution Timeline</span>
                  <span className="pill">git log profile/</span>
                </div>
                {dashboard.identityTimeline.slice(0, 5).map((c) => (
                  <div key={c.sha} style={{ fontSize: 12.5 }}>
                    <span className="pill">{c.date}</span> {c.subject}
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {tab === "coach" && (
          <div className="chat-layout">
            <div className="card">
              <div className="card-title">Threads</div>
              {threads.map((t) => (
                <button
                  key={t.id}
                  className={`btn ${activeThreadId === t.id ? "active" : ""}`}
                  style={{ textAlign: "left" }}
                  onClick={() => setActiveThreadId(t.id)}
                >
                  {t.title}
                </button>
              ))}
            </div>

            <div className="card">
              <div className="card-title">
                <span>Socratic Coach (Tier 1 + FTS5 Evidence)</span>
                <div className="btn-row">
                  <button className={`btn ${chatSpeed === "fast" ? "active" : ""}`} onClick={() => setChatSpeed("fast")}>
                    Fast
                  </button>
                  <button className={`btn ${chatSpeed === "deep" ? "active" : ""}`} onClick={() => setChatSpeed("deep")}>
                    Deep
                  </button>
                </div>
              </div>

              <div className="messages">
                {items.map((item) => {
                  if (item.type === "message") {
                    return (
                      <div key={item.id} className={`msg ${item.role}`}>
                        {item.text}
                      </div>
                    );
                  }
                  if (item.type === "tool_event") {
                    return (
                      <div key={item.id} className="cite">
                        🔎 {item.tool}: {item.summary} — {item.citations.map((c) => `${c.path}:${c.line}`).join(", ")}
                      </div>
                    );
                  }
                  if (item.type === "approval") {
                    return (
                      <div key={item.id} className="card">
                        <div className="card-title">
                          <span>DiffApproval · {item.path}</span>
                          <span className={`pill ${item.status === "approved" ? "ok" : "warn"}`}>{item.status}</span>
                        </div>
                        <div>{item.reason}</div>
                        <DiffView diff={item.diff} />
                        {item.status === "pending" && (
                          <div className="btn-row">
                            <button className="btn ok" onClick={() => void handleResolveApproval(item.approvalId, "approve")}>
                              Approve &amp; Commit
                            </button>
                            <button className="btn danger" onClick={() => void handleResolveApproval(item.approvalId, "reject")}>
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  }
                  return (
                    <div key={item.id} className="cite">
                      [{item.widget}] {JSON.stringify(item.payload).slice(0, 220)}
                    </div>
                  );
                })}
                {streamDelta && <div className="msg assistant">{streamDelta}</div>}
              </div>

              <form onSubmit={handleSendChat} className="btn-row">
                <input
                  ref={chatInputRef}
                  className="input"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="问教练一个判断、一次取舍，或复盘今天的漂移..."
                  disabled={sending}
                />
                <button className="btn primary" type="submit" disabled={sending}>
                  {sending ? "..." : "发送"}
                </button>
              </form>
            </div>
          </div>
        )}

        {tab === "decisions" && (
          <div className="grid-2">
            <form className="card" onSubmit={handleCreateDecision}>
              <div className="card-title">
                <span>Decision Guard (Auto T+N Calibration)</span>
                <span className="pill">decisions/</span>
              </div>
              <input className="input" placeholder="决策标题" value={decTitle} onChange={(e) => setDecTitle(e.target.value)} />
              <textarea className="textarea" rows={3} placeholder="核心论点（为什么这么判断？）" value={decThesis} onChange={(e) => setDecThesis(e.target.value)} />
              <input className="input" placeholder="预期结果（什么结果算对？）" value={decExpected} onChange={(e) => setDecExpected(e.target.value)} />
              <input className="input" placeholder="最大风险 / 证伪条件" value={decRisk} onChange={(e) => setDecRisk(e.target.value)} />
              <div className="btn-row">
                <select className="input" style={{ width: 150 }} value={decDays} onChange={(e) => setDecDays(Number(e.target.value))}>
                  <option value={7}>T+7 复盘</option>
                  <option value={30}>T+30 复盘</option>
                  <option value={90}>T+90 复盘</option>
                </select>
                <button className="btn primary" type="submit">
                  写入决策账本
                </button>
              </div>
              {decChallenge && <div className="msg assistant">{decChallenge}</div>}
            </form>

            <div className="card">
              <div className="card-title">
                <span>Decision Ledger</span>
                <span className="pill">{decisions.length} records</span>
              </div>
              {decisions.length === 0 ? (
                <div style={{ color: "var(--muted)" }}>暂无决策记录。重要取舍前花 30 秒记录，到期自动校准。</div>
              ) : (
                decisions.map((d) => (
                  <div key={d.id} className="cite" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <strong>{d.title}</strong>
                      <span className={`pill ${d.isDue ? "danger" : d.status === "reviewed" ? "ok" : ""}`}>
                        {d.isDue ? `DUE ${d.reviewAt}` : `${d.status} · ${d.reviewAt}`}
                      </span>
                    </div>
                    <div>论点：{d.thesis}</div>
                    {d.lesson && <div>复盘教训：{d.lesson}</div>}
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === "approvals" && (
          <div className="card">
            <div className="card-title">
              <span>Identity OS Diff Approvals</span>
              <span className="pill warn">{pendingApprovals.length} pending</span>
            </div>
            {approvals.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>暂无审批卡片。Agent 提议升级 values / principles / OKR 时会出现在这里。</div>
            ) : (
              approvals.map((a) => (
                <div key={a.id} className="card">
                  <div className="card-title">
                    <span>{a.path}</span>
                    <span className={`pill ${a.status === "approved" ? "ok" : a.status === "rejected" ? "danger" : "warn"}`}>
                      {a.status} {a.commitSha ? `(${a.commitSha})` : ""}
                    </span>
                  </div>
                  <div>{a.reason}</div>
                  <DiffView diff={a.diff} />
                  {a.status === "pending" && (
                    <div className="btn-row">
                      <button className="btn ok" onClick={() => void handleResolveApproval(a.id, "approve")}>
                        Approve &amp; Git Commit
                      </button>
                      <button className="btn danger" onClick={() => void handleResolveApproval(a.id, "reject")}>
                        Reject
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {tab === "vault" && (
          <div className="grid-2">
            <div className="card">
              <div className="card-title">Vault FTS5 Search &amp; Files</div>
              <form onSubmit={handleKbSearch} className="btn-row">
                <input className="input" value={kbQuery} onChange={(e) => setKbQuery(e.target.value)} placeholder="检索日记、决策、原则、运维手册..." />
                <button className="btn primary" type="submit">
                  检索
                </button>
              </form>
              {kbResults.map((r, i) => (
                <div key={i} className="cite" style={{ cursor: "pointer" }} onClick={() => setSelectedFile(r.path)}>
                  <strong>{r.path}:{r.line}</strong> — {r.snippet}
                </div>
              ))}
              <div style={{ maxHeight: 340, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
                {vaultFiles.map((f) => (
                  <button
                    key={f.path}
                    className={`btn ${selectedFile === f.path ? "active" : ""}`}
                    style={{ textAlign: "left", fontSize: 12 }}
                    onClick={() => setSelectedFile(f.path)}
                  >
                    {f.path}
                  </button>
                ))}
              </div>
            </div>
            <div className="card">
              <div className="card-title">{selectedFile}</div>
              <div className="diff-box" style={{ maxHeight: "70vh", overflowY: "auto" }}>
                {fileContent || "(empty)"}
              </div>
            </div>
          </div>
        )}

        {tab === "pair" && (
          <div className="card">
            <div className="card-title">
              <span>Pair Mobile App (Tailscale / LAN · 5-Min One-Time Code)</span>
              <button className="btn primary" onClick={() => void api.createPairing().then(setPairing)}>
                刷新配对码
              </button>
            </div>
            {pairing ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div>
                  Server URL: <code>{pairing.serverUrl}</code>
                </div>
                <div style={{ fontSize: 28, fontWeight: 700, letterSpacing: "0.18em", color: "var(--accent)" }}>
                  {pairing.code}
                </div>
                <div className="cite">Pairing URI: {pairing.pairingUri}</div>
                <div style={{ fontSize: 12, color: "var(--muted)" }}>
                  在移动端 App 输入 Server URL（推荐 Tailscale 地址）与 6 位一次性配对码，即可换取设备专属 Token。有效期至 {pairing.expiresAt}。
                </div>
              </div>
            ) : (
              <div style={{ color: "var(--muted)" }}>点击「刷新配对码」生成一次性配对信息。</div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
