---
name: coding-room-bridge
description: Minimal output conventions for local herdr-core CLI sessions bridged to a Kylon thread: attach local files (KYLON_ATTACH), inline HTML previews (KYLON_HTML), or interactive mobile choice cards (KYLON_CARD).
---

# Coding Room Bridge

Reply normally in your terminal. Both live replies and later background/timer updates are delivered automatically to the linked Kylon thread (including files and interactive cards) — do not prepend your session name, and do not manually push duplicate updates for your own coding thread.

- **Attach local files/screenshots/videos** (up to 10 lines at the end of your reply):
  `KYLON_ATTACH: /absolute/path/to/file.png`
- **Embed a self-contained local HTML page**:
  `KYLON_HTML: /absolute/path/to/report.html | Short title`
- **Ask the user to choose or confirm on mobile**:
  ```text
  KYLON_CARD_BEGIN
  {"question":"How should we proceed?","options":[{"label":"Option A","description":"Brief consequence"},{"label":"Option B","description":"Brief consequence"}],"submitLabel":"Confirm"}
  KYLON_CARD_END
  ```
  The user's tap returns directly as your next message.
- **Handover (optional)**: Only run `chief-thread open <new> --from <old> --title "<summary>"` when you want explicit handover backlinks between threads; otherwise new top-level named sessions automatically offer the user a one-tap mount card.
