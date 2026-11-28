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
  - [x] Whisper STT adapter (`/audio/transcriptions` or local `whisper-cli`)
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

### M4 — Desktop Client (`apps/desktop`: Electron Shell) ✅
- [x] Electron wrapper loading `apps/web` + auto-spawning/attaching to local `apps/server`
- [x] Global quick-capture shortcut (`Cmd+Shift+L`) bridged to Web client Coach input
- [x] macOS menu bar tray + native OS notifications over `/v1/stream`
- [x] Mobile Device Pairing UI (`Pair Mobile` tab: 5-min one-time 6-digit code + `lifeagent://pair` URI → device bearer token)
- **Exit Gate:** `pnpm --filter @life-agent/desktop build` succeeds cleanly.

### M5 — Native Mobile App (`apps/mobile`: Expo React Native iOS/Android) ✅ (Core App + Offline Queue)
- [x] Shared `@life-agent/protocol` client + 6-digit pairing code → device bearer token flow
- [x] 3-second Evening Check-in screen + Pocket Socratic Coach + Decision Guard + Identity Diff Approvals
- [x] Offline idempotent FIFO mutation queue (`OfflineMutationQueue` with `clientRequestId` replay + Vitest coverage)
- [x] Server-side `/v1/voice/transcribe` Whisper STT endpoint (auto-files check-in / note / chat)
- [ ] On-device microphone recording (`expo-av`), native APNs push credentials, and Apple HealthKit bridge *(next native polish iteration)*
- **Exit Gate:** `pnpm --filter @life-agent/mobile build` typechecks cleanly and offline queue tests pass.

### M6 — Open-Source Release Polish ✅
- [x] Empty-vault interactive onboarding interview wizard (`GET /v1/onboarding/status`, `POST /v1/onboarding/bootstrap`, auto-shown Web setup card, Vitest coverage)
- [x] Multi-stage `Dockerfile` + `docker-compose.yml` for self-hosted VPS deployment
- [x] Optional thin Telegram adapter plugin (`adapters/telegram`)
- [x] Public-ready `README.md` covering Local, Electron, Expo Mobile, Docker, and Security

---

## Change Log
- **2026-11-28:** Initialized plan and completed M1 (`protocol`, `core`), M2 (`sensors`, `providers`, `server`), and M3 (`apps/web` Mirror Dashboard + Socratic Chat + Decisions + Approvals + Vault PWA). All builds & tests passing.
- **2026-11-28:** Completed M4 (`apps/desktop` Electron shell + tray + `Cmd+Shift+L` + native notifications + Mobile Pairing UI), Whisper STT endpoint, and M5 (`apps/mobile` Expo iOS/Android app + idempotent offline queue).
- **2026-11-28:** Completed M6 (empty-vault onboarding wizard, `Dockerfile` + `docker-compose.yml`, thin `adapters/telegram` plugin, public `README.md`, and live browser verification).
