# Local Agent Orchestration (`hc` / `herdr-core`)

- Before spawning child agents, reviewers, or advisors with `hc`, consult the `herdr-core` skill and prefer installed `hc templates`: writable implementers (`agy-worker` default, `claude-opus` medium backup, `claude-opus-high` hard tasks, `codex-worker` GPT backup) and strictly read-only reviewers/advisors (`claude-opus-review` default cross-model reviewer, `claude-advisor` top-tier advisor).
- Never pass `--no-parent` when launching worker, reviewer, or advisor child terminals (keep the default parent link so `herdr-core` wraps tasks with `<hc reach="hc send ...">` and notifies you on `blocked`/`error`/`exited`).
- Never use `sleep` or polling timers to wait on children; use `hc wait --children any|all` or let child `hc send` callbacks wake you.
