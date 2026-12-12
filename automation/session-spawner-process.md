# Project Coding Session Thread Spawner (Webhook Automation)

```mermaid
flowchart LR
    A["Local CLI (chief-thread open / herdr-watchd)"] -->|"1. Set one-time kylon_bind=<nonce> on hc terminal"| B["Local herdr-core"]
    B --> C["POST to Session Spawner Webhook (TypeScript, zero LLM)"]
    C --> D{"Validate payload & dedupe eventId"}
    D --> E["Publish root message with [bind:<target>:<nonce>] & activate Coding Chief"]
    E --> F["Router verifies nonce against hc get, binds Thread, renames Thread, and links handover if --from set"]
```

- Trigger: Generic Webhook Automation on your project coding room with `--publish --activate-output <CODING_CHIEF_AGENT_ID>`.
- Inputs: JSON `{ eventId, target, bindNonce, title?, fromTarget?, note?, agent?, cwd? }`.
- Security: The router validates `bindNonce` directly against the local `hc` terminal's `kylon_bind` label before modifying `config/routes.json` and immediately clears the one-time nonce.
