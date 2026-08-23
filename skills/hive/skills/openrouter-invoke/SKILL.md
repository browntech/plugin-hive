---
name: openrouter-invoke
description: Send a roster agent persona's task through OpenRouter as a single stateless chat-completion call. Routes cheap, non-agentic work (review, drafting, synthesis) to an external model. Called from agent-spawn/backend-dispatch when an agent's configured backend is `openrouter`.
---

# OpenRouter Invoke Skill

Run a roster agent persona through an OpenRouter-hosted model via a single
`send_message` MCP call. Reuses the Hive persona verbatim (via the adapter
prefix) — no forked personas. Unlike `codex-invoke`, there is no pane, no
sandbox, and no polling: OpenRouter's chat-completions endpoint is a
single-turn, stateless call — model in, text out. There is nothing here for
the model to explore or mutate; everything it needs must already be inlined
in the prompt this skill sends.

**Input:** `$ARGUMENTS` carries the already-constructed prompt (persona +
domain + prior knowledge + skills + task) from agent-spawn, plus:
`agent_name`, `story_id`, `step_id`, and the resolved `model` (see Model
resolution below).

## When to Use

- Called by `backend-dispatch` Step 2b when the resolved backend is
  `openrouter`
- Not called directly — go through agent-spawn/backend-dispatch so memory,
  skills, and domain are resolved the same way they are for Claude- and
  Codex-backed spawns

## When NOT to Use

- Any task where Claude or Codex is the resolved backend
- Any persona whose job requires exploring or mutating the repo on its own —
  this backend cannot `grep`/`Read`/edit files, so those personas will
  produce hallucinated or incomplete output here regardless of prompt quality

**Supported personas (v1):** `reviewer` (review commentary against a
supplied diff), `technical-writer` (drafts from supplied source material),
`researcher` (synthesis from supplied findings). This list is deliberately
**not** copied from `codex-invoke`'s — codex's list was validated with full
CLI/file-access capability in play, which does not transfer to a stateless
backend. Follow the same validation-before-broadening discipline: don't add
a persona here until it has been run for real on this backend and the output
quality checked.

