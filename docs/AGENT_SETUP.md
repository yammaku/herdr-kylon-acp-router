# Agent-Assisted Setup Guide (`herdr-kylon-acp-router`)

This runbook is written for **either**:
- An **existing local Kylon External Agent** running inside a private ops room (e.g. `#coding-ops`) on the user's Mac/Linux machine — the smoothest path, since you can also inspect or create Kylon rooms via `kylon workspace` commands; **or**
- A **standalone local coding CLI** (**Claude Code**, **Antigravity (`agy`)**, **Codex**) running in a terminal on that machine.

Follow the phases in order; pause and ask the human **only** for browser authentication or Kylon web-UI steps you cannot perform locally (such as generating the one-time Custom ACP External Agent link URL).

> **Context for the user (why we set it up this way):** Instead of linking coding CLIs directly as standard Kylon agents (which injects Kylon's full workspace prompt into every coding session and locks each room to a single CLI), this zero-LLM router keeps local `herdr-core` sessions 100% pure while surfacing them natively in Kylon with threads, mobile cards, attachments, and in-thread cross-model `!switch`.

## Ground Rules

- Never store webhook URLs, tokens, or secrets inside the git repository. Put local routing in `config/routes.json` (gitignored) and optional Tier 2 webhooks in `~/.config/herdr-acp-router/webhooks.json` (mode `0600`).
- Never overwrite an existing `config/routes.json` without asking the user first.
- Verify every phase with `npm run doctor -- --json` instead of guessing.

---

## Phase 0 — Inspect the Machine

Run from the repository root:

```bash
npm run doctor -- --json
```

Inspect `detected` and `checks` to see what is already installed vs missing:
- `node`: requires Node.js 20+.
- `herdr-core` (`hc`): **required**.
- `kylon-cli` (`kylon`): **required**.
- `coding-clis`: at least one of `agy`, `claude`, `codex` is **required**.
- `herdr-app`: **optional** (only for Herdr Desktop/Mobile visual tab placement).

---

## Phase 1 — Install Missing Prerequisites

Only install what Phase 0 reported as missing:

1. **`herdr-core` (`hc`)** (macOS / Linux):
   ```bash
   curl -fsSL https://releases.herdr.dev/core/install.sh | sh
   ```
   Verify with `hc ls`. (On Windows PowerShell: `irm https://releases.herdr.dev/core/install.ps1 | iex`.)

2. **`kylon` CLI**:
   ```bash
   curl -fsSL https://api.kylon.io/install.sh | sh
   ```
   Check auth with `kylon status`. If not logged in, ask the user to run `kylon login` in their terminal (it opens browser OAuth).

3. **Coding CLI agent**:
   Ensure at least one of `claude`, `agy`, or `codex` is installed and signed in on this machine.

---

## Phase 2 — Plan the Kylon Room Layout & Gather 3 Facts

Explain the workspace layout briefly to the user so they know what is being created:
- **1 local Git repo = 1 Private Kylon Room** (e.g. `my-app-coding` → `/Users/<you>/code/my-app`). Private is strongly recommended since sessions run shell commands on this machine.
- **1 shared External Agent (`Coding Chief`) serves all project rooms** — link this router once, invite `Coding Chief` into each project room, and set it as the room's default agent.
- **Room main timeline = Project Lobby** (`!new` / `!sessions`); **each Thread = 1 live `hc` session** inside that repo.

Discover these values automatically via `kylon` CLI where possible, then confirm with the user:

1. **`userId`** (`allowedUserIds` allowlist, e.g. `user_xxx`):
   - Check `kylon status` or `kylon workspace member list --scope-workspace <workspaceId>`.
2. **`roomId` and `roomName`** (the private Kylon project coding room):
   - Check `kylon workspace room list --scope-workspace <workspaceId>`.
   - If the user doesn't have a coding room for this repo yet, either ask them to create a private room (e.g. `<repo>-coding`) in Kylon, or (with their permission) create it directly using `kylon workspace room create`.
3. **`repoPath`** (absolute path to the local Git repository on this machine, e.g. `/Users/<you>/code/my-app`).
4. *(Optional)* **`herdrSpaceId`**: If the user uses the Herdr Desktop/Mobile app (`herdr-app`) and wants `!new` / `!switch` / mounted sessions placed into a matching Space automatically (1 Kylon Room ↔ 1 Herdr Space), check `herdr-app do space.list` (if available) or leave empty `""`.

> **Onboarding a 2nd or 3rd repo later:** Do NOT re-run `init` or `kylon agent link`. Have the user add the existing `Coding Chief` agent to the new private room (as default agent), then run:
> ```bash
> npm run add-project -- --room-id "<ROOM_ID>" --room-name "<ROOM_NAME>" --repo "<ABS_REPO_PATH>"
> ```

---

## Phase 3 — Generate Local Config (`Tier 1`)

Run the non-interactive initializer (this auto-detects absolute binary paths for `hc`, `kylon`, `agy`, `claude`, `codex`, and `herdr-app`, and writes gitignored `config/routes.json` with mode `0600`):

```bash
node bin/herdr-acp-setup.mjs init \
  --user-id "<USER_ID>" \
  --room-id "<ROOM_ID>" \
  --room-name "<ROOM_NAME>" \
  --repo "<ABS_REPO_PATH>" \
  --preset "<agy|claude|codex>" \
  --install-skill
```

Add `--herdr-space "<SPACE_ID>"` if configured, or `--agent-mention "@YourAgentName"` if the user names their Kylon External Agent something other than `@Coding Chief`.

Run verification:

```bash
npm test
npm run doctor
```

Every **Tier 1** check must show `[OK]` before proceeding.

---

## Phase 4 — Link the ACP Router to Kylon

1. Ask the user to open Kylon → **Agents** → **Add External Agent (Custom / ACP)**, name it (e.g. `Coding Chief`), add it to the project coding room (optionally setting it as that room's default agent so they don't have to `@mention` it), and copy the **one-time Link URL**.
2. Run the exact link command printed by `init`:
   ```bash
   kylon agent link --url "<ONE_TIME_LINK_URL>" -- "$(command -v node)" "$(pwd)/bin/herdr-acp-router.mjs"
   ```
3. Verify Tier 1 live: ask the user to send `!sessions` or `!new` in their Kylon project room main timeline.
   - Expected result: the Project Lobby card appears with one-tap platform buttons (`Antigravity (Gemini)` / `Claude Code` / `Codex`).

**Tier 1 is now complete and fully usable.** Stop here unless the user also wants Tier 2 (proactive background push & blocked-dialog alerts).

---

## Phase 5 — Optional Tier 2 (Background Watcher & Webhooks)

Only configure this if the user wants:
- Proactive notifications when a long-running background turn or subagent finishes
- Automatic 1-tap approval cards when a terminal pauses on a confirmation dialog
- Asynchronous rich attachments (`KYLON_ATTACH` / `KYLON_HTML` / `KYLON_CARD`) and 1-tap mount cards

Steps:
1. **Create webhook config outside git**:
   ```bash
   mkdir -p ~/.config/herdr-acp-router
   cp config/webhooks.example.json ~/.config/herdr-acp-router/webhooks.json
   chmod 600 ~/.config/herdr-acp-router/webhooks.json
   ```
2. **Create Kylon Webhook Automations** in the project room using the ready-to-use scripts in `automation/`:
   - `automation/chief-notify.ts` (for `url` — plain thread-scoped async updates)
   - `automation/session-spawner.ts` (optional, for `spawnUrl` — Mac-initiated `chief-thread open`)
   - An external-agent rich-delivery webhook on the room (for `richUrl` — single-POST rich attachments, cards, and >3,400-char async replies)
   - Paste the resulting webhook URLs and `roomId` into `~/.config/herdr-acp-router/webhooks.json`.
3. **Start `herdr-watchd`**:
   - **macOS (`launchd`)**:
     ```bash
     node bin/herdr-acp-setup.mjs init --write-plist
     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.herdr.acp-watcher.plist
     ```
   - **Linux (`systemd --user`)** or foreground:
     ```bash
     npm run watch
     ```
4. **Final Verification**:
   ```bash
   npm run doctor
   ```
   Confirm `herdr-watchd` and `webhooks-config (mode 0600)` both show `[OK]`.

---

## Phase 6 — One-Command Onboarding for Additional Project Rooms

Once your bridge is linked, you can onboard any new Kylon project room (creating/reusing a Herdr Space, creating the 3 room-scoped webhook Automations, saving all 3 capability URLs to `webhooks.json` before transfer, transferring them to your Coding Chief agent, updating `config/routes.json`, switching the room's default agent, and reloading `herdr-watchd`) in one deterministic command — run from an agent turn **inside the target room** so Kylon grants single-turn delegation:

```bash
node bin/herdr-onboard-room.mjs \
  --workspace-id "<WORKSPACE_ID>" \
  --room-id "<ROOM_ID>" \
  --room-name "<ROOM_NAME>" \
  --repo-path "<ABS_REPO_PATH>" \
  --coding-chief-id "<CODING_CHIEF_AGENT_ID>" \
  --json
```

Pass `--dry-run` to preview the plan without mutating files, or `--skip-webhooks` for Tier 1 sync-only onboarding.

For one-sentence room onboarding directly from Kylon chat, install the generalized skill template at [`templates/onboard-coding-room/SKILL.md`](../templates/onboard-coding-room/SKILL.md). For clean multi-agent sub-worker orchestration (read/write role separation, zero `--no-parent`, zero polling timers), install the starter pack in [`templates/herdr-core-templates/README.md`](../templates/herdr-core-templates/README.md).
