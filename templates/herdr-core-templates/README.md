# Starter `herdr-core` Role Templates & 3-Line Global Rule

When your coding Chiefs spawn child workers, code reviewers, or architecture advisors through `hc` (`herdr-core`), two small pieces of local configuration eliminate almost all orchestration friction (forgotten callbacks, polling loops, or broken parent-child tracking):

1. **Role templates (`~/.config/herdr-core/templates/*.md`)** — pre-configured read/write boundaries (`--disallowedTools Edit,Write,NotebookEdit` for read-only reviewers/advisors) + a short completion rule telling every child to report back via `hc send <parent>` when done or stuck.
2. **A 3-line global rule (`../herdr-core-rules/herdr-core.md`)** — ~110 tokens shared across Antigravity (`~/.gemini/config/GEMINI.md`), Claude Code (`~/.claude/CLAUDE.md`), and Codex (`~/.codex/AGENTS.md`) so every newly spawned Chief knows from turn 1 to:
   - prefer installed `hc templates`,
   - **never** pass `--no-parent` on child workers/reviewers/advisors (so `herdr-core` wraps tasks with `<hc reach="hc send ...">`, notifies on `blocked`/`error`/`exited`, and lets `herdr-watchd` bubble child confirmation popups into the parent Chief's Kylon thread), and
   - **never** use `sleep` or polling timers (use `hc wait --children any|all` or `hc send` callbacks).

## Quick Install

```bash
# 1. Install the role templates (customize --model flags in each file to match your local CLIs)
mkdir -p ~/.config/herdr-core/templates
cp templates/herdr-core-templates/*.md ~/.config/herdr-core/templates/
rm -f ~/.config/herdr-core/templates/README.md
hc templates

# 2. Install the official hc skill into shared agent skills
mkdir -p ~/.agents/skills/herdr-core
hc --skill > ~/.agents/skills/herdr-core/SKILL.md
ln -sfn ../../.agents/skills/herdr-core ~/.claude/skills/herdr-core
ln -sfn ../../../.agents/skills/herdr-core ~/.gemini/config/skills/herdr-core
ln -sfn ../../.agents/skills/herdr-core ~/.codex/skills/herdr-core

# 3. Install the 3-line global orchestration rule across all 3 CLIs
mkdir -p ~/.agents/rules ~/.claude ~/.codex ~/.gemini/config
cp templates/herdr-core-rules/herdr-core.md ~/.agents/rules/herdr-core.md
ln -sfn ../.agents/rules/herdr-core.md ~/.claude/CLAUDE.md
ln -sfn ../.agents/rules/herdr-core.md ~/.codex/AGENTS.md
ln -sfn ../../.agents/rules/herdr-core.md ~/.gemini/config/GEMINI.md
```

> **Note:** If you already have custom instructions in `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `~/.gemini/config/GEMINI.md`, append the 3 bullets from `templates/herdr-core-rules/herdr-core.md` instead of overwriting your file with a symlink.
