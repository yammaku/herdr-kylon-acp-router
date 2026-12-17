---
name: "onboard-coding-room"
description: "Onboards a Kylon project coding room to a local repository in one deterministic command: reuses or creates a Herdr Space, creates the 3 room-scoped webhook Automations, saves their capability URLs to ~/.config/herdr-acp-router/webhooks.json before transferring ownership to Coding Chief, upserts config/routes.json, switches the room default agent to Coding Chief, and reloads herdr-watchd. Use whenever the user asks to connect, map, or onboard a Kylon room to a local code repository."
human_description: "One-command onboarding that connects a Kylon project room to a local repository, Herdr Space, and Coding Chief Automations."
---

# Onboard Coding Room

Run this workflow whenever the user asks to connect a Kylon project room to a local repository. Replace `<ROUTER_REPO_DIR>` with your local checkout path of `herdr-kylon-acp-router` and `<PROJECTS_ROOT>` with your local code folder (e.g. `~/code`) before installing this skill into Kylon (`kylon workspace skill create --slug onboard-coding-room --from <dir>`).

## Prerequisites

1. **Run inside the target room.** Kylon requires human delegation inside the target room to transfer Automations to Coding Chief and update the room's default agent.
   - If the user asks from another room (such as `#coding-ops`) to onboard an already-existing room, do NOT attempt cross-room transfers: ask the user to send that one sentence inside the target room so every step completes in one turn with zero manual URL copying.
   - If the target room does not exist yet, create it first (adding the user, your ops agent, and Coding Chief), then ask the user to send one message inside the new room to trigger this skill.
2. **Confirm Coding Chief is in the room.** Check Room Snapshot or `kylon workspace room member list <room_id>` to get Coding Chief's 12-hex `agent_id`.
3. **Resolve the local repository path.**
   - If the user provides a short project name (e.g. `my-app`), inspect `<PROJECTS_ROOT>` for an exact or unambiguous match.
   - Ask the user only if no directory matches or multiple directories are equally plausible.

## Execute Onboarding (Single Deterministic Command)

```sh
node <ROUTER_REPO_DIR>/bin/herdr-onboard-room.mjs \
  --workspace-id "<WORKSPACE_ID>" \
  --room-id "<CURRENT_ROOM_ID>" \
  --room-name "<CURRENT_ROOM_NAME>" \
  --repo-path "<ABS_LOCAL_REPO_PATH>" \
  --coding-chief-id "<CODING_CHIEF_AGENT_ID>" \
  --json
```

What this command guarantees automatically (never hand-assemble these steps):
- Reuses an existing Herdr Space pointing at `<ABS_LOCAL_REPO_PATH>`, or creates one with `focus: false`.
- Checks for existing bridge Automations in the room to avoid duplicates (pass `--recreate-webhooks` only when explicitly replacing unused ones).
- Creates the 3 webhook Automations (plain notify, rich async delivery, session thread spawner) and **writes all 3 capability URLs to `~/.config/herdr-acp-router/webhooks.json` (mode `0600`) BEFORE transferring**.
- Transfers all 3 Automations to `<CODING_CHIEF_AGENT_ID>`, and promotes `_pendingRichUrl -> richUrl` only after the rich Automation transfer succeeds.
- Upserts the room entry into `<ROUTER_REPO_DIR>/config/routes.json` without touching any other project or route.
- Updates the room's default agent to `<CODING_CHIEF_AGENT_ID>` (`--current-user`) and reloads `io.herdr.acp-watcher` without interrupting any running Chief.

## Reporting Back

- Never print raw webhook URLs or tokens.
- Share clickable links to the 3 created Automations (`/workspaces/{workspaceId}/rooms/{roomId}/workflows/{id}`) and note they trigger on local webhook events.
- Confirm the mapped local path, Herdr Space name, and that the user can immediately send `!sessions` (or any message) in the room lobby to launch their first Chief.
