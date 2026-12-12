# Coding Chief Proactive Notification (Thread-Scoped Webhook Automation)

```mermaid
flowchart LR
    A["Local herdr-core Chief (e.g. chief1 / chief2)"] -->|"Background task finished -> chief-notify / watchd"| B["Project Room Async Notify Webhook (TypeScript, zero LLM)"]
    B --> C{"Validate payload & eventId dedupe"}
    C -->|"Duplicate / Invalid"| X["Suppress or fail fast"]
    C -->|"Valid + threadRootId"| D["Post directly into session Thread (no agent loop)"]
    D -->|"urgent=true"| F["Include owner @mention for mobile push"]
    C -->|"Valid + no threadRootId"| E["Post room-level UI notice (no agent activation)"]
```

- Trigger: Generic Webhook Automation on your project coding room with `--no-publish`.
- Inputs: JSON `{ eventId, source, body, title?, urgent?, mentionUserId?, threadRootId? }`.
- Idempotency: Deduplicates the latest 200 `eventId` entries in Automation state.
- Effects: Delivers directly into `threadRootId` via the Workspace Thread API (without re-activating the external agent) or posts a non-activating UI notice in the room if `threadRootId` is omitted.
