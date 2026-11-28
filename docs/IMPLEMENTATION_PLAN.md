# Life Agent Implementation Plan

_Created: 2026-11-28_
_Thesis: An open-source, local-first **Self-Evolution Personal Agent** (Client + Server + Mobile). External connections are strictly read-only **Context Sensors** to mirror objective reality — never outbound SaaS automation bloat._

---

## Architecture & Boundary Contract

- **Open-Source Software Repo:** `/Users/mark/GitHub/sydowma/life-agent` (`pnpm` + TypeScript monorepo, Node 24+, `node:sqlite`, Vitest)
- **Private Personal Vault:** Mounted exclusively via `VAULT_PATH` (e.g., `/Users/mark/GitHub/sydowma/sydow_assistant`). Zero personal data, paths, or prompts in this repo.
- **Storage Split:**
  - **Markdown + Git (`VAULT_PATH`):** Lifelong human-readable truth (`profile/`, `okr/`, `habits/`, `memory/YYYY-MM-DD.md`, `memory/YYYY-Www.md`, `decisions/`, `experiments/`, `patterns/`).
  - **SQLite (`~/.local/share/life-agent/state.sqlite3`, mode `0600`):** Ephemeral runtime state (Threads, Runs, monotonic `seq` TurnItems, Approval queue, FTS5 Vault index, Scheduler watermarks, Idempotency keys, Push device tokens).
- **Write Guardrails:**
  - Auto-writable: `memory/YYYY-MM-DD.md`, `memory/YYYY-Www.md`, `decisions/*.md`, `experiments/*.md`, `patterns/*.md`.
  - Protected (Approval Card required): `profile/*`, `okr/*`, `relationships/*` → Server emits `DiffApprovalCard`; user clicks Approve → atomic write + explicit-path `git commit`.
  - Forbidden (never read or write): `tmp/`, `.env*`, `*.key`, `*.pem`, `.git/`.

---

## Milestone Checklist & Exit Gates

### M1 — Monorepo Skeleton + Shared Protocol + Core Self-Evolution Engine ✅
- [x] Workspace setup (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `LICENSE`, `.env.example`, `README.md`)
- [x] `packages/protocol`: Zod schemas (`Thread`, `TurnItem`, `Checkin`, `Decision`, `Experiment`, `DiffApproval`, `MirrorDashboard`, `SensorSnapshot`, `ServerEvent`)
- [x] `packages/core`:
  - [x] `VaultDriver` (Tier 1/2/3 loader, `## 打卡` parser/writer, Decisions/Experiments CRUD, write guardrails, unified diff + explicit Git commit, `git log` Identity Evolution Timeline)
  - [x] `MirrorAnalyzer` (7d/30d habits, streaks, A/B/C distribution, 2-week OKR stall detector, due T+7/T+30/T+90 decisions, lingering commitments, stated-vs-revealed drift)
  - [x] `RuntimeStore` (`node:sqlite` WAL DB + FTS5 Vault search + monotonic `seq` event log + idempotency keys)
- **Exit Gate:** `pnpm build && pnpm test` passes 100% on fixture vaults + read-only verification against `VAULT_PATH`.

### M2 — Read-Only Context Sensors + Two-Speed Providers + Authoritative Server ✅
- [x] `packages/sensors`:
  - [x] Read-only Calendar sensor (macOS Calendar AppleScript fallback-safe)
  - [x] Read-only Git activity sensor (7-day commit distribution across local repos for stated-vs-revealed alignment)
  - [x] Read-only AI usage sensor (`~/.codex/state_5.sqlite`)
  - [x] Mobile energy summary ingester (`sleepHours`, `activeMinutes`, `energyScore`)
- [x] `packages/providers`:
  - [x] Two-speed streaming LLM router (`fast` vs `deep`: OpenAI-compatible HTTP [xAI Grok / OpenAI / OpenRouter], Anthropic HTTP, local `claude -p` CLI fallback)
  - [ ] Whisper STT adapter (`/audio/transcriptions` or local `whisper-cli`) *(scheduled with M5 Mobile Voice)*
