# herdr-kylon-acp-router

**A harness of harnesses — command persistent local coding agents (`Antigravity`, `Claude Code`, `Codex`) from anywhere on your phone, natively inside Kylon.**

`herdr-kylon-acp-router` is a zero-LLM ACP (Agent Client Protocol) router that bridges **Kylon** rooms and threads directly to persistent local [`herdr-core`](https://herdr.dev/core/) (`hc`) terminal sessions. Your Mac or Linux workstation stays at home running real repos, build tools, simulators, and multi-machine SSH sub-workers — while you steer everything from Kylon's mobile and desktop UI with threads, interactive cards, inline HTML artifacts, file attachments, reaction status lights (`👀 / ⏰ / ✅ / 🔥`), and 1-tap permission approvals.

---

## Why This Stack? (The "Harness of Harnesses" Idea)

Each layer solves a problem the others don't:

### 1. Why `herdr-core` instead of a single official client (Claude Code / Antigravity / Codex)?
Serious engineering workflows increasingly need **multi-model, multi-harness collaboration** — for example, Antigravity (Gemini) doing deep architecture planning, Claude Code implementing across worktrees, and Codex reviewing or verifying, all able to stay alive persistently and message each other (`hc send`) across machines. Single-vendor official apps trap you inside one provider's silo. `herdr-core` is an open, lightweight **harness of harnesses** that runs all of them side by side in one persistent runtime.

### 2. Why Kylon on top of `herdr-core` instead of using a terminal UI directly?
Raw terminal UIs are an outdated interface for directing AI agents — **not just on a phone, but on desktop too**:
- **No modern input or rich interaction**: Terminals lack native voice input, force clunky `1` / `y` / arrow-key typing for permission prompts and structured choices, and make links awkward to click. In Kylon, you can dictate tasks by voice, tap **Approve / Deny** on a native card, and click straight into links or threads on both desktop and mobile.
- **No rich artifacts or inline media**: Terminals can't render interactive HTML reports, preview UI screenshots inline, or play back recorded demo videos. In Kylon, any local session can emit `KYLON_HTML`, `KYLON_ATTACH`, or `KYLON_CARD` and Kylon renders them **natively inside the thread**.
- **Clean Markdown threads, not terminal scrollback**: Instead of squinting through 200-column TUI box tables and terminal chrome, the router reads **native JSONL transcripts directly** for Antigravity, Claude Code (filtering mid-tool narrations), and Codex (`final_answer`).

### 3. Why Kylon + `herdr-core` instead of coding-only orchestrators (like Orca or T3 Code)?
Many people underestimate how powerful Kylon's underlying platform already is as a coding cockpit — its threads, native interactive cards, voice input, file/artifact previews, and desktop + mobile experience hold their own against dedicated coding wrappers like Orca or T3 Code.

More importantly, coding-only tools are built for **coding harnesses talking to other coding harnesses** inside an isolated developer silo. Putting your `herdr-core` coding fleet natively inside **Kylon moves coding into a completely different universe**, where everything in the Kylon ecosystem becomes composable with your engineering work:
- **Everyone and every agent in one workspace**: Bring your **human teammates** (co-founders, designers, PMs) and your **non-coding Kylon agents** (ops, research, customer support, content) into the same workspace as your local coding Chiefs — sharing files, threads, Automations, custom Apps, and decisions without copy-pasting between tools.
- **A Kylon Assistant Agent managing your coding setup**: Keep a regular Kylon workspace agent right alongside your coding sessions (e.g. in `#coding-ops`) to **install, debug, organize sessions, spin up new project rooms, or upgrade this router itself** — turning your entire multi-agent setup into a self-maintaining system.

### 4. Why a zero-LLM router instead of linking Claude Code / Codex / Antigravity directly as standard Kylon External Agents?

| Dimension | Direct Kylon External Agent | `herdr-kylon-acp-router` + `herdr-core` |
| --- | --- | --- |
| **Coding session purity** | Kylon injects full workspace rules, room policies, memory & multi-agent prompts into every coding turn | **100% pure native CLI session** — zero Kylon prompt bloat, zero extra bridge LLM tokens |
| **Multi-model switching** | Locked to one CLI/provider per agent | **Switch models in place (`!switch`)** across Antigravity, Claude Code, and Codex inside the *same* thread using native logs |
| **Persistence & takeover** | Tied to Kylon turns | Lives permanently in `herdr-core` (`hc`): survives restarts, auto-recovers (`--resume`) after host reboots without typing into bare shells, runs sub-workers, and lets you `hc attach` on desktop anytime |
| **Long builds & async work** | Easy to hit turn timeouts or miss background completions | Programmatic watcher (`herdr-watchd`) delivers background completions, rich files, and 1-tap approval cards automatically |

### Concrete "Aha Moment" Examples

- **Approve & review from your phone while travelling**: A Chief (or any sub-worker / reviewer it spawned via `hc`) hits a shell confirmation or folder-trust dialog → Kylon pushes a **1-tap Approve / Deny card** straight into the Chief's thread (with mechanical descendant ownership verification so clicks can never touch another Chief's terminal). You tap Approve; 5 minutes later it drops the rendered screenshots and a self-contained HTML comparison report directly into your thread.
- **Switch models mid-thread when you hit quota or want a second brain**: Antigravity finishes a first-principles architecture spec in a thread → you send `!switch`, tap **Claude Code** on the mobile card, and Claude takes over the **exact same thread** with the clean native handover context (and switching back later only sends the incremental delta).
- **Let your Kylon assistant run the plumbing**: You ask your regular Kylon agent in `#coding-ops` to inspect a stuck session, clean up old tabs, add a second local repo, or tweak a router rule — while your actual coding Chiefs stay focused purely on product code.

