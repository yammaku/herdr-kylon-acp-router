# herdr-kylon-acp-router

**Command persistent local coding agents from anywhere on your phone — natively inside Kylon.**

`herdr-kylon-acp-router` is a zero-LLM ACP (Agent Client Protocol) bridge that connects **Kylon** rooms and threads directly to persistent local [`herdr-core`](https://herdr.dev/core/) (`hc`) terminal sessions running **Antigravity (`agy`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, or any CLI agent speaking [OSC 7501](https://herdr.dev/core/).

Your Mac or workstation stays at home running full local repos, build toolchains, simulators, and multi-agent sub-workers — while you steer everything from Kylon's mobile and desktop UI with threads, interactive choice cards, inline HTML previews, file attachments, reaction status lights (`👀 / ⏰ / ✅ / 🔥`), and 1-tap permission approvals.

---

## Why This Exists (and Why Not Just Link a Coding CLI Directly to Kylon?)

Kylon already lets you link Claude Code, Codex, or Antigravity directly as a standard External Agent. That is great for general workspace work — **but for serious local software engineering, direct linking has real friction:**

| Dimension | Direct Kylon External Agent | `herdr-kylon-acp-router` + `herdr-core` |
| --- | --- | --- |
| **Coding agent context** | Kylon injects full workspace rules, room policies, memory & multi-agent instructions into every coding session | **100% pure native CLI session** — zero Kylon prompt bloat, zero extra bridge LLM tokens, minimal mental model |
| **Multi-model flexibility** | Locked to one CLI/provider per agent | **Switch models in place (`!switch`)** between Antigravity, Claude Code, and Codex inside the *same* thread using native local logs |
| **Persistence & takeover** | Tied to Kylon turns | Lives permanently in `herdr-core` (`hc`): survives restarts, spawns sub-workers, and lets you `hc attach` on desktop anytime |
| **Long builds & async work** | Easy to hit turn timeouts or lose background subagent outputs | Programmatic background watcher (`herdr-watchd`) pushes completions, rich files, and 1-tap blocked-dialog approval cards automatically |
| **Clean Markdown output** | Depends on terminal/harness wrapping | Reads **native JSONL transcripts directly** for Antigravity, Claude Code (filtering mid-tool narrations), and Codex (`final_answer`) |

At the same time, because your local sessions appear as **first-class rooms and threads inside Kylon**, you get the full power of the Kylon ecosystem:
- **Work from anywhere on mobile**: Kick off a new Chief with two taps (`!new`), approve a blocked shell command from a card, inspect screenshots/HTML previews inline, or switch providers mid-task when one hits rate limits.
- **Zero-friction multi-agent ecosystem**: Your local coding Chiefs sit right alongside your Kylon workspace agents (research, PM, design, ops) — making it natural to share files, review outputs, or have a Kylon agent on the same machine maintain this router and spin up new project rooms for you.

---

## How It Works & How Rooms Are Organized

```mermaid
flowchart LR
    U["You (Kylon Mobile / Desktop)"] <-->|"Threads · Interactive Cards · Files"| K["Kylon External Agent (Coding Chief)"]
    K <-->|"Zero-LLM Node.js Router"| R["herdr-kylon-acp-router"]
    R <-->|"hc JSON + Native JSONL Logs"| H["Local herdr-core (hc) Sessions"]
    H --> A1["Antigravity (agy)"]
    H --> A2["Claude Code (claude)"]
    H --> A3["Codex (codex)"]
    W["herdr-watchd (Optional Tier 2)"] -.->|"Async Push · Blocked-Dialog Cards"| U
    H -.-> W
```

### Recommended Kylon Workspace Layout

```text
Your Kylon Workspace
├── #coding-ops  (Private Room · Your existing local Kylon agent + Coding Chief)
│   └── Let your Kylon agent install, troubleshoot, and upgrade this router for you
│
├── #my-app-coding  (Private Room · Default Agent: Coding Chief)
│   ├── Main timeline      ──► Project Lobby (session list + one-tap "New Chief" / mount card)
│   ├── Thread: chief-api  ──► Live Claude Code session in /Users/you/code/my-app
│   └── Thread: chief-ui   ──► Live Antigravity session in /Users/you/code/my-app
│
└── #another-repo-coding  (Private Room · Same Coding Chief agent!)
    ├── Main timeline      ──► Project Lobby for /Users/you/code/another-repo
    └── Thread: chief-1    ──► Live Codex session in /Users/you/code/another-repo
```

Four simple conventions keep everything clean:

1. **1 local Git repo = 1 Private Kylon Room**: Keep project coding rooms private since sessions run commands on your machine.
2. **1 `Coding Chief` External Agent serves all your repos**: You only link `herdr-kylon-acp-router` **once**. Invite that same `Coding Chief` into each project room and set it as the room's **default agent** so you never have to type `@Coding Chief`.
3. **Room main timeline = Lobby; each Thread = 1 live `hc` session**: Send `!new` (or any message) in the room timeline to launch or mount sessions; every Chief gets its own clean 1:1 thread. (If you also use the optional Herdr app, **1 Kylon Room maps 1-to-1 to 1 Herdr Space**, and **1 Thread maps to 1 named Tab**.)
4. **Zero room clutter from sub-workers**: Child workers spawned by a Chief (`parent != null`) stay hidden under their parent. If a Chief spawns a brand-new live top-level named session (`parent == null`), the router does **not** silently create a room thread — instead it attaches a **1-tap "Mount as dedicated thread / Ignore"** card right below the reply. No Kylon skills required on the agent side.

---

## Fastest Setup (Recommended): Let Your Kylon Agent Set Up Everything

You don't need to hand-edit JSON files or launchd plists. If you already use Kylon with a local External Agent (Claude Code, Antigravity, or Codex running on your Mac/Linux machine):

1. **Create a private ops room in Kylon** (e.g. `#coding-ops`) and add your existing local Kylon agent to it.
2. **Paste this single prompt** into `#coding-ops` (or into any local Claude Code / Antigravity / Codex terminal on that machine):

```text
Clone https://github.com/yammaku/herdr-kylon-acp-router, read docs/AGENT_SETUP.md,
and set up herdr-kylon-acp-router for me from scratch on this machine.
Check prerequisites first, explain the room layout, create or map my first private project
coding room, and pause to ask me only when browser login or a Kylon External Agent
one-time link URL is needed. Verify with `npm test` and `npm run doctor` when done.
```

3. **Approve the one-time link**: When your agent asks, create a **Custom (ACP)** External Agent in Kylon (e.g. `Coding Chief`), paste its one-time Link URL back to your agent, and add `Coding Chief` as the default agent of your project room.

Your agent follows [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md) end to end — installing missing prerequisites, discovering your Kylon IDs, writing `config/routes.json` via `npm run init`, linking the router, and running `npm run doctor`. Whenever you want to add a 2nd or 3rd repo later, just ask your agent (or run `npm run add-project`).

---

## What Gets Installed (Prerequisites at a Glance)

Whether your agent installs them or you install them yourself, here is the entire dependency surface:

| Component | Required? | Purpose | Install |
| --- | --- | --- | --- |
| **Node.js 20+** | Required | Runs the zero-dependency ACP router & watcher | [nodejs.org](https://nodejs.org/) or `brew install node` |
| **[`herdr-core`](https://herdr.dev/core/) (`hc`)** | Required | Open-source persistent terminal runtime for coding agents (lightweight CLI — no GUI required) | `curl -fsSL https://releases.herdr.dev/core/install.sh \| sh` |
| **Kylon CLI (`kylon`)** | Required | Links your local ACP router to Kylon & uploads files/cards | `curl -fsSL https://api.kylon.io/install.sh \| sh` then `kylon login` |
| **Coding CLI Agent** | Required (1+) | At least one of **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **Codex (`codex`)** | Install & sign in to whichever CLI(s) you use |
| **Herdr App (`herdr-app`)** | Optional | Native desktop/mobile terminal GUI built on `herdr-core`; enables auto Space/Tab placement | [herdr.dev](https://herdr.dev/) (completely optional) |

> **`herdr-core` vs Herdr App:** Only the open-source **`herdr-core` (`hc`)** CLI is required. The Herdr GUI app is purely optional if you also like viewing your terminal spaces visually on Mac/iPhone.

---

## Daily Experience: Card-First Control from Mobile

Routine controls work via native interactive Kylon cards (zero LLM cost); CLI syntax is always available as a fallback:

| Command | Where to send | What it does |
| --- | --- | --- |
| `!new` | Project room main timeline | Opens 3 provider buttons (`Antigravity` / `Claude Code` / `Codex`) → instant modal (`Model → Effort → Permission → Optional Name`) → starts local `hc` session, creates dedicated thread & places Herdr tab |
| `!sessions` / `!status` | Room or thread | Lists live `hc` sessions & thread bindings (main timeline includes persistent Lobby + 1-tap mount card) |
| `!menu` / `!panel` | Session thread | Opens 4-action control card: Switch Model · Interrupt & Send · Fetch Full Reply · Stop Turn |
| `!switch` | Session thread | Opens 3-provider model-switch card + dry-run handover preview; extracts native local transcript context, parks old session, and resumes incrementally when switching back |
| `!handover` | Project room | Opens selection card to archive an old session's thread, open a successor thread, and link both |
| `!last` / `!screen [lines]` | Session thread | Pulls latest complete native reply (with cards/attachments) or raw terminal screen |
| `!now <prompt>` / `!stop` | Session thread | Interrupts a busy turn immediately (`🔥`) or stops it cleanly without destroying the session |
| `!keys <keys...>` | Session thread | Sends keystrokes (`!keys enter`, `!keys down enter`, `!keys esc`) to a blocked confirmation dialog |
| `!open` / `!bind` / `!unbind` / `!routes` | Room / thread | Direct CLI controls for mounting or rebinding existing `hc` sessions |

> **Customizing models:** `!new` and `!switch` ship with curated defaults for `agy`, `claude`, and `codex`, and support any custom model via `--model <id>` or an optional `providerCatalog` block in `config/routes.json`.

---

<details>
<summary><strong>Manual Setup (Step-by-Step Reference — Tier 1 Core & Tier 2 Background Push)</strong></summary>

Setup is split into two tiers. **Start with Tier 1 (~2 minutes)** — you get full live chat, cards, attachments, `!new`, `!menu`, and `!switch` with zero background daemons or webhooks. Add **Tier 2** later for proactive push notifications and blocked-dialog alerts.

### Tier 1 — Core Bridge (~2 minutes)

1. **In Kylon**:
   - Create a **Private Room** for your project (e.g. `my-app-coding`) and note its Room ID from `/workspaces/<wsId>/rooms/<roomId>`.
   - Go to **Agents → Add External Agent → Custom (ACP)**, name it `Coding Chief`, and copy its **one-time Link URL**.
   - Add `Coding Chief` to `my-app-coding` and set it as the room's **default agent**.
2. **Clone & configure locally**:
   ```bash
   git clone https://github.com/yammaku/herdr-kylon-acp-router.git
   cd herdr-kylon-acp-router
   npm run init
   npm run doctor
   ```
   (`kylon status` shows your user ID; `kylon workspace room list` lists room IDs. Run `node bin/herdr-acp-setup.mjs --help` for non-interactive flags.)
3. **Link to Kylon**:
   ```bash
   kylon agent link --url "<YOUR_KYLON_AGENT_LINK_URL>" -- "$(command -v node)" "$(pwd)/bin/herdr-acp-router.mjs"
   ```
4. **Verify**: Open `my-app-coding` in Kylon and send `!new` or `!sessions`.

### Adding a 2nd or 3rd Project Repo

No second router or second `kylon agent link` needed — create another private room, invite the same `Coding Chief` as default, and run:

```bash
npm run add-project -- \
  --room-id "<SECOND_ROOM_ID>" \
  --room-name "api-coding" \
  --repo "/path/to/your/second-repo"
```

### Tier 2 — Optional Background Push & Watchdog (+3 minutes)

Enables proactive thread push when long/background tasks finish, automatic 1-tap approval cards for blocked permission dialogs, and async rich attachments/mount cards:

1. **Create webhook config outside git (`mode 0600`)**:
   ```bash
   mkdir -p ~/.config/herdr-acp-router
   cp config/webhooks.example.json ~/.config/herdr-acp-router/webhooks.json
   chmod 600 ~/.config/herdr-acp-router/webhooks.json
   ```
   Create the optional Kylon Webhook Automations using [`automation/chief-notify.ts`](automation/chief-notify.ts), [`automation/session-spawner.ts`](automation/session-spawner.ts), and a room rich-delivery webhook, then paste their URLs into `webhooks.json`.
2. **Run `herdr-watchd`**:
   - **macOS (`launchd`)**:
     ```bash
     node bin/herdr-acp-setup.mjs init --write-plist
     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.herdr.acp-watcher.plist
     ```
   - **Linux / foreground**: `npm run watch` (or wrap in `systemd --user`).
3. **Verify**: `npm run doctor`.

</details>

---

## Testing & Security

- **Health check**: `npm run doctor` (add `-- --json` for machine-readable output).
- **Automated tests** (runs against an isolated temp `HERDR_DATA_DIR`, never touching live sessions):
  ```bash
  npm test
  ```
- **Security by construction**: `allowedUserIds` allowlist enforcement before touching `hc`; agent-to-agent anti-loop guard; local routing/state/logs gitignored; webhook URLs stored outside git (`0600`); `KYLON_ATTACH` blocks `.env`, SSH keys, `.pem`, credentials, and token files automatically.

## License

[MIT](LICENSE)
