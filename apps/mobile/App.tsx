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
import type { Thread, TurnItem } from "@life-agent/protocol";
import { MobileAgentClient } from "./src/client";

export default function App() {
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:8787");
  const [token, setToken] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [showSessions, setShowSessions] = useState(false);
  const [showPair, setShowPair] = useState(false);

  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeId, setActiveId] = useState("");
  const [items, setItems] = useState<TurnItem[]>([]);
  const [input, setInput] = useState("");
  const [speed, setSpeed] = useState<"fast" | "deep">("fast");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const client = useMemo(() => new MobileAgentClient({ serverUrl, token }), [serverUrl, token]);

  const loadSessions = async () => {
    try {
      const res = await client.threads();
      setThreads(res.threads);
      if (!activeId && res.threads[0]) setActiveId(res.threads[0].id);
      setErrorMsg("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Disconnected");
    }
  };

  useEffect(() => {
    void loadSessions();
  }, [client]);

  useEffect(() => {
    if (!activeId) return;
    void client.threadItems(activeId).then((r) => setItems(r.items)).catch(() => {});
  }, [client, activeId]);

  const onNewSession = async () => {
    const { thread } = await client.createThread(`Session ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    setThreads((prev) => [thread, ...prev]);
    setActiveId(thread.id);
    setItems([]);
    setShowSessions(false);
  };

  const onDeleteSession = async (id: string) => {
    await client.deleteThread(id);
    const next = threads.filter((t) => t.id !== id);
    setThreads(next);
    if (activeId === id) setActiveId(next[0]?.id ?? "");
  };

  const onSend = async () => {
    const text = input.trim();
    if (!text || sending) return;
    let targetId = activeId;
    if (!targetId) {
      const { thread } = await client.createThread(text.slice(0, 24));
      setThreads((prev) => [thread, ...prev]);
      setActiveId(thread.id);
      targetId = thread.id;
    }
    setInput("");
    setSending(true);
    setErrorMsg("");
    try {
      await client.sendMessage(targetId, text, speed);
      const r = await client.threadItems(targetId);
      setItems(r.items);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Send failed");
    } finally {
      setSending(false);
    }
  };

  const onPair = async () => {
    try {
      const paired = await client.pairWithCode(serverUrl, pairCode.trim());
      setToken(paired.token);
      setPairCode("");
      setShowPair(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Pairing failed");
    }
  };

  const activeTitle = threads.find((t) => t.id === activeId)?.title ?? "Life Agent";

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <TouchableOpacity onPress={() => setShowSessions((v) => !v)}>
          <Text style={styles.headerBtn}>☰ Sessions</Text>
        </TouchableOpacity>
        <Text style={styles.title} numberOfLines={1}>
          {activeTitle}
        </Text>
        <TouchableOpacity onPress={() => void onNewSession()}>
          <Text style={styles.headerBtn}>+ New</Text>
        </TouchableOpacity>
      </View>

      {showSessions && (
        <View style={styles.drawer}>
          {threads.map((t) => (
            <View key={t.id} style={[styles.sessionRow, t.id === activeId && styles.sessionActive]}>
              <TouchableOpacity
                style={{ flex: 1 }}
                onPress={() => {
                  setActiveId(t.id);
                  setShowSessions(false);
                }}
              >
                <Text style={styles.sessionText}>{t.title}</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => void onDeleteSession(t.id)}>
                <Text style={styles.muted}>×</Text>
              </TouchableOpacity>
            </View>
          ))}
          <TouchableOpacity onPress={() => setShowPair((v) => !v)}>
            <Text style={styles.headerBtn}>{showPair ? "Hide Pairing" : "Pair Server"}</Text>
          </TouchableOpacity>
          {showPair && (
            <View style={{ gap: 8 }}>
              <TextInput
                style={styles.input}
                value={serverUrl}
                onChangeText={setServerUrl}
                placeholder="Server URL"
                placeholderTextColor="#7b869c"
                autoCapitalize="none"
              />
              <TextInput
                style={styles.input}
                value={pairCode}
                onChangeText={setPairCode}
                placeholder="6-digit code"
                placeholderTextColor="#7b869c"
                keyboardType="number-pad"
              />
              <TouchableOpacity style={styles.sendBtn} onPress={() => void onPair()}>
                <Text style={styles.sendBtnText}>Pair</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      )}

      {errorMsg ? <Text style={styles.error}>{errorMsg}</Text> : null}

      <ScrollView style={styles.messages} contentContainerStyle={{ padding: 14, gap: 10 }}>
        {items.map((it) => {
          if (it.type === "message") {
            return (
              <View key={it.id} style={[styles.bubble, it.role === "user" ? styles.userBubble : styles.botBubble]}>
                <Text style={styles.msgText}>{it.text}</Text>
              </View>
            );
          }
          if (it.type === "approval") {
            return (
              <View key={it.id} style={styles.botBubble}>
                <Text style={styles.muted}>
                  Diff Approval · {it.path} ({it.status})
                </Text>
                <Text style={styles.msgText}>{it.reason}</Text>
                {it.status === "pending" && (
                  <View style={{ flexDirection: "row", gap: 8, marginTop: 8 }}>
                    <TouchableOpacity
                      style={styles.sendBtn}
                      onPress={() => void client.resolveApproval(it.approvalId, "approve").then(() => loadSessions())}
                    >
                      <Text style={styles.sendBtnText}>Approve</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.pill}
                      onPress={() => void client.resolveApproval(it.approvalId, "reject").then(() => loadSessions())}
                    >
                      <Text style={styles.msgText}>Reject</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            );
          }
          return null;
        })}
      </ScrollView>

      <View style={styles.composer}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder="Message Life Agent..."
          placeholderTextColor="#7b869c"
          multiline
        />
        <View style={styles.composerBar}>
          <TouchableOpacity style={styles.pill} onPress={() => setSpeed(speed === "fast" ? "deep" : "fast")}>
            <Text style={styles.muted}>{speed.toUpperCase()}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.sendBtn} disabled={sending} onPress={() => void onSend()}>
            <Text style={styles.sendBtnText}>{sending ? "..." : "Send"}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0c0e12" },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#232a38",
  },
  title: { color: "#eaedf5", fontSize: 15, fontWeight: "600", flex: 1, textAlign: "center", marginHorizontal: 8 },
  headerBtn: { color: "#6aa6ff", fontSize: 13, fontWeight: "600" },
  drawer: {
    backgroundColor: "#101319",
    borderBottomWidth: 1,
    borderBottomColor: "#232a38",
    padding: 12,
    gap: 8,
  },
  sessionRow: { flexDirection: "row", alignItems: "center", padding: 8, borderRadius: 8 },
  sessionActive: { backgroundColor: "rgba(106,166,255,0.14)" },
  sessionText: { color: "#eaedf5", fontSize: 13.5 },
  messages: { flex: 1 },
  bubble: { padding: 11, borderRadius: 12, maxWidth: "88%", borderWidth: 1, borderColor: "#232a38" },
  userBubble: { alignSelf: "flex-end", backgroundColor: "rgba(106,166,255,0.16)", borderColor: "#6aa6ff" },
  botBubble: { alignSelf: "flex-start", backgroundColor: "#151922", padding: 11, borderRadius: 12 },
  msgText: { color: "#eaedf5", fontSize: 14, lineHeight: 20 },
  muted: { color: "#848fa4", fontSize: 12 },
  error: { color: "#f46868", paddingHorizontal: 14, paddingTop: 6, fontSize: 12 },
  composer: {
    padding: 12,
    borderTopWidth: 1,
    borderTopColor: "#232a38",
    backgroundColor: "#101319",
    gap: 8,
  },
  composerBar: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  input: {
    backgroundColor: "#0c0e12",
    borderColor: "#232a38",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    color: "#eaedf5",
    fontSize: 14,
  },
  pill: {
    borderColor: "#232a38",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  sendBtn: {
    backgroundColor: "#6aa6ff",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  sendBtnText: { color: "#09101d", fontWeight: "700", fontSize: 13 },
});
