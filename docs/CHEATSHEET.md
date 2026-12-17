# Coding Chief Quick-Reference Cheat Sheet

Daily operations are **card-first** on mobile and desktop (zero extra LLM tokens); every command also has a CLI fallback.

## The 4 Core Cards

| Card Trigger | Where | What It Gives You |
| --- | --- | --- |
| `!new` (or Project Lobby button) | Project room main timeline | Pick platform (**Antigravity / Claude Code / Codex**) → instant modal (`Model → Effort → Permission → Optional Name`) → opens dedicated thread & places Herdr tab |
| `!menu` (or `!panel`) | Session thread | 4-in-1 thread control panel: **Switch Model · Interrupt & Send · Fetch Full Reply · Stop Turn** |
| `!switch` | Session thread | Switch live thread across Antigravity / Claude Code / Codex in place with native transcript handover + dry-run preview |
| `!handover` | Project room | Select old & new sessions to archive the old thread, open a successor thread, and link both |

---

## Common Workflows (Card-First, No Flags to Memorize)

| What you want to do | How to trigger | Where |
| --- | --- | --- |
| Launch a new Chief in this repo | Send `!new` (or tap a platform button on the Lobby card), configure `Model → Effort → Permission → Name`, then send your first prompt natively inside the new thread | Project room main timeline |
| Mount an existing or Chief-spawned local session | New top-level sessions spawned by a Chief automatically attach a **1-tap "Mount as dedicated thread / Ignore"** card below the reply — or send `!sessions` in the main timeline anytime | Session thread / main timeline |
| Interrupt, queue, fetch full reply, or stop | Send `!menu` and tap the action button | Session thread |
| Switch model mid-thread without losing context | Send `!switch` (or tap **Switch Model** in `!menu`) | Session thread |
| Approve a blocked terminal or sub-worker permission prompt | Tap **Approve / Deny / Cancel** on the automatic approval card — works for both the Chief itself and any blocked child/grandchild worker it spawned via `hc` (or send `!keys enter` / `!keys down enter` / `!keys esc` for the Chief itself) | Session thread |
| Onboard a brand-new Kylon project room to another local repo | Run `npm run onboard-room -- --workspace-id ... --room-id ... --room-name ... --repo-path ... --coding-chief-id ...` (or install `templates/onboard-coding-room/SKILL.md` and ask your ops agent inside the new room) | New project room |
| Archive an old Chief and hand over to a successor | Send `!handover` and confirm on the card | Project room |

---

## Full Command Reference (CLI Fallback)

| Command | Where | Action |
| --- | --- | --- |
| `!new` | Project room | Open 3-provider picker & instant modal to launch a new Chief |
| `!new <name> [agy\|claude\|codex] [flags] [task]` | Project room | Launch directly from CLI (`--model`, `--effort`, `--perm`) |
| `!sessions` / `!status` | Room or thread | List live `hc` sessions and thread bindings (main timeline includes persistent Lobby + mount card) |
| `!open <name\|address> [title]` | Project room | Attach any live local `hc` session (e.g. `chief1` or `t59`) to a dedicated thread |
| `!handover` / `!handover <old> <new> [title]` | Project room | Archive old thread, open successor thread, and post cross-links |
| `!menu` / `!panel` | Session thread | Open 4-action quick control card |
| `!switch` | Session thread | Open 3-provider model switcher & handover preview card |
| `!switch preview` | Session thread | Dry-run native transcript extraction and inspect token estimate without switching |
| `!switch <agy\|claude\|codex> [flags]` | Session thread | Switch provider in place; parks old session and resumes incrementally when switching back |
| `!bind <name\|address>` / `!unbind` | Session thread | Rebind current thread to a specific `hc` session, or unbind it |
| `!routes` | Anywhere | Show all `Thread → Session` bindings and live status |
| `!now <prompt>` | Session thread | Interrupt a busy Chief immediately (`🔥`) and run the new prompt |
| `!stop` | Session thread | Stop the current turn without destroying the session |
| `!last` | Session thread | Pull the latest completed native reply (including attachments and cards) |
| `!screen [lines]` | Session thread | View raw terminal output (default 40 lines, max 200) |
| `!keys <keys...>` | Session thread | Send raw keys to a blocked terminal dialog (e.g. `!keys down enter`, `!keys esc`) |
| `!help` | Anywhere | Print the text command summary in chat |

---

## Shared Parameters for `!new` and `!switch`

| Flag | Values & Notes |
| --- | --- |
| `--model <id>` | Override specific model ID (or customize defaults via `providerCatalog` in `config/routes.json`) |
| `--effort <level>` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, `max` |
| `--perm <mode>` | Permission mode: `bypass` (default for `agy` / `claude`), `auto`, `edits`, `plan`, `ask` |
| `--fresh` (`!switch` only) | Start a clean session instead of resuming a parked session of that provider |
| `--force` (`!switch` only) | Force-park and switch even if the current session is still running |

---

## Status Reactions & Runtime Rules

- **Reaction status lights**: `👀` working · `⏰` queued behind a busy turn · `✅` done · `🔥` interrupting (`!now` / `!stop`).
- **Queueing by default**: Sending a normal message while a Chief is busy queues it safely until the current turn finishes; only `!now`, `!stop`, or `!menu` interrupts.
- **Native transcript reading**: Antigravity (`transcript_full.jsonl`), Claude Code (filtering mid-tool narration), and Codex (`final_answer`) are read directly from local JSONL logs for clean, untruncated Markdown.
- **Rich agent output**: Local sessions can emit `KYLON_ATTACH: /abs/path`, `KYLON_HTML: /abs/path.html | Title`, or `KYLON_CARD_BEGIN ... KYLON_CARD_END` to render files, HTML previews, and interactive mobile cards natively inside the thread.
