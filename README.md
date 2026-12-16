# herdr-kylon-acp-router

Zero-LLM ACP (Agent Client Protocol) router that connects **Kylon** rooms and threads directly to persistent local [`herdr-core`](https://herdr.dev/core/) (`hc`) CLI coding agent sessions — supporting **Antigravity (`agy`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, and any terminal agent speaking [OSC 7501](https://herdr.dev/core/).

```mermaid
flowchart LR
    U["You (Kylon Mobile / Desktop)"] <-->|"Threads · Interactive Cards · Files"| K["Kylon External Agent (ACP)"]
    K <-->|"Zero-LLM Node.js Router"| R["herdr-kylon-acp-router"]
    R <-->|"hc JSON + Native JSONL Logs"| H["Local herdr-core (hc) Sessions"]
    H --> A1["Antigravity (agy)"]
    H --> A2["Claude Code (claude)"]
    H --> A3["Codex (codex)"]
    W["herdr-watchd (Optional Tier 2)"] -.->|"Async Push · Blocked-Dialog Cards"| U
    H -.-> W
```

## How to Organize Kylon Rooms & Projects

Before installing, here is the workspace layout this router is designed around:

```text
Your Kylon Workspace
├── #my-app-coding  (Private Room · Default Agent: Coding Chief)
│   ├── Main timeline      ──► Project Lobby (session directory + one-tap "New Chief" / mount card)
│   ├── Thread: chief-api  ──► Live Claude Code session in /Users/you/code/my-app
│   └── Thread: chief-ui   ──► Live Antigravity session in /Users/you/code/my-app
│
├── #another-repo-coding  (Private Room · Same Coding Chief agent)
│   ├── Main timeline      ──► Project Lobby for /Users/you/code/another-repo
│   └── Thread: chief-1    ──► Live Codex session in /Users/you/code/another-repo
│
└── #coding-ops  (Optional Private Room · Your Kylon AI agent + Coding Chief)
    └── Ask an AI teammate on the same machine to maintain this router or onboard new repos
```

Four rules make the whole system effortless:

1. **1 local Git repo = 1 Private Kylon Room**: Create a dedicated **private** room per project (e.g. `my-app-coding`). Keep it private because sessions run local shell commands in your repo.
2. **1 `Coding Chief` External Agent serves all your project rooms**: You only link `herdr-kylon-acp-router` **once**. Add that same agent to every project room and set it as the room's **default agent** so you never need to type `@Coding Chief`.
3. **Main timeline = Lobby; each Thread = 1 live `hc` session**: Sending `!new` (or any message) in a project room's main timeline opens the Lobby / "New Chief" card; tapping a model spins up a local `hc` session in that repo and opens a dedicated 1:1 thread for it. If you also use the optional Herdr app, **1 Kylon Room maps 1-to-1 to 1 Herdr Space**, and **1 Thread maps to 1 named Tab**.
4. **Adding a 2nd or 3rd repo takes 10 seconds**: Create a new private room, invite the same `Coding Chief` agent (set as room default), and run `npm run add-project` — no extra router process or second `kylon agent link`.

---

## Why This Exists

- **Zero extra LLM tokens in the bridge**: Pure Node.js ACP v1 server (`bin/herdr-acp-router.mjs`) with zero npm runtime dependencies. Every control command (`!new`, `!menu`, `!switch`, `!handover`, `!sessions`) executes deterministically in milliseconds.
- **Native JSONL transcript reading across all 3 CLIs**: Reads clean, untruncated Markdown directly from local native logs for **Antigravity** (`transcript_full.jsonl`), **Claude Code** (`~/.claude/projects/.../*.jsonl`, filtering mid-tool narration), and **Codex** (`~/.codex/sessions/.../rollout-*.jsonl`, preferring `final_answer`), with generic terminal-screen extraction as a universal fallback for any other CLI.
- **Card-first mobile UX**: Provider-first `!new` and `!switch` modals, a 4-action `!menu` thread control panel, 1-tap blocked-permission-dialog approval cards, and zero-skill 1-tap mount cards whenever a Chief spawns a new top-level session (never silently cluttering your room).
- **In-thread cross-model switching (`!switch`)**: Switch a live thread between `agy`, `claude`, and `codex` in place without losing context or creating a new thread. Extracts the outgoing model's latest compaction checkpoint + clean recent turns + git state directly from disk, parks the old session, and resumes incrementally when switching back.
- **Hard isolation by default**: Enforces `allowedUserIds` allowlisting, suppresses agent-to-agent loops, keeps secrets/webhooks outside git (`mode 0600`), and queues messages (`⏰`) while a Chief is busy unless you explicitly interrupt (`!now` / `!stop`).

---

## Prerequisites

| Dependency | Required? | What it is | Install |
| --- | --- | --- | --- |
| **Node.js 20+** | Required | Runtime for the router and watcher | [nodejs.org](https://nodejs.org/) or `brew install node` |
| **[`herdr-core`](https://herdr.dev/core/) (`hc`)** | Required | Open-source persistent terminal runtime for coding agents (CLI only — no GUI needed) | `curl -fsSL https://releases.herdr.dev/core/install.sh \| sh` |
| **Kylon CLI (`kylon`)** | Required | Connects your local ACP router to your Kylon workspace | `curl -fsSL https://api.kylon.io/install.sh \| sh` then `kylon login` |
| **Local Coding CLI** | Required (1+) | At least one of **Claude Code** (`claude`), **Antigravity** (`agy`), or **Codex** (`codex`) | Install and sign in to your preferred CLI(s) |
| **Herdr App (`herdr-app`)** | Optional | Native desktop/mobile GUI built on `herdr-core`; if installed, `!new` / `!switch` / mount cards auto-place sessions into a named Space tab | [herdr.dev](https://herdr.dev/) (skip if you only want Kylon + `hc`) |

> **Note on `herdr-core` vs Herdr App:** You only need the lightweight open-source **`herdr-core` (`hc`)** CLI to run this router. The Herdr desktop/mobile app is completely optional.

---

## Option A — Let Your Local Coding Agent Set It Up (Fastest)

If you already use **Claude Code**, **Antigravity**, or **Codex** on the machine that will host your sessions, clone this repo and paste this prompt into your agent:

```text
Clone https://github.com/yammaku/herdr-kylon-acp-router (or open this repo),
read docs/AGENT_SETUP.md, and set up Tier 1 (Core Bridge) for me on this machine.
Pause and ask me whenever browser login or a Kylon one-time agent link URL is needed.
Run `npm test` and `npm run doctor` at the end to verify everything is healthy.
```

The agent will follow [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md) step by step: check prerequisites with `npm run doctor -- --json`, generate `config/routes.json` via `npm run init`, help you link the Kylon External Agent, and optionally set up Tier 2 background push.

---

## Option B — Manual Setup

Setup is split into two tiers. **Start with Tier 1 (~2 minutes)** — you get full live chat, cards, attachments, `!new`, `!menu`, and `!switch` with zero background daemons or webhooks. Add Tier 2 later if you want proactive push notifications while you're away from your desk.

### Tier 1 — Core Bridge (~2 minutes)

#### Step 1 — Set up your Kylon Room & External Agent (in the Kylon app)

1. **Create a Private Room for your project** (for example, `my-app-coding`), and note its Room ID from the URL (`/workspaces/<workspaceId>/rooms/<roomId>`).
2. **Create one Custom (ACP) External Agent**: go to **Agents → Add External Agent → Custom (ACP)**, name it `Coding Chief`, and copy its **one-time Link URL** (keep it handy for Step 4).
3. **Add `Coding Chief` to `my-app-coding`** and set it as the room's **default agent** so you can send `!new`, `!sessions`, and thread messages without `@mentioning` it.

#### Step 2 — Clone and configure locally

1. **Clone the repository**:
   ```bash
   git clone https://github.com/yammaku/herdr-kylon-acp-router.git
   cd herdr-kylon-acp-router
   ```

2. **Run the setup wizard** (auto-detects `hc`, `kylon`, `agy`, `claude`, `codex`, and writes gitignored `config/routes.json` binding `my-app-coding` to your local Git repo):
   ```bash
   npm run init
   ```
   Need to find your Kylon IDs?
   - **Your Kylon user ID (`user_xxx`)**: run `kylon status` (or `kylon workspace member list --scope-workspace <workspaceId>`).
   - **Your Project Room ID**: copy the segment after `/rooms/` in the Kylon room URL, or run `kylon workspace room list --scope-workspace <workspaceId>`.
   - Prefer non-interactive setup? Run `node bin/herdr-acp-setup.mjs --help` for all CLI flags.

3. **Run the built-in doctor** to verify every Tier 1 check is green:
   ```bash
   npm run doctor
   ```

4. **Link the router to your `Coding Chief` External Agent** (paste the one-time Link URL from Step 1):
   ```bash
   kylon agent link --url "<YOUR_KYLON_AGENT_LINK_URL>" -- "$(command -v node)" "$(pwd)/bin/herdr-acp-router.mjs"
   ```

5. **Launch your first Chief in Kylon**:
   - Open `my-app-coding` (main timeline) and send `!new` (or `!sessions`).
   - Tap a platform button (**Antigravity / Claude Code / Codex**), pick model/effort/permission/name, then tap into the newly created thread and send your first task.

#### Adding a 2nd or 3rd Project Repo Later

You do **not** need another router instance or another `kylon agent link`. Just create another private room (e.g. `api-coding`), invite the same `Coding Chief` agent as default, and register the mapping:

```bash
npm run add-project -- \
  --room-id "<SECOND_ROOM_ID>" \
  --room-name "api-coding" \
  --repo "/path/to/your/second-repo"
```

Then send `!new` in `api-coding` — it immediately spawns sessions inside `/path/to/your/second-repo`.

### Tier 2 — Optional Background Push & Watchdog (+3 minutes)

Add Tier 2 when you want:
- Proactive thread pushes when a long turn or background subagent finishes later
- Automatic 1-tap approval cards when a terminal pauses on a confirmation prompt
- Async rich attachments (`KYLON_ATTACH` / `KYLON_HTML` / `KYLON_CARD`) and async 1-tap mount cards

1. **Create your local webhook config outside git** (`mode 0600`):
   ```bash
   mkdir -p ~/.config/herdr-acp-router
   cp config/webhooks.example.json ~/.config/herdr-acp-router/webhooks.json
   chmod 600 ~/.config/herdr-acp-router/webhooks.json
   ```
   Fill in your Kylon Webhook Automation URLs using the ready-to-use scripts in [`automation/`](automation/) (`chief-notify.ts` for `url`, `session-spawner.ts` for optional `spawnUrl`, and an external-agent rich-delivery webhook for `richUrl`).

2. **Start `herdr-watchd`**:
   - **macOS (`launchd`)**:
     ```bash
     node bin/herdr-acp-setup.mjs init --write-plist
     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.herdr.acp-watcher.plist
     ```
   - **Linux / foreground**:
     ```bash
     npm run watch
     ```
     (Or wrap `node /path/to/herdr-kylon-acp-router/bin/herdr-watchd.mjs` in a `systemd --user` unit.)

3. **Re-run `npm run doctor`** to confirm Tier 2 shows `[OK]`.

---

## Card-First Workflow & Commands (Zero-LLM)

All routine controls work via native mobile-friendly Kylon cards; CLI forms stay available as fallback:

| Command | Where to send | What it does |
| --- | --- | --- |
| `!new` | Project room main timeline | Opens 3 provider buttons (`Antigravity` / `Claude Code` / `Codex`) → instant modal (`Model → Effort → Permission → Optional Name`) → creates dedicated thread & places session in Herdr Space |
| `!new <name> [agy\|claude\|codex] [flags]` | Project room | Direct CLI form (`--model`, `--effort`, `--perm`) |
| `!sessions` / `!status` | Room or thread | Lists live `hc` sessions and thread bindings (main timeline includes persistent Lobby + mount card) |
| `!menu` / `!panel` | Session thread | Opens 4-action thread control card (Switch Model · Interrupt & Send · Fetch Full Reply · Stop Turn) |
| `!switch` | Session thread | Opens 3-provider model-switch card + handover preview; parks old session and carries native transcript context cleanly |
| `!switch <agy\|claude\|codex> [flags]` | Session thread | Direct CLI form (`--model`, `--effort`, `--perm`, `--fresh`, `--force`, or `!switch preview`) |
| `!open <name\|address> [title]` | Project room | Mounts an existing live `hc` session into a dedicated thread |
| `!handover` | Project room | Opens selection card (or `!handover <old> <new> [title]`) to archive an old thread and link its successor |
| `!last` / `!screen [lines]` | Session thread | Pulls the latest complete native reply (with cards/attachments) or raw terminal screen |
| `!now <prompt>` / `!stop` | Session thread | Interrupts a running turn immediately (`🔥`) or stops it cleanly without killing the session |
| `!keys <keys...>` | Session thread | Sends keystrokes (`!keys enter`, `!keys down enter`, `!keys esc`) to a blocked dialog |
| `!bind <target>` / `!unbind` / `!routes` | Thread / anywhere | Manages thread-to-session bindings |

### Zero-Skill 1-Tap Mount Cards

By default (`autoAttachNamedSessions: false`, `promptAttachNewSessions: true`), temporary helpers spawned by a Chief never clutter your Kylon room. Whenever a Chief spawns a brand-new live top-level named session (`parent == null`) in your repo, the router automatically attaches a 1-tap **"Mount as dedicated thread / Ignore"** card right below the reply — zero Kylon skills required on the agent side.

### Customizing Models

The `!new` and `!switch` modals ship with sensible defaults for `agy`, `claude`, and `codex`, and always let you override any model via `--model <id>` or an optional `providerCatalog` block in `config/routes.json`.

---

## Troubleshooting & Testing

- **Health check**: `npm run doctor` (add `-- --json` for machine-readable output).
- **Automated test suite** (zero impact on live sessions — runs against an isolated temporary `HERDR_DATA_DIR`):
  ```bash
  npm test
  ```

## Security

- **Allowlist enforcement**: `allowedUserIds` mechanically blocks unauthorized human callers before touching `hc`.
- **Anti-loop guard**: Agent and system messages are ignored by default unless explicitly opted in.
- **Secret hygiene**: `config/routes.json`, `.state/`, `.watches/`, `.watermarks/`, `.handoffs/`, and `logs/` are gitignored; webhook URLs live outside the repo in `~/.config/herdr-acp-router/webhooks.json` (`0600`).
- **Sensitive-file protection**: `KYLON_ATTACH` blocks `.env`, SSH keys, `.pem`, credentials, and token files automatically.

## License

[MIT](LICENSE)
