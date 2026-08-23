---
date: 2026-08-22
decision: Update reconcileAutopilots' create/update payload to the post-MUL-2429 Multica autopilot schema (assignee_type/assignee_id, execution_mode) instead of the pre-migration field names it currently sends.
status: proposed
epic: multica-substrate-adoption (s3-multica-init-bootstrap)
---

# ADR 003 — Multica autopilot payload field migration (MUL-2429)

## Context

`reconcileAutopilots` in `hive/lib/multica-bootstrap/index.mjs` (the helper
behind `/hive:multica-init` step 9) was written against an older Multica
autopilot API. Running it against a current self-hosted Multica server
(tested at `0.4.32`) fails every autopilot creation with:

```
HTTP 400: assignee_id is required
```

Reproduced end-to-end while bootstrapping Multica for a consumer repo
(`excubitor-android`): `checkHealth`, `ensureWorkspace`, `ensureDaemon`,
`reconcileSkills`, `reconcileAgents`, and `reconcileSquads` all succeeded
against the same server; only `reconcileAutopilots` failed, using the
plugin's own shipped `.pHive/multica/autopilots.yaml` (`run-state-archival-weekly`)
as the input — so this isn't a consumer-config problem, the shipped default
reproduces it.

**Root cause:** the Multica server's `CreateAutopilotRequest` struct
(`server/internal/handler/autopilot.go` in the Multica server repo, not this
one) was migrated under `MUL-2429` to generalize autopilot assignment from
"always an agent" to "an agent or a squad." The server's own code documents
the compatibility intent:

```go
// AssigneeType is optional and defaults to "agent" — preserves backward
// compatibility with desktop clients shipped before MUL-2429.
AssigneeType       *string           `json:"assignee_type"`
AssigneeID         string            `json:"assignee_id"`
ExecutionMode      string            `json:"execution_mode"`
```

`buildAutopilotPayload` in `index.mjs` still builds the pre-migration shape:

```js
function buildAutopilotPayload(ap, agentId) {
  const payload = {
    title: ap.title,
    description: ap.description ?? '',
    agent_id: agentId,
    mode: ap.mode ?? 'run_only',
    priority: ap.priority ?? 'none',
    status: ap.status ?? 'active',
  };
  ...
}
```

Go's JSON decoder silently drops unrecognized fields, so this is three
separate mismatches, not one:

1. **`agent_id` → `assignee_id`**, paired with a new required `assignee_type`
   (`"agent"` or `"squad"`). `assignee_id` has no server-side default and is
   the first field validated, so this is what actually throws today.
2. **`mode` → `execution_mode`**, also required with no default. This would
   fail right after the assignee check — never observed directly because
   the assignee check fires first, but the field is genuinely absent from
   `CreateAutopilotRequest` under the old name.
3. **`priority` and `status` don't exist on `CreateAutopilotRequest` at
   all.** A full grep of the handler found no `priority` field anywhere on
   the autopilot object in the current schema — `hive/references/multica-autopilots-schema.md`'s
   claim that `priority` "sets issue priority when mode: create_issue"
   doesn't correspond to anything in the current create-autopilot code
   path. `status` exists only on `UpdateAutopilotRequest`; new autopilots
   get a server-assigned default and `status` can only change post-creation.

This was not patched inline as a plain bug fix because the fix touches a
schema contract two other things depend on:
`hive/references/multica-autopilots-schema.md` (documents the wrong
`priority` semantics) and `.pHive/multica/autopilots.yaml` (the shipped
default and every consumer's copy of it) — and the `assignee_type: squad`
capability is a genuinely new option this project has no representation
for yet, not just a rename to absorb silently.

## Decision

Update `buildAutopilotPayload` to send the post-migration shape:

```js
function buildAutopilotPayload(ap, agentId) {
  return {
    title: ap.title,
    description: ap.description ?? '',
    assignee_type: 'agent',
    assignee_id: agentId,
    execution_mode: ap.mode ?? 'run_only',
  };
}
```

- Drop `priority` and `status` from the create payload entirely — neither
  has a home on `CreateAutopilotRequest`. If `priority` is meant to apply
  to the *issue* an autopilot creates on trigger (per the schema doc's
  original intent), that needs to be verified against wherever that
  issue-creation code path actually lives in the Multica server and wired
  there instead, as a separate follow-up — not assumed here.
- Update `diffAutopilot`'s drift-detection fields to match (`assignee_id`,
  `execution_mode` instead of `agent_id`, `mode`).
- Update `hive/references/multica-autopilots-schema.md` to drop or correct
  the `priority` row once the above is resolved.
- Leave `assignee_type: 'agent'` hardcoded for now — `.pHive/multica/autopilots.yaml`
  has no schema field for targeting a squad instead of an agent. Adding
  `assignee_type: agent | squad` to the YAML schema is a reasonable
  follow-up now that the server supports it, but is out of scope for this
  fix (new capability, not a compatibility restoration).

## Consequences

**Gets fixed:**
- `reconcileAutopilots` starts working again against current self-hosted
  Multica servers (and presumably Multica Cloud, if it's on the same
  post-MUL-2429 schema — not independently verified here).

**Stays broken / deferred:**
- `priority` has no effect until someone traces where (if anywhere) it
  actually belongs in the current API and wires it there.
- No way to target a squad as an autopilot's assignee from
  `.pHive/multica/autopilots.yaml` until a follow-up adds
  `assignee_type` to the config schema.

**Rollback path:** revert `buildAutopilotPayload` and `diffAutopilot` to
the pre-fix field names. Only relevant if a consumer is somehow still
running a pre-MUL-2429 Multica server, which seems unlikely given the
server's own migration comment treats pre-MUL-2429 as the legacy case.

## References

- `hive/lib/multica-bootstrap/index.mjs` — `buildAutopilotPayload`,
  `diffAutopilot`, `reconcileAutopilotsWithDeps`.
- `hive/references/multica-autopilots-schema.md` — the consumer-facing
  schema doc that needs a `priority` correction once resolved.
- `.pHive/multica/autopilots.yaml` — the plugin's own shipped default,
  which reproduces the bug as-is (no consumer-specific config needed).
- Multica server repo, `server/internal/handler/autopilot.go`
  (`CreateAutopilotRequest`, `CreateAutopilot` handler) — external
  evidence source, not part of this repo. Confirmed against self-hosted
  server/CLI version `0.4.32`.
- `.pHive/episodes/multica-substrate-adoption/s3-multica-init-bootstrap/`
  — the original story that built `reconcileAutopilots`.
