import React, { useEffect, useMemo, useState } from "react";
import {
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import type { CheckinAction, Decision, DiffApproval, MirrorDashboard, TurnItem } from "@life-agent/protocol";
import { MobileAgentClient } from "./src/client";

type MobileTab = "today" | "coach" | "decisions" | "approvals" | "pair";

export default function App() {
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:8787");
  const [pairCode, setPairCode] = useState("");
  const [token, setToken] = useState("");
  const [tab, setTab] = useState<MobileTab>("today");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [queuedCount, setQueuedCount] = useState(0);

  const [dashboard, setDashboard] = useState<MirrorDashboard | null>(null);
  const [checkinNote, setCheckinNote] = useState("");
  const [chatItems, setChatItems] = useState<TurnItem[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [speed, setSpeed] = useState<"fast" | "deep">("fast");
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [approvals, setApprovals] = useState<DiffApproval[]>([]);

  const [decTitle, setDecTitle] = useState("");
  const [decThesis, setDecThesis] = useState("");
  const [decRisk, setDecRisk] = useState("");

  const client = useMemo(() => new MobileAgentClient({ serverUrl, token }), [serverUrl, token]);

  const syncAll = async () => {
    try {
      await client.flushOfflineQueue();
      setQueuedCount(await client.queue.pendingCount());
      const [d, itemsRes, decRes, aprRes] = await Promise.all([
        client.dashboard(),
        client.threadItems("thread_chat"),
        client.decisions(),
        client.approvals(),
      ]);
      setDashboard(d);
      setChatItems(itemsRes.items);
      setDecisions(decRes.decisions);
      setApprovals(aprRes.approvals);
      setStatusMsg("");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Offline mode");
    }
  };

  useEffect(() => {
    void syncAll();
  }, [client]);

  const onCheckinAction = async (action: CheckinAction) => {
    const res = await client.checkinAction(action);
    setQueuedCount(await client.queue.pendingCount());
    if (res.queued) setStatusMsg("已暂存离线队列，恢复网络后自动同步");
    else await syncAll();
  };

  const onSubmitNote = async () => {
    if (!checkinNote.trim()) return;
    const res = await client.checkinText(checkinNote.trim());
    setCheckinNote("");
    setQueuedCount(await client.queue.pendingCount());
    if (!res.queued) await syncAll();
  };

  const onSendChat = async () => {
    if (!chatInput.trim()) return;
    const text = chatInput.trim();
    setChatInput("");
    try {
      await client.sendMessage("thread_chat", text, speed);
      await syncAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "发送失败");
    }
  };

  const onCreateDecision = async () => {
    if (!decTitle.trim() || !decThesis.trim()) return;
    await client.createDecision({
      title: decTitle.trim(),
      thesis: decThesis.trim(),
      expectedOutcome: "T+30 校准验证",
      keyRisk: decRisk.trim() || "待补充",
      reviewInDays: 30,
      challengeWithCoach: false,
    });
    setDecTitle("");
    setDecThesis("");
    setDecRisk("");
    await syncAll();
  };

  const onPair = async () => {
    try {
      const paired = await client.pairWithCode(serverUrl, pairCode.trim());
      setToken(paired.token);
      setPairCode("");
      setTab("today");
      setStatusMsg("配对成功");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "配对失败");
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Text style={styles.title}>Life Agent</Text>
        <View style={styles.row}>
          {queuedCount > 0 && <Text style={styles.badgeWarn}>Offline Q: {queuedCount}</Text>}
          <TouchableOpacity onPress={() => void syncAll()}>
            <Text style={styles.badge}>Sync</Text>
          </TouchableOpacity>
        </View>
      </View>

      {statusMsg ? <Text style={styles.statusBanner}>{statusMsg}</Text> : null}

      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
        {tab === "today" && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                {dashboard ? `${dashboard.date} ${dashboard.weekday} · 3s Check-in` : "3s Evening Check-in"}
              </Text>
              <View style={styles.wrapRow}>
                <TouchableOpacity style={styles.btn} onPress={() => void onCheckinAction("toggle_main")}>
                  <Text style={styles.btnText}>
                    {dashboard?.habits.today.mainOutputDone ? "✅" : "⬜"} Main Output
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.btn} onPress={() => void onCheckinAction("english_std")}>
                  <Text style={styles.btnText}>🎧 英语标准</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.btn} onPress={() => void onCheckinAction("english_mvh")}>
                  <Text style={styles.btnText}>⚡ MVH</Text>
                </TouchableOpacity>
                {(["A", "B", "C"] as const).map((r) => (
                  <TouchableOpacity key={r} style={styles.btn} onPress={() => void onCheckinAction(`rate_${r}`)}>
                    <Text style={styles.btnText}>评级 {r}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <TextInput
                style={styles.input}
                placeholder="一句话记今日交付 / 漂移..."
                placeholderTextColor="#7b869c"
                value={checkinNote}
                onChangeText={setCheckinNote}
              />
              <TouchableOpacity style={styles.primaryBtn} onPress={() => void onSubmitNote()}>
                <Text style={styles.primaryBtnText}>写入今日证据</Text>
              </TouchableOpacity>
            </View>

            {dashboard && dashboard.anomalies.length > 0 && (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Mirror Reality Alerts</Text>
                {dashboard.anomalies.map((a, i) => (
                  <Text key={i} style={styles.alertText}>
                    • {a.message}
                  </Text>
                ))}
              </View>
            )}
          </>
        )}

        {tab === "coach" && (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Pocket Socratic Coach</Text>
              <TouchableOpacity onPress={() => setSpeed(speed === "fast" ? "deep" : "fast")}>
                <Text style={styles.badge}>{speed.toUpperCase()}</Text>
              </TouchableOpacity>
            </View>
            {chatItems.map((it) =>
              it.type === "message" ? (
                <View key={it.id} style={[styles.msg, it.role === "user" ? styles.msgUser : styles.msgBot]}>
                  <Text style={styles.msgText}>{it.text}</Text>
                </View>
              ) : null,
            )}
            <TextInput
              style={styles.input}
              placeholder="问教练或记录此刻盲区..."
              placeholderTextColor="#7b869c"
              value={chatInput}
              onChangeText={setChatInput}
            />
            <TouchableOpacity style={styles.primaryBtn} onPress={() => void onSendChat()}>
              <Text style={styles.primaryBtnText}>发送</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === "decisions" && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Decision Guard (T+30)</Text>
            <TextInput
              style={styles.input}
              placeholder="决策标题"
              placeholderTextColor="#7b869c"
              value={decTitle}
              onChangeText={setDecTitle}
            />
            <TextInput
              style={styles.input}
              placeholder="核心论点（为什么这么判断？）"
              placeholderTextColor="#7b869c"
              value={decThesis}
              onChangeText={setDecThesis}
            />
            <TextInput
              style={styles.input}
              placeholder="最大风险 / 证伪条件"
              placeholderTextColor="#7b869c"
              value={decRisk}
              onChangeText={setDecRisk}
            />
            <TouchableOpacity style={styles.primaryBtn} onPress={() => void onCreateDecision()}>
              <Text style={styles.primaryBtnText}>写入决策账本</Text>
            </TouchableOpacity>
            {decisions.map((d) => (
              <View key={d.id} style={styles.subCard}>
                <Text style={styles.msgText}>{d.title}</Text>
                <Text style={styles.muted}>
                  {d.isDue ? `DUE ${d.reviewAt}` : `${d.status} · ${d.reviewAt}`}
                </Text>
              </View>
            ))}
          </View>
        )}

        {tab === "approvals" && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Identity Diff Approvals</Text>
            {approvals.length === 0 ? (
              <Text style={styles.muted}>暂无待审批的身份/原则变更。</Text>
            ) : (
              approvals.map((a) => (
                <View key={a.id} style={styles.subCard}>
                  <Text style={styles.msgText}>
                    {a.path} ({a.status})
                  </Text>
                  <Text style={styles.muted}>{a.reason}</Text>
                  {a.status === "pending" && (
                    <View style={styles.wrapRow}>
                      <TouchableOpacity
                        style={styles.primaryBtn}
                        onPress={() => void client.resolveApproval(a.id, "approve").then(syncAll)}
                      >
                        <Text style={styles.primaryBtnText}>Approve &amp; Commit</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.btn}
                        onPress={() => void client.resolveApproval(a.id, "reject").then(syncAll)}
                      >
                        <Text style={styles.btnText}>Reject</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              ))
            )}
          </View>
        )}

        {tab === "pair" && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Pair with Desktop / Server</Text>
            <TextInput
              style={styles.input}
              placeholder="Server URL (e.g. http://100.x.y.z:8787)"
              placeholderTextColor="#7b869c"
              value={serverUrl}
              onChangeText={setServerUrl}
              autoCapitalize="none"
            />
            <TextInput
              style={styles.input}
              placeholder="6-digit pairing code"
              placeholderTextColor="#7b869c"
              value={pairCode}
              onChangeText={setPairCode}
              keyboardType="number-pad"
            />
            <TouchableOpacity style={styles.primaryBtn} onPress={() => void onPair()}>
              <Text style={styles.primaryBtnText}>完成配对</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      <View style={styles.tabBar}>
        {(["today", "coach", "decisions", "approvals", "pair"] as const).map((t) => (
          <TouchableOpacity key={t} style={styles.tabBtn} onPress={() => setTab(t)}>
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>{t}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0b0d12" },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#242c3d",
  },
  title: { color: "#e8ecf4", fontSize: 17, fontWeight: "700" },
  row: { flexDirection: "row", gap: 8, alignItems: "center" },
  rowBetween: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  wrapRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  badge: { color: "#6aa6ff", fontSize: 12, fontWeight: "600" },
  badgeWarn: { color: "#f5b942", fontSize: 12, fontWeight: "600" },
  statusBanner: { color: "#f5b942", paddingHorizontal: 16, paddingTop: 8, fontSize: 12 },
  body: { flex: 1 },
  bodyContent: { padding: 14, gap: 12 },
  card: {
    backgroundColor: "#121620",
    borderColor: "#242c3d",
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 10,
  },
  subCard: {
    backgroundColor: "#181e2b",
    borderColor: "#242c3d",
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  cardTitle: { color: "#8b95aa", fontSize: 12, fontWeight: "700", textTransform: "uppercase" },
  btn: {
    backgroundColor: "#181e2b",
    borderColor: "#242c3d",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  btnText: { color: "#e8ecf4", fontSize: 13 },
  primaryBtn: {
    backgroundColor: "rgba(106,166,255,0.2)",
    borderColor: "#6aa6ff",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    alignItems: "center",
  },
  primaryBtnText: { color: "#e8ecf4", fontWeight: "600", fontSize: 13 },
  input: {
    backgroundColor: "#0b0d12",
    borderColor: "#242c3d",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: "#e8ecf4",
    fontSize: 14,
  },
  alertText: { color: "#f5b942", fontSize: 13, lineHeight: 19 },
  msg: { padding: 10, borderRadius: 10, borderWidth: 1, borderColor: "#242c3d" },
  msgUser: { backgroundColor: "rgba(106,166,255,0.16)", borderColor: "#6aa6ff" },
  msgBot: { backgroundColor: "#181e2b" },
  msgText: { color: "#e8ecf4", fontSize: 13.5 },
  muted: { color: "#8b95aa", fontSize: 12 },
  tabBar: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: "#242c3d",
    backgroundColor: "#121620",
    paddingVertical: 10,
  },
  tabBtn: { flex: 1, alignItems: "center" },
  tabText: { color: "#8b95aa", fontSize: 12, textTransform: "capitalize" },
  tabTextActive: { color: "#6aa6ff", fontWeight: "700" },
});
