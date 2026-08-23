---
date: 2026-08-22
decision: Add `openrouter` as a third `agent_backends` value, dispatched through a bundled OpenRouter MCP server, scoped to non-agentic (no file/tool access) personas only.
status: proposed
epic: openrouter-backend (not yet planned — this ADR is the spec a future epic would implement against)
---

# ADR 002 — OpenRouter as a Hive backend

## Context

`agent_backends` (`hive.config.yaml`) currently resolves to exactly one of
two values, enforced literally in `skills/hive/skills/backend-dispatch/SKILL.md`
step 1: `Supported backends: claude | codex`. `codex` routes through
`codex-invoke`, which opens a `cmux` split pane and drives the interactive
`codex` CLI — a full coding agent with its own file read/write and shell
access. That path is macOS-only (`cmux` has no other-OS equivalent) and
carries real operational cost: pane lifecycle management, idle-timeout
babysitting, scrollback-scraping for transcript capture, and a persona
compatibility list (`codex-invoke` "Supported personas (PoC)") that had to
be validated one persona at a time because a CLI-driven external agent can
silently misbehave in ways a plain API call cannot.

The ask this ADR answers: route *some* tasks to OpenRouter — primarily to
reach materially cheaper models for well-scoped, non-implementation work
(review commentary, docs, research summaries) without paying Claude-tier
per-token cost for every spawn, and without the macOS/cmux constraint that
makes `codex` unusable on Linux/CI runners.

**The capability gap that shapes this whole design:** OpenRouter's chat
completions endpoint is a single-turn, stateless call — model in, text out.
There is no analog to a Codex CLI session that can `grep`/`Read`/edit files
on its own. Anything the model needs to see must be pasted into the prompt
by the caller; anything it "decides" to change must be applied by the
caller, not by the model itself. This makes `openrouter` incapable of
absorbing the `backend-developer` / `architect`-style personas that
`codex` was validated for — those personas need to explore and mutate the
repo, which OpenRouter cannot do. The realistic target is the "give it a
diff or a spec, get text back" personas: `reviewer` (review commentary),
`technical-writer` (drafts from supplied source material), `researcher`
(synthesis from supplied findings). This is a *narrower* set than
`codex-invoke`'s validated list, not the same set on a cheaper backend —
codex's list was validated with full CLI capability in play, so it does
not transfer.

**MCP dependency:** this session has `mcp__openrouter__*` tools available
as an account-level Claude Code integration, but plugin-hive cannot assume
every consumer has that configured — the same reason `hive/lib/openai-image-mcp-server.js`
exists as a *bundled* MCP server (reads `OPENAI_API_KEY` from the
environment, declared in `.mcp.json`) rather than assuming the user
already has an OpenAI-image MCP tool available. The OpenRouter backend
needs the same treatment: ship our own thin server, not a dependency on
this session's personal tool roster.

## Decision