---

## How It Works & How Rooms Are Organized

```mermaid
flowchart LR
    U["You + Teammates (Kylon Mobile / Desktop)"] <-->|"Threads · Cards · HTML Artifacts · Files"| K["Kylon External Agent (Coding Chief)"]
    O["Your Kylon Ops / Workspace Agents"] -.->|"Collaborate · Maintain · Organize"| U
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
│   └── Your Kylon assistant installs, troubleshoots, organizes sessions & upgrades the router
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

Four simple conventions keep everything effortless:

1. **1 local Git repo = 1 Private Kylon Room**: Keep project coding rooms private since sessions run local commands on your machine.
2. **1 `Coding Chief` External Agent serves all your repos**: Link `herdr-kylon-acp-router` **once**. Invite that same `Coding Chief` into each project room and set it as the room's **default agent** so you never have to type `@Coding Chief`.
3. **Room main timeline = Lobby; each Thread = 1 live `hc` session**: Send `!new` (or any message) in the room timeline to launch or mount sessions; each Chief gets its own clean 1:1 thread. (With the optional Herdr app, **1 Kylon Room maps 1-to-1 to 1 Herdr Space**, and **1 Thread maps to 1 named Tab**.)
4. **Zero room clutter from sub-workers — with automatic popup bubbling**: Child workers spawned by a Chief (`parent != null`) stay hidden under their parent, and if any child (or grandchild) pauses on a permission or folder-trust dialog (`status = blocked`), `herdr-watchd` automatically bubbles a **1-tap Approve / Deny card** into the parent Chief's Kylon thread so you never have to walk back to the terminal. If a Chief spawns a brand-new live top-level named session (`parent == null`), the router never silently pollutes the room — it attaches a **1-tap "Mount as dedicated thread / Ignore"** card right below the reply (zero Kylon skills needed on the agent side).

---

## Fastest Setup (Recommended): Let Your Kylon Agent Set Up Everything

Nobody should have to hand-edit JSON files or launchd plists. If you already use Kylon with a local External Agent (Claude Code, Antigravity, or Codex running on your Mac/Linux machine):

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

Your agent follows [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md) end to end — installing missing prerequisites, discovering your Kylon IDs, generating `config/routes.json` via `npm run init`, linking the router, and verifying everything with `npm run doctor`. Adding a 2nd or 3rd repo later is a single deterministic command (`npm run onboard-room`, or one sentence inside the new room using the [`templates/onboard-coding-room/SKILL.md`](templates/onboard-coding-room/SKILL.md) skill template). For multi-agent sub-workers (writable implementers + read-only cross-model reviewers), see the starter pack in [`templates/herdr-core-templates/`](templates/herdr-core-templates/README.md).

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

> **`herdr-core` vs Herdr App:** Only the open-source **`herdr-core` (`hc`)** CLI is required. The Herdr GUI app is purely optional if you also like viewing your terminal spaces visually on desktop/mobile.

---

## Daily Cheat Sheet (Card-First Control)

See the full printable reference in **[`docs/CHEATSHEET.md`](docs/CHEATSHEET.md)**. The 4 commands you'll actually use day to day:

- **`!new`** *(Project room main timeline)* — Tap **Antigravity / Claude Code / Codex**, pick model/effort/permission/name in an instant modal, then send your first task inside the new thread.
- **`!sessions`** *(Project room main timeline)* — Show live sessions & one-tap mount / New Chief card.
- **`!menu`** *(Inside a Chief thread)* — 4-in-1 control card: Switch Model · Interrupt & Send · Fetch Full Reply · Stop Turn.
- **`!switch`** *(Inside a Chief thread)* — Switch live thread across `agy` / `claude` / `codex` in place with native transcript handover (or `!switch preview` to dry-run first).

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

No second router or second `kylon agent link` needed — create another private room, invite the same `Coding Chief` (and your ops agent if using Tier 2), and run:

- **Tier 1 (sync chat only)**:
  ```bash
  npm run add-project -- \
    --room-id "<SECOND_ROOM_ID>" \
    --room-name "api-coding" \
    --repo "/path/to/your/second-repo"
  ```
- **Tier 1 + Tier 2 (full one-command onboarding: Herdr Space + 3 webhook Automations + `webhooks.json` + `routes.json` + default agent + watcher reload)** — run from inside the target room (or install [`templates/onboard-coding-room/SKILL.md`](templates/onboard-coding-room/SKILL.md)):
  ```bash
  npm run onboard-room -- \
    --workspace-id "<WORKSPACE_ID>" \
    --room-id "<SECOND_ROOM_ID>" \
    --room-name "api-coding" \
    --repo-path "/path/to/your/second-repo" \
    --coding-chief-id "<CODING_CHIEF_AGENT_ID>" \
    --json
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