**Known-incompatible personas:** any persona whose job requires exploring or
mutating the repo on its own — `backend-developer`, `frontend-developer`,
`architect`, `ui-designer`, `tpm` (TPM sequencing in practice reads multiple
story files it wasn't handed verbatim). Route these through `Agent(name:)`
(Claude) or `codex` regardless of `agent_backends` value.

**Validation history:** none yet — this backend has not been run against
real persona work. Do not broaden the Supported list above until an entry
here documents a real validation pass, mirroring `codex-invoke`'s validation
history section.

## Contract consumed by routing

The `Supported personas (v1)` and `Known-incompatible personas` lists above
form the contract that `skills/hive/skills/backend-dispatch/SKILL.md` and
`skills/hive/skills/planning-routing/SKILL.md` consult when deciding whether
to route a persona through OpenRouter (`agent_backends: <persona>: openrouter`)
or fall back to another path. This mirrors the role
`codex-invoke`'s equivalent section plays for the Codex path — the two
contracts are maintained independently and must not be assumed to match.

Routing behavior for each case (see `planning-routing` Step 0.2 for the
exact per-persona precedence):
- Persona in `Supported personas (v1)` AND `agent_backends[persona] ==
  openrouter`: route through `openrouter-invoke`. INFO-log reason:
  `no-fallback-needed`.
- Persona in `Known-incompatible personas`: fall back to direct `Agent(name:)`
  regardless of `agent_backends` value. INFO-log reason: `known-incompatible`.
- Persona with `agent_backends[persona] == openrouter` but persona NOT in
  `Supported personas (v1)`: fall back to direct `Agent(name:)`. INFO-log
  reason: `unvalidated-persona`.

Future stories that tighten or expand this contract must update both the
list(s) above AND any consumers (currently `backend-dispatch` and
`planning-routing`). Do NOT let the lists drift out of sync with actual
validation state.

## Procedure

### 1. Pre-flight

Hard-fail with a specific message. No fallback to Claude — silent fallback
would mask the bugs this backend exists to find, same stance as `codex-invoke`.

- `OPENROUTER_API_KEY` must be set in the environment. On miss:
  `openrouter-invoke: OPENROUTER_API_KEY is not set. Export it in your shell environment before routing a persona to the openrouter backend.`
- The `openrouter` MCP server (`hive/lib/openrouter-mcp-server.js`, declared
  in `.mcp.json`) must be reachable. On miss/misconfiguration:
  `openrouter-invoke: openrouter MCP server not available. Check .mcp.json and that the tool has been picked up by this session.`

No platform constraint — this backend runs anywhere Node runs.

### 2. Resolve the model

Read `external_models.openrouter.persona_models.{agent_name}` from
`hive.config.yaml` (consumer override layer first, falling back to
`hive/hive.config.yaml`). If unset, fall back to
`external_models.openrouter.default_model`. If neither is set, hard-fail:
`openrouter-invoke: no model configured for persona '{agent_name}' and no external_models.openrouter.default_model fallback set.`

Also read `external_models.openrouter.provider` (default `{sort: "price"}`),
`external_models.openrouter.max_tokens` (default: omit, provider default
applies), and `external_models.openrouter.reasoning_effort` (default: omit).

### 3. Build the system prompt

Compose in this order — do NOT paraphrase or excerpt any section:

1. **Adapter prefix** — read `${CLAUDE_PLUGIN_ROOT}/skills/hive/skills/openrouter-invoke/adapter-prefix.md` verbatim
2. **Persona** — full content of `hive/agents/{agent_name}.md` (frontmatter included; the adapter prefix tells the model to ignore the Claude-specific fields)
3. **Domain note** — same text agent-spawn would produce for the Claude path
4. **Prior Knowledge** — whatever agent-spawn's memory loading produced, passed in via `$ARGUMENTS`
5. **Applicable skills** — passed in via `$ARGUMENTS`
6. **Task** — the story spec, step instructions, and inputs from prior steps

**New requirement specific to this backend:** the task section must inline
*everything* the model needs — the diff under review, the relevant file
contents, the prior context — because there is no follow-up exploration
step. Whichever caller assembles `prompt_parts` (agent-spawn) must build a
self-contained prompt here, not a starting point for an agent to explore
from. If the task's context need grows past what fits in one message, that
is a hard signal this persona/task doesn't belong on this backend — stop and
route to `claude` or `codex` instead of truncating context to make it fit.

Do not add headers, wrappers, or summaries beyond what's already in those
sections. The adapter prefix is the ONLY new text this skill injects.

### 4. Call `send_message`

Single MCP tool call — no pane, no polling:

```
send_message({
  model: <resolved model slug>,
  system: <composed system prompt from step 3, minus the task section>,
  message: <task section content>,
  max_tokens: <external_models.openrouter.max_tokens, if set>,
  reasoning_effort: <external_models.openrouter.reasoning_effort, if set>,
  provider: <external_models.openrouter.provider>,
  timeout_ms: <hive.config.yaml circuit_breakers.step_timeout_minutes * 60 * 1000, if set>,
})
```

The call either returns a normalized `{text, model, provider, usage,
generation_id}` result or throws. There is no separate launch-verification
step — a thrown error IS the failure signal.

### 5. Capture transcript + meta

Resolve `${HIVE_STATE_DIR}` from `hooks/common.sh` (`_resolve_state_dir`):

```
mkdir -p "${HIVE_STATE_DIR}/episodes/{story_id}/openrouter"
```

Paths (use ISO-8601 timestamp for collision safety, e.g. `20260822T143012Z`):

- Meta: `${HIVE_STATE_DIR}/episodes/{story_id}/openrouter/{agent_name}-{ts}.meta.json`

Meta JSON shape:

```json
{
  "agent_name": "reviewer",
  "story_id": "example-story",
  "step_id": "review",
  "backend": "openrouter",
  "model_requested": "deepseek/deepseek-chat",
  "model_served": "deepseek/deepseek-chat",
  "provider": "DeepSeek",
  "generation_id": "gen-abc123",
  "usage": { "prompt_tokens": 1200, "completion_tokens": 340, "total_tokens": 1540, "cost": 0.00041 },
  "adapter_prefix_version": 1,
  "persona_file": "hive/agents/reviewer.md",
  "started_at": "2026-08-22T14:30:12Z",
  "completed_at": "2026-08-22T14:30:19Z",
  "response_text_path": "${HIVE_STATE_DIR}/episodes/.../reviewer-20260822T143012Z.response.md"
}
```

Write the full response text to the adjacent `.response.md` file referenced
above (not embedded in the JSON) — this is strictly more cost-visibility and
structure than the `codex` path has today, since the transport itself is
structured (no scrollback scraping).

### 6. Report

Return to the caller (agent-spawn/backend-dispatch):

- Backend: `openrouter`
- Model requested vs. model served (from response `model` field)
- Response text
- Usage (tokens + cost, from response `usage`)
- Meta path and response-text path
- Pre-flight results (`OPENROUTER_API_KEY`: ok, MCP server: ok)

## Key Rules

1. **Hard-fail on missing prerequisites.** No Claude fallback at this skill's
   own layer — `backend-dispatch`/`planning-routing` own the fallback
   decision after a runtime failure is reported up, same separation of
   concerns `codex-invoke` uses.
2. **Never fork the persona.** Reuse `hive/agents/{agent_name}.md` verbatim.
   Adapter text lives only in `adapter-prefix.md`.
3. **Never edit the adapter inline.** If behavior needs to change, edit
   `adapter-prefix.md` and bump its version comment.
4. **The task must be fully self-contained.** There is no second turn to ask
   a clarifying question or request more context.
5. **Episode record always gets backend, model, and cost info.** Future
   cost/bias telemetry depends on every spawn recording which backend and
   model it used and what it cost.

## Known Limitations (v1)

- No multi-turn / follow-up support. A fix-review loop or any persona
  needing a second turn stays on `claude` or `codex` — see ADR-002's
  "Not built in v1" note on persistent-pane-equivalent design. A stateless
  multi-turn story (resending full history per turn) is a follow-up ADR's
  concern, not this skill's.
- Supported-persona list is genuinely narrower than `codex-invoke`'s and
  must not be assumed to grow the same way — every persona needs its own
  validation pass against this backend specifically.

## References

- `hive/decisions/002-openrouter-backend.md` — the ADR this skill implements.
- `skills/hive/skills/codex-invoke/SKILL.md` — the sibling this skill
  deliberately diverges from where OpenRouter's capability differs (no
  pane/sandbox/polling), and mirrors where the shape (persona contract,
  episode meta.json, adapter-prefix pattern) still applies.
- `skills/hive/skills/backend-dispatch/SKILL.md` — the resolver that decides
  when this skill is invoked.