Add `openrouter` as a first-class `agent_backends` value, dispatched
through a new bundled MCP server and a new atomic invoke skill, scoped by
an explicit persona allow-list from day one (mirroring, not reusing,
`codex-invoke`'s compatibility-list pattern).

### 1. Bundled MCP server: `hive/lib/openrouter-mcp-server.js`

Same shape as `openai-image-mcp-server.js`: a small Node MCP server,
declared in `.mcp.json`, backed by a direct HTTPS call to
`https://openrouter.ai/api/v1/chat/completions` rather than any SDK.

```json
"openrouter": {
  "command": "node",
  "args": ["hive/lib/openrouter-mcp-server.js"]
}
```

- Auth: `OPENROUTER_API_KEY` from the environment (same pattern as
  `apiKey = (env && env.OPENAI_API_KEY) || process.env.OPENAI_API_KEY`
  in the image server). Missing key is a pre-flight hard-fail, not a
  silent skip.
- Single tool, `send_message`, with a narrower schema than the
  account-level `mcp__openrouter__send-message` tool this session has —
  just what `openrouter-invoke` needs: `model`, `message`, `system`,
  `max_tokens`, `reasoning_effort`, `timeout_ms`, and a `provider`
  passthrough (`sort: price` is the expected default — see cost note
  below). No image/audio/eval surface; that is out of scope here.
- Returns plain text plus enough response metadata (model actually
  served, provider, token counts, generation id) to populate the meta.json
  described below. OpenRouter meters exact per-call token cost — capture
  it. This is strictly more cost-visibility than the `codex` path has
  today (the Codex CLI does not expose per-call token/cost accounting to
  the caller at all).

### 2. New atomic skill: `skills/hive/skills/openrouter-invoke/SKILL.md`

Structured as `codex-invoke`'s sibling, but most of that skill's procedure
does not apply and should be *dropped*, not adapted:

| `codex-invoke` step | `openrouter-invoke` equivalent |
|---|---|
| 1. Pre-flight (`which codex`, `which cmux`, auth, Darwin-only) | Pre-flight checks `OPENROUTER_API_KEY` is set and the `openrouter` MCP server responds; no OS constraint — this backend runs anywhere. |
| 2. Resolve approval policy (worktree → `auto`/`deny` → sandbox flags) | **Dropped.** The backend has no filesystem access at all, agentic or otherwise — there is nothing to sandbox. This is a real safety property: `openrouter` can be routed even in `deny`-by-default (non-worktree) contexts because it structurally cannot write. |
| 3. Build system prompt (adapter prefix + persona + domain + prior knowledge + skills + task) | Same layering, plus one new requirement: the **task section must inline everything the model needs** — relevant file contents, the diff under review, prior context — because there is no follow-up exploration step. `agent-spawn` (or whichever caller assembles `prompt_parts`) must know it is building a self-contained prompt, not a starting point for an agent to explore from. |
| 4. Open cmux pane / diff `cmux tree` | **Dropped.** No pane. |
| 5. Build and send codex command | Single `send_message` MCP call. Model slug comes from `external_models.openrouter.persona_models.<persona>` (see config below), falling back to a configured default. |
| 6. Verify launch via pane scrollback | **Dropped** — the MCP call either returns or errors; there is no launch to verify separately from the response itself. |
| 7a. Poll for completion | **Dropped.** Synchronous call; `timeout_ms` on the tool call replaces step-timeout polling. |
| 7b. Capture transcript + meta | Keep the concept, drop the scrollback fallback: write the request (persona, model, prompt) and the response (text, token counts, cost, generation id) directly to `${HIVE_STATE_DIR}/episodes/{story_id}/openrouter/{agent_name}-{ts}.meta.json` — a much cleaner capture than codex's "best-effort scrollback scrape" because the transport itself is structured. |
| 7c. Close pane | **Dropped.** |
| Persistent pane mode | **Not built in v1.** OpenRouter's endpoint is stateless; a persistent "pane" would mean the caller resending the full conversation history on every follow-up turn. Worth a follow-up ADR if a multi-turn use case (e.g. a fix-review loop) turns out to be worth the resend-cost; do not build it speculatively here. |

Net effect: `openrouter-invoke` is *much* shorter than `codex-invoke` —
roughly pre-flight → build prompt → call → capture → return. No pane
lifecycle, no idle-timeout bookkeeping, no scrollback parsing.

**Persona compatibility contract** (mirrors `codex-invoke`'s "Supported
personas (PoC)" / "Known-incompatible personas" split, but derived fresh —
see Context above for why the codex list can't just be copied):

- **Supported (v1, propose validating in this order):** `reviewer`
  (review commentary against a supplied diff), `technical-writer`
  (drafts from supplied source material), `researcher` (synthesis from
  supplied findings).
- **Known-incompatible:** any persona whose job requires exploring or
  mutating the repo on its own — `backend-developer`, `frontend-developer`,
  `architect`, `ui-designer`, `tpm` (TPM sequencing in practice reads
  multiple story files it wasn't handed verbatim). Route these through
  `Agent(name:)` (Claude) or `codex` regardless of `agent_backends` value,
  same fallback discipline `codex-invoke`'s contract already uses for its
  own incompatible list.
- Follow `codex-invoke`'s validation-before-broadening discipline: don't
  add a persona to Supported until it's been run for real and the output
  quality checked — an unchecked assumption here is worse than on the
  codex path, because there's no CLI self-correction loop to catch a bad
  first attempt.

### 3. Config additions (`hive.config.yaml`)

```yaml
agent_backends:
  reviewer: openrouter   # example — same map, new value

external_models:
  openrouter:
    enabled: false                     # opt-in, same posture as external_models.codex
    persona_models:
      reviewer: <model-slug>
      technical-writer: <model-slug>
      researcher: <model-slug>
    default_model: <model-slug>        # used if a routed persona has no explicit entry
    provider:
      sort: price                      # cost-motivated default; override per-persona if quality needs it
    max_tokens: null                   # per-call cap; null = provider default
    reasoning_effort: null             # only applies to reasoning-capable models; ignored otherwise
```

Do not reuse `external_models.codex`'s `use_for: [adversarial-review]`
shape — that field encodes codex's *second-opinion-only* role. The
`openrouter` block is for `agent_backends`-driven *primary* routing, a
different mechanism, even though both live under `external_models`.

### 4. `backend-dispatch` SKILL.md changes

- Step 1: `Supported backends: claude | codex | openrouter`.
- New Step 2b, parallel to the existing Step 2 (codex branch): if resolved
  backend is `openrouter`, hard-fail if the persona is not in
  `openrouter-invoke`'s Supported list (do not silently fall back to
  Claude — same "no fallback masks bugs" philosophy `codex-invoke` states
  outright), then delegate to `openrouter-invoke` and record the backend
  in the episode record.
- Step 3 (Claude branch) is unchanged.

### 5. Plan-skill routing (`skills/hive/skills/planning-routing/SKILL.md`)

**Correction (2026-08-22):** the per-persona `agent_backends` routing this
section describes does not actually live in `skills/plan/SKILL.md` — it
lives in `skills/hive/skills/planning-routing/SKILL.md`, the "plan" row of
the substrate matrix in `hive/references/dispatch-parity.md`. That matrix
also clarifies that `agent_backends` resolution (this ADR's concern) is
orthogonal to and sits *underneath* the `cc-workflows`/`multica` mode-override
tier: those two modes route every persona to themselves regardless of
`agent_backends`, and only the remaining "otherwise, per-persona" branch
(where `codex` already lives) is where `openrouter` slots in, at the same
tier as `codex`. The routing sketch below is otherwise accurate.

Extend the existing INFO-log template's `requested` and `path` enums:

```
[info] planning routing: persona={X} requested={codex|openrouter|direct|unset} path={codex-invoke|openrouter-invoke|Agent} reason={...}
```

New `reason` value: `openrouter-dispatch-failed: <truncated error>`,
parallel to `codex-dispatch-failed`. Reuse `known-incompatible` and
`unvalidated-persona` as-is — the same reasoning applies to an
openrouter-incompatible or unvalidated persona.

## Consequences

**Gets easier:**
- Cheap, cross-platform routing for review/writing/research-shaped work —
  no macOS requirement, no `cmux` dependency, no pane babysitting.
- Real per-call cost accounting (tokens + $, from OpenRouter's response
  metadata) that the `codex` path has never had.
- A meaningfully simpler invoke skill to maintain than `codex-invoke` —
  most of that skill's complexity (pane lifecycle, approval-policy
  sandbox mapping, scrollback scraping, idle timeouts) doesn't exist here.

**Gets harder / new obligations:**
- The Supported-persona list is genuinely narrower than codex's and *must
  not* be assumed transferable — every persona needs its own validation
  pass against this backend specifically, per the "no CLI self-correction
  loop" risk noted above.
- Any caller building a prompt for this backend must inline all needed
  context up front; if a task's context need grows past what fits in one
  message, that's a hard signal the persona doesn't belong on this
  backend, not a reason to add exploration capability here (that's what
  `codex` and `claude` are for).
- A new secret to provision and rotate: `OPENROUTER_API_KEY`, separate
  from any Codex or Anthropic credentials already in play.
- No multi-turn story on day one. A fix-review loop or any persona needing
  follow-up turns stays on `claude` or `codex` until a follow-up ADR
  justifies the resend-cost of a stateless multi-turn design.

**Rollback path:** identical shape to the codex rollback — set
`external_models.openrouter.enabled: false` and/or remove the
`agent_backends.<persona>: openrouter` entries; the persona falls back to
its default (`claude`).

## Alternatives considered

- **Reuse `codex-invoke`'s cmux pane machinery, running an OpenRouter CLI
  in the pane instead of `codex`.** Rejected: no such CLI exists in
  general (OpenRouter is an API aggregator, not a packaged coding agent),
  and even if one were shimmed together, it would inherit the macOS/cmux
  constraint this backend exists specifically to avoid.
- **Route through this session's account-level `mcp__openrouter__*`
  tools directly, skip the bundled server.** Rejected: not portable to
  other plugin-hive consumers who don't have that personal integration
  configured; breaks the "plugin ships what it depends on" convention
  already established by `openai-image-mcp-server.js`.
- **Give `openrouter` the same Supported-persona list as `codex`.**
  Rejected: capability mismatch (see Context) — codex's list was
  validated with full CLI/file access in play; copying it would silently
  ship personas that need exploration onto a backend that cannot explore.

## References

- `skills/hive/skills/codex-invoke/SKILL.md` — the sibling this design
  deliberately diverges from where OpenRouter's capability differs, and
  mirrors where the shape (persona contract, episode meta.json, INFO-log
  template) still applies.
- `skills/hive/skills/backend-dispatch/SKILL.md` — the resolver this ADR
  extends from a two-value to a three-value enum.
- `skills/hive/skills/planning-routing/SKILL.md` and
  `hive/references/dispatch-parity.md` — the actual plan-time routing
  surface (see the Section 5 correction above) and the substrate matrix
  confirming `agent_backends` resolution applies orthogonally underneath it.
- `hive/lib/openai-image-mcp-server.js` — the precedent for bundling a
  provider-specific MCP server instead of assuming a pre-configured tool.
- `hive.config.yaml` `external_models.codex` block — the existing
  external-model config convention this ADR's `external_models.openrouter`
  block follows, while noting the two blocks serve different mechanisms
  (second-opinion review vs. primary `agent_backends` routing).
