# Life Agent — Self-Evolution Personal OS

An open-source, local-first **Self-Evolution Personal Agent** (Client + Server + Mobile) built on a **One Brain, Many Thin Surfaces** architecture.

Unlike automation agents focused on connecting dozens of outbound SaaS tools, **Life Agent** exists to accelerate **human self-evolution**:

- **Identity OS (`profile/`, `okr/`, `habits/`):** Versioned values, 3-year identity goals, operating principles, and quarterly OKRs stored as plain Markdown + Git (100% Obsidian-compatible).
- **Read-Only Context Sensors (`packages/sensors`):** External connections exist *only* to reflect objective reality (Calendar, Git work distribution, AI session usage, optional mobile energy/sleep) — eliminating self-deception.
- **Closed Evolution Loops (`packages/core`):**
  - **3-second Daily Evidence & Check-in** (`memory/YYYY-MM-DD.md` under `## 打卡`)
  - **Decision Ledger** (`decisions/`) with automatic `T+7 / T+30 / T+90` calibration wake-ups
  - **14-Day Personal Experiments** (`experiments/`) (`Hypothesis → Metric → Evidence → Keep / Kill / Mutate`)
  - **Inline `DiffApprovalCard`**: The agent never mutates your core identity files silently; it proposes line-level diffs that you explicitly approve & commit.

## Architecture

```text
life-agent/ (Public Open-Source Monorepo)
├── packages/protocol   Zod schemas & typed HTTP/WebSocket contract
├── packages/core       Vault Driver, Mirror Analyzer, Decision/Experiment engine, SQLite FTS5
├── packages/sensors    Read-only Context Sensors (Calendar, Git activity, AI usage, Energy)
├── packages/providers  Two-speed LLM router (Grok/OpenAI/Anthropic HTTP + Claude/Codex CLI + Whisper)
├── apps/server         Authoritative local/VPS Daemon (Hono + WebSocket + SQLite + Scheduler)
├── apps/web            Responsive Mirror Dashboard + Socratic Chat + Diff Approval (Desktop & Mobile PWA)
├── apps/desktop        Electron desktop shell (M4)
└── apps/mobile         Expo React Native iOS/Android app (M5)
```

Your personal data stays in a **separate private Markdown + Git repo** mounted via `VAULT_PATH`.

## Quickstart

```bash
pnpm install
cp .env.example .env
# Edit .env and set VAULT_PATH=/path/to/your/private-vault
pnpm build
pnpm test

# Terminal 1: Start authoritative Server/Daemon (:8787)
VAULT_PATH=/path/to/your/private-vault pnpm dev:server

# Terminal 2: Start Web / PWA client (:5173)
pnpm dev:web
```
