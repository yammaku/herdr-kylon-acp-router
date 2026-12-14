# herdr-kylon-acp-router

Zero-LLM ACP (Agent Client Protocol) router that connects Kylon rooms and threads directly to persistent local [`herdr-core`](https://herdr.dev/core/) (`hc`) CLI agent sessions — supporting **Antigravity (`agy`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, and any terminal agent speaking OSC 7501.

## Highlights

- **Zero extra LLM tokens in the bridge**: Pure Node.js ACP v1 server (`bin/herdr-acp-router.mjs`) talking directly to `hc` over JSON.
- **Agent-agnostic core**: Generic queue, reaction feedback (`👀` / `⏰` / `✅` / `🔥`), foreground-idle detection, and blocked-permission-dialog 1-tap approval cards work across all CLI agents; CLI-specific transcript readers are isolated in adapters.
- **1-Session-1-Thread Project Lobby**: Keep a room's main timeline as a session directory while each live `hc` agent gets its own dedicated Kylon thread (`!new`, `!open`, `!handover`, `!bind`, `!sessions`).
- **In-Thread Cross-Model Switching (`!switch`)**: Switch a live thread between `agy`, `claude`, and `codex` without creating a new thread or asking an out-of-quota model to write a handover doc. Extracts context directly from the outgoing CLI's native transcript (`jsonl`, inheriting its latest compaction checkpoint + clean post-compaction turns + live git/workspace state), parks the old session, injects a compact file pointer lazily on the next turn, and uses returning-provider deltas when switching back. Send bare `!switch` for a mobile-friendly native Kylon selection card (provider, reasoning effort, permission mode, reuse vs fresh, optional model).
- **Rich Bidirectional Media**: Inbound Kylon attachments are staged beside the terminal via `hc put`; outbound `KYLON_ATTACH`, `KYLON_HTML`, and `KYLON_CARD` directives upload local files and render inline HTML previews or interactive mobile cards automatically (both synchronously and asynchronously via `herdr-watchd`).
- **Hard Isolation by Default**: Enforces `allowedUserIds` allowlisting, suppresses agent-to-agent loops, keeps webhook credentials outside git (`~/.config/herdr-acp-router/webhooks.json`, mode `0600`), and never interrupts active foreground/background turns without explicit confirmation (`!now` / `!stop` / `--force`).

## Prerequisites

- Node.js 20+
- [`herdr-core`](https://herdr.dev/core/) (`hc`) installed and on `PATH`
- Kylon CLI (`kylon`) installed and authenticated for your workspace
- One or more local CLI agents (`agy`, `claude`, `codex`)

## Quick Start

1. **Create your local routing config** (gitignored):

   ```bash
   cp config/routes.example.json config/routes.json
   ```

   Edit `config/routes.json` with your Kylon `allowedUserIds`, `roomId`, `repoPath`, and binary paths (if not on `PATH`).

2. **Install the minimal agent bridge skill (optional but recommended)** so local CLI sessions know the `KYLON_ATTACH`, `KYLON_HTML`, and `KYLON_CARD` output conventions:

   ```bash
   mkdir -p ~/.agents/skills/coding-room-bridge
   cp templates/coding-room-bridge/SKILL.md ~/.agents/skills/coding-room-bridge/SKILL.md
   ```

3. **Link the router to your Kylon External Agent**:

   ```bash
   kylon agent link --url "<your-kylon-agent-link-url>" -- node /path/to/herdr-kylon-acp-router/bin/herdr-acp-router.mjs
   ```

4. **(Optional) Start the background watcher daemon (`herdr-watchd`)** for proactive async replies, background subagent updates, blocked-dialog approval cards, and auto-attaching new named sessions:

   - Run directly: `node bin/herdr-watchd.mjs`
   - Or configure macOS `launchd` using `templates/io.herdr.acp-watcher.plist.example`.
   - Webhook endpoints (optional, for proactive push and session spawning) live outside git at `~/.config/herdr-acp-router/webhooks.json` (mode `0600`). See `automation/` for ready-to-use Kylon Webhook Automation scripts.

## Control Commands (Zero-LLM)

Inside any linked room or session thread (card-first on mobile, CLI fallback always available):

- `!new` — Open an interactive Kylon provider-picker card in a Project Room (`agy` / `claude` / `codex`); tapping a provider opens an instant modal to pick model, reasoning effort, permission mode, and optional name (auto-normalized), then opens a ready-to-chat dedicated thread for your first prompt (also reachable directly from the persistent Project Lobby card).
- `!new <name> [agy|claude|codex] [--model <id>] [--effort <level>] [--perm <mode>] [task]` — Direct CLI form of `!new`.
- `!menu` / `!panel` — Inside any bound session thread, open a 4-action quick control card (Switch Model, Interrupt & Send New Prompt, Fetch Latest Full Reply, Stop Current Turn with confirmation).
- `!switch` — Open an interactive Kylon selection card to switch model (`agy` / `claude` / `codex`), reasoning effort, permission mode, or fresh vs returning-delta session in the same thread.
- `!switch <agy|claude|codex> [--model <id>] [--effort low|medium|high|xhigh|max] [--perm bypass|auto|edits|plan|ask] [--fresh] [--force]` — Direct CLI form of `!switch`.
- `!switch preview` — Dry-run context extraction and inspect quality/token estimate without switching.
- `!open <name|address> [title]` — Attach an existing live `hc` session to a dedicated thread.
- `!handover` / `!handover <old> <new> [title]` — Open an interactive selection card (or run directly) to archive the old session's thread, open a successor thread, and link both.
- `!sessions` / `!status` — Inspect live `hc` sessions and thread bindings (Project Room main timeline emits the persistent Lobby card).
- `!bind <name|address>` / `!unbind` / `!routes` — Manage thread-to-session bindings.
- `!last` / `!screen [lines]` — Pull the latest completed reply (with cards/attachments) or raw terminal screen.
- `!now <prompt>` / `!stop` / `!keys <keys...>` — Interrupt immediately, stop a turn, or send keys to a blocked dialog.

## Testing

```bash
npm test
```

Tests automatically run against an isolated temporary `HERDR_DATA_DIR` so live state, watches, watermarks, and handoffs are never touched.
