# Life Agent — Self-Evolution Personal OS

An open-source, local-first **Self-Evolution Personal Agent** (**Desktop + Server + Mobile**) built on a **One Brain, Many Thin Surfaces** architecture.

Unlike automation agents focused on connecting dozens of outbound SaaS tools, **Life Agent** exists to accelerate **human self-evolution**:

- **Identity OS (`profile/`, `okr/`, `habits/`):** Versioned values, 3-year goals, operating principles, and quarterly OKRs stored as plain Markdown + Git (100% Obsidian-compatible).
- **Read-Only Context Sensors (`packages/sensors`):** External connections exist *only* to reflect objective reality (Calendar, Git work distribution, AI usage, mobile energy/sleep) — eliminating self-deception.
- **Closed Evolution Loops (`packages/core`):**
  - **3-second Daily Evidence & Check-in** (`memory/YYYY-MM-DD.md` under `## 打卡`)
  - **Decision Ledger** (`decisions/`) with automatic `T+7 / T+30 / T+90` calibration wake-ups
  - **14-Day Personal Experiments** (`experiments/`)
  - **Inline `DiffApprovalCard`:** The agent never silently mutates your core identity files — it proposes line-level diffs that you explicitly approve & commit.

---

## Monorepo Layout

```text
life-agent/                     # Public Open-Source Software Repo (zero personal data)
├── packages/protocol           # Zod schemas & typed HTTP/WebSocket contract
├── packages/core               # Vault Driver, Mirror Analyzer, Decisions/Experiments, SQLite FTS5
├── packages/sensors            # Read-only Context Sensors (Calendar, Git, Codex usage, Energy)
├── packages/providers          # Two-speed LLM router (Grok/OpenAI/Anthropic + Claude CLI) + Whisper STT
├── apps/server                 # Authoritative Daemon (Hono HTTP + WS /v1/stream + Scheduler + Pairing + Static PWA)
├── apps/web                    # Minimalist Mirror Dashboard, Socratic Chat, Decisions, Diff Approvals, Vault & PWA
├── apps/desktop                # Electron Desktop shell (Cmd+Shift+L quick capture, tray, native notifications)
├── apps/mobile                 # Expo React Native iOS/Android app (3s check-in, Pocket Coach, offline queue)
├── adapters/telegram           # Optional thin Telegram plugin forwarding to apps/server
├── Dockerfile & docker-compose.yml
└── docs/IMPLEMENTATION_PLAN.md
```

Your personal data lives in a **separate private Markdown + Git repo** mounted via `VAULT_PATH`.

---

## Quickstart

### 1. Local (Server + Web/PWA on a Single Port)

```bash
pnpm install
pnpm build
pnpm test

# Mount either an existing Obsidian vault or a fresh empty folder (triggers the 2-min Onboarding Wizard):
VAULT_PATH=/path/to/your/private-vault pnpm start:server
# Open http://127.0.0.1:8787
```

### 2. Desktop App (Electron)

```bash
pnpm approve-builds   # allow electron binary download once
VAULT_PATH=/path/to/your/private-vault pnpm dev:desktop
```

### 3. Mobile App (Expo iOS / Android)

```bash
pnpm dev:mobile
# In Desktop/Web UI, open "Pair Mobile" to generate a 6-digit one-time pairing code.
```

### 4. Self-Hosted VPS (Docker Compose)

```bash
cp .env.example .env
# Set VAULT_PATH, LIFE_AGENT_AUTH_TOKEN, and your LLM key in .env
docker compose up -d --build
```

---

## Security & Privacy Model

- **Localhost by default:** Server binds to `127.0.0.1:8787`. Connect remotely over **Tailscale** or HTTPS reverse proxy with `LIFE_AGENT_AUTH_TOKEN` + 6-digit device pairing (`POST /v1/pairing/create`).
- **Write guardrails:** Unattended/agent writes are restricted to `memory/`, `decisions/`, `experiments/`, and `patterns/`. Protected identity paths (`profile/*`, `okr/*`, `relationships/*`) require an explicit `DiffApprovalCard` confirmation. `tmp/`, `.env*`, `*.key`, and `*.pem` are strictly unreadable and unwritable.
- **Runtime isolation:** SQLite state & FTS5 cache live outside your vault (`~/.local/share/life-agent/state.sqlite3`, mode `0600`).

## License

MIT — see [LICENSE](LICENSE).