- [x] `apps/server`:
  - [x] Hono HTTP API (`/v1/health`, `/v1/mirror/dashboard`, `/v1/threads`, `/v1/threads/:id/messages`, `/v1/checkin`, `/v1/decisions`, `/v1/decisions/:id/review`, `/v1/experiments`, `/v1/approvals`, `/v1/approvals/:id/resolve`, `/v1/vault/file`, `/v1/kb/search`, `/v1/sensors/ingest`, `/v1/devices/push-token`, `/v1/tick`)
  - [x] `WS /v1/stream?afterSeq=...` gapless-reconnect real-time event stream
  - [x] 4-cadence Evolution Scheduler + 30-min catch-up guard (`08:00`, `21:30`, Sunday `20:00`, T+30 decision wake-ups, anomaly alerts)
  - [x] Localhost-first bind (`127.0.0.1`) + bearer auth middleware (Tailscale-ready)
- **Exit Gate:** Automated integration tests for HTTP, WS replay, `DiffApproval` approve → Git commit, Decision T+30 wake-up + live smoke check against `VAULT_PATH`.

### M3 — Unified Web / PWA Client (`apps/web`) ✅
- [x] Minimalist dark React + Vite app (T3 Code aesthetic)
- [x] **Mirror Dashboard:** Today Focus + 1-tap `## 打卡` widget, Stated-vs-Revealed Git/Codex panel, Due T+30 Decisions, 30-day Habit & A/B/C heatmap, `git log profile/` Identity Evolution Timeline
- [x] **Socratic Thread Workspace:** Multi-thread streaming chat via WebSocket, clickable evidence citation chips, inline `DiffApprovalCard` (`Approve & Commit` / `Reject`)
- [x] **Decision Guard Form:** 30s capture → auto-scheduled T+7/T+30/T+90 review
- [x] **Vault Viewer + FTS5 Search** + **PWA Manifest** (installable to iPhone Home Screen over Tailscale)
- **Exit Gate:** Production Vite build succeeds; live end-to-end verification against running `apps/server`.

### M4 — Desktop Client (`apps/desktop`: Electron Shell)
- [ ] Electron wrapper loading `apps/web` + optional embedded/attached `apps/server` lifecycle
- [ ] Global quick-capture shortcut (`Cmd+Shift+L`)
- [ ] macOS menu bar tray + native notifications
- [ ] QR Device Pairing view (Tailscale URL + one-time pairing token / Passkey bootstrap)
- **Exit Gate:** Launches cleanly on macOS with tray, global shortcut, and live server sync.

### M5 — Native Mobile App (`apps/mobile`: Expo React Native iOS/Android)
- [ ] Shared `@life-agent/protocol` client + QR/Tailscale pairing
- [ ] 3-second Evening Check-in screen + Pocket Socratic Coach (streaming chat) + Decision Guard + Due T+30 Reviews + Face ID `DiffApprovalCard`
- [ ] Hold-to-talk Whisper voice capture (`expo-av`)
- [ ] Offline SQLite queue (`expo-sqlite` + `clientRequestId` idempotent replay)
- [ ] Native push notifications (APNs / Expo Push) + optional read-only Apple Health sleep/energy sync
- **Exit Gate:** Boots cleanly on iOS Simulator (`Xcode`) connected to local `apps/server`.

### M6 — Open-Source Release Polish
- [ ] Empty-vault interactive onboarding interview wizard
- [ ] Docker Compose for VPS deployment
- [ ] Optional Telegram thin adapter plugin
- [ ] Public README, demo screenshots, and clean initial open-source release tag

---

## Change Log
- **2026-11-28:** Initialized plan and completed M1 (`protocol`, `core`), M2 (`sensors`, `providers`, `server`), and M3 (`apps/web` Mirror Dashboard + Socratic Chat + Decisions + Approvals + Vault PWA). All builds & tests passing.
