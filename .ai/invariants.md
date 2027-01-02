# Invariants

Rules that must stay true for Kit to behave correctly. Violating one is a bug
even if tests pass. Debugging starts here: **invariant → mechanism → symptom**
(see `.ai/workflows/debugging.md`).

Two tiers below: invariants **verified in the current codebase**, and
**proposed target invariants** that Atlas asserts as the intended discipline
but are not yet fully confirmed across the repo.

## Verified current invariants

1. **Database changes require a migration.** Schema lives in
   `supabase/migrations/`; there is no other schema source. *(Verified.)*
2. **Secrets never enter source, logs, or Atlas.** Only `.env.example` (key
   names, no values) is committed at the repo root. *(Verified.)*
3. **Shared domain code has one home.** Integration/domain logic lives in
   `src/lib/` and is imported by both runtimes; it is not reimplemented per
   handler. *(Verified structurally via `bolt/tsconfig.json` path aliases and
   the Dockerfile copying `src/lib/`.)*
4. **A runtime is defined by an entry point.** Railway = `bolt/src/app.ts`;
   Vercel crons = the `serve()` list in `src/app/api/inngest/route.ts`. A
   function that is not registered in `route.ts` does not run on Vercel.
   *(Verified.)*
5. **The `/health` endpoint reflects real Slack connectivity.** The Railway
   health probe depends on it; it must not regress to an always-200 stub.
   Requires the SDK hello handshake and an active underlying WebSocket, in
   addition to Web API authentication. Lifecycle loss is unhealthy immediately;
   the SDK owns normal reconnects, and a continuous 120-second outage triggers
   graceful restart. Quiet channels never count as an outage. Upload button
   diagnostics log receipt/form stages and allowlisted error codes, never raw
   Slack payloads or temporary interaction credentials. *(Bolt unit-tested;
   live click-to-form verification remains a release check.)*

## Proposed target invariants

These express the engineering discipline Atlas enforces. Confirm the relevant
mechanism in code before assuming full compliance.

6. **One canonical owner per runtime responsibility.** Each externally
   observable job (a scan, a notification, a webhook reaction) has exactly one
   authoritative producer. Multiple observers of the same source is a defect.
   *(Verified 2026-09-25: Railway watches production outgoing/render inputs;
   Vercel specs watches specs; Delivery-Queue uses a separate root. Filters and
   cursor ownership are disjoint. Multiple watchers alone do not imply overlap.)*
7. **Recurring work is proportional to new activity, not total history.**
   Scans, sweeps, and cron jobs must bound their work to what changed since the
   last cursor, never re-process all history each run.
8. **External events and scheduled jobs are retry-safe.** Any handler that
   receives a webhook, claims a job, or runs on a schedule must produce the
   same result if invoked twice.
   Hours replies use `checkin_reply_claims` to retain one check-in owner per
   staff/channel/message even after Redo changes the reply cursor. Recovery
   stops flat replies at the next prompt (including logged prompts); reminders
   and confirmation recheck ownership. This does not equate separate work
   sessions merely because their dates or hours match.
   Conversation never writes hours to Harvest directly: the person confirms a
   card first, and a typed "yes" counts only when that card is the last thing
   Kit said. *(SQL + Bolt tested.)*
9. **Provisioning and notifications are idempotent.** Re-running project
   provisioning or re-firing a notification must not create duplicates.
   Externally triggered work and notifications must have explicit *persisted*
   deduplication or idempotency (a dedupe ledger, a per-status flag, or an
   equivalent). *(Target invariant — confirm the specific mechanism in the
   relevant subsystem before relying on it.)*
   Outgoing upload approval (when `FRAMEIO_UPLOAD_APPROVALS_ENABLED=true`) is
   per exact Dropbox file/revision. Only a current producer/CD or admin can
   decide it; its atomic decision queues a fenced execution event. Pending or
   skipped requests must not mutate Dropbox/Frame or announce a delivery.
   Unknown upload/version-write outcomes require reconciliation, never a blind
   repeat. Initial review cards reuse the shared durable Slack receipt ledger.
   A Kit rename is journaled before moving Dropbox; a revision-only change can
   continue the same approval only with matching file ID, content hash, size,
   recorded destination and approver. Downloads and transfer receipts remain
   pinned to the original approved revision. A rename without this evidence
   never authorizes changed media or a second Frame upload.
   A private logical-file review slot owns the canonical Slack receipt and a
   sender lease across recreated Dropbox IDs. Fresh source proof retires only
   obsolete unattempted requests; completed and ambiguous-POST receipts remain
   intact. Replacements quietly update the adopted card; stale copies lose
   controls without deletion. Exact-byte deduplication additionally requires a
   live Frame identity/destination/size/readiness check, never a filename match.
   Outcome timestamps and the slot generation fence card acknowledgments so
   replacements or approvals arriving during a send remain dirty for recovery.
   Railway's existing inbox sweep owns this flow; no second cursor or cron.
   Folder review now owns the producer/CD Slack card and sender lease. A batch
   is the first directory under Client Progress/Delivery, including nested
   video/accessibility files. Exact ID/version manifests and a project-locked
   atomic decision let only one reviewer win; later arrivals or changed sources
   never inherit approval. Per-file receipts, rename proof and collision ownership
   remain authoritative. Old individual controls are rejected after rollout.
   Same-name Frame collisions pause before source rename/upload and belong
   solely to the original approver. Resolution is actor/version-fenced; shared
   review cards cannot transfer ownership. Replace is an explicit version-add,
   Keep both an explicitly previewed numbered name, and Skip has no file effect.
10. **Cursor ownership is explicit.** Every scan/watcher owns a named cursor
    or ledger key and no other component advances it. Shared/implicit cursors
    are a defect.
11. **A failed operation must not silently consume an external event.** If
    processing a webhook or job fails, the event must be retryable or dead-
    lettered — never marked "seen" such that the work is lost — unless
    dropping it is an explicit, documented design choice.
12. **Runtime ownership is verified before work moves.** Do not relocate a job
    between Railway and Vercel (or into a worker) without confirming the target
    runtime's trigger model in `.ai/runtime.md`.
13. **Shared behavior stays shared.** New cross-cutting domain logic goes into
    a `src/lib/` module, not duplicated into a Bolt handler and an Inngest
    cron.
14. **Project Control is one-way and single-bound.** The Master Project List row
    is authoritative; the Slack Project Control Canvas is a rendered view only.
    Each project has at most one binding, one bound Canvas, and one Sheet
    developer-metadata record (`kit_project_id`); Kit never writes the workbook's
    margin/formula columns, and sync never edits a canvas other than the
    binding's persisted `canvas_id`. The one-way contract is enforced by three
    mechanisms: (a) Reference, Schedule and legacy renders carry a
    **generated-view notice** directing edits to the Master Project List;
    the Overview instead shows a compact **Last synced** snapshot timestamp
    (owner-requested October 9, 2026), without changing edit permissions;
    Overview timestamps and today's assignment selection use **America/Los_Angeles**
    (PST/PDT). The workbook cursor includes the Pacific date, and assignment-bearing
    view hashes include that date, so the existing sync rolls over even without
    a Sheet edit. A pass uses one date consistently; unchanged same-day polls
    remain no-ops. Personal hours timezones and culture schedules are independent.
    (b) sync is a
    **deterministic full-document replace** rendered only from the template
    snapshot + the authoritative Sheet row, so a manual Canvas edit is never an
    input and can never become source data; (c) the managed Canvas is created
    **read-only for the channel** (`canvases.access.set access_level='read'`),
    while Kit continues to edit via its own app token. *(Verified — migration 056
    unique constraints + `src/lib/project-control/`; the read-only grant's enum
    is verified against `@slack/web-api`, but the read + Kit-edit interaction is
    a staging-runbook item, so full re-render remains a guaranteed
    safeguard.)*
15. **Project-control provisioning is durable, effectively-once, and Railway-recovered.**
    Provisioning is a per-service durable ledger (`project_provisioning_steps`)
    with per-step ownership (holder + monotonic fence + lease); the final result
    write is holder/fence-conditional, so a reclaimed stale worker cannot commit.
    A request is `completed` ONLY when every required step reached `done` (DB-
    backed); otherwise it stays recoverable (`provisioning`) or surfaces a
    permanent `terminal` step — never silently completed. External delivery is
    **effectively-once through durable ownership + reconciliation, NOT provider-
    level exactly-once**: each external provision (Harvest by notes marker,
    Frame.io by an embedded Kit-UUID label marker with explicit 0/1/multiple,
    Slack by a deterministic Kit-suffixed channel name) reconciles before
    creating, so a crash between create and the ledger write reconciles instead
    of duplicating. Recovery is step-based as well as request-based (it finds
    incomplete steps even if the request row is inconsistent). A `replace`
    persists `decision` + the conflict `replace_target_project_id` at PROMPT time
    and commits duplicate/replace/cancel via an atomic compare-and-set out of
    `awaiting_decision` (only one racing click wins); replacement cleanup is a
    durable step whose failed delete keeps the request incomplete and can never
    delete the replacement. Store reads that gate replay THROW on DB error (never
    an empty ledger). Ownership is enforced before every irreversible external
    write; release is holder-qualified; workflow external calls are timeout-
    bounded. *(Partially verified — migration 056 (durability folded in) + the
    `src/lib/project-control/*` + agent reconcilers are unit-tested; the Bolt
    wiring in `bolt/src/handlers/interactions.ts` type-checks, but its live
    Slack/Supabase paths are NOT exercised by tests. The separate
    `src/lib/delivery/spec-intake-store.ts` still uses `@ts-nocheck`. Do not mark fully Verified
    until the Bolt orchestration boundary has production-path coverage.)*

16. **Experimental evidence has one structured owner; rendered artifacts are
    projections; final conclusions require deterministic completeness.** A pilot's
    state lives in Supabase (migration 058: `pilots` + append-only
    `pilot_evidence` / `pilot_generations` + `pilot_references` /
    `pilot_material_maps` / `pilot_validations`); any Slack Canvas is a
    deterministic **read-only projection** rendered only from that state
    (`src/lib/pilots/render.ts`) and is never authoritative. Evidence categories
    (measurement / observation / judgment / assumption / unknown / risk /
    decision) stay semantically separated — a subjective judgment is never filed
    as an objective measurement. Append-only evidence has **no update path**, and
    a generated output may only transition its **attributed** acceptance (nothing
    accepted by default). Derived metrics (usable-output rate) come only from the
    deterministic owner (`src/lib/pilots/metrics.ts`) — never stored
    authoritatively or produced by a model, and the zero-output case is explicit
    (rate = null, not 0). A pilot reaches a final recommendation only when the
    pure completeness gate (`src/lib/pilots/completeness.ts`) passes, enforced in
    the state-transition owner; the recommendation is **human-authored**, never
    model-generated. At most one **active** pilot per (project, type). *(Verified
    in `src/lib/pilots/*` unit + controlled-workflow tests — 55 cases via
    `npx tsx --test` (incl. cross-workspace authorization rejection for every
    operation). **Operator diagnostics are read-only projections:**
    `src/lib/pilots/diagnostics.ts` (readiness / status / completeness-explain)
    derives every value from authoritative state at read time and stores no new
    authoritative summary; the deterministic completeness owner
    (`completeness.ts`) remains the single source for finalization, and a Canvas
    failure never corrupts pilot state (retry-safe). Migration 058 defines and
    enforces the production pilot schema (the six tables, their constraints,
    append-only/generation-guard triggers, and RLS); its structural guarantees
    have been verified against the intended production schema.)*

17. **Externally reachable side-effecting handlers verify the caller before the
    side-effect boundary, and missing verification configuration fails closed.**
    Any Vercel route that can write to Supabase, dispatch work, or call an
    external provider must complete caller verification *before* the first side
    effect — and before semantic parsing of the request body, so an unverified
    caller cannot learn how its payload was interpreted. Absent or empty
    verification configuration **denies**; it never skips verification
    (`if (secret) { verify }` is the defect shape — it converts missing config
    into a granted permission). Denial responses are uniform and reveal no
    configuration state; the reason is a stable code in structured logs only,
    and no signature, secret, authorization header, or raw body is logged.
    **Provider protocols keep provider-specific owners** — there is deliberately
    no universal webhook-auth abstraction and no authorization in
    `src/proxy.ts`, which runs on every `/api/*` request but delegates
    authorization to the handler. **Workspace scope is never selected from
    arbitrary body, query, or header input, and a verified sender is not by
    itself an authorized workspace actor.** A verified external identity must
    resolve through an exact persisted binding to exactly one Kit workspace
    *before* any workspace-dependent side effect — no fallback workspace, no
    "first workspace", no default configuration. A missing identity, no
    binding, an ambiguous binding, or a lookup failure is unauthorized for
    side-effect purposes. *(Verified for the routes named below.)*
    - **Slack has NO HTTP surface on Vercel.** Slack reaches Kit exclusively over
      **Socket Mode** on Railway (`bolt/src/app.ts`, `socketMode: true`), where
      Bolt owns signature verification and workspace scope. The former
      `src/app/api/webhooks/slack/{commands,events}/route.ts` — and the
      `verify.ts` / `deny.ts` / `events-workspace.ts` modules that existed only
      to secure them — were **deleted**: with Socket Mode enabled Slack never
      delivers over HTTP, so they were unreachable code holding a standing
      unauthenticated-write risk. Evidence at removal: 24 h of production
      request logs showed traffic to `/api/inngest` only, and zero to any Slack
      path. **Do not reintroduce a Slack HTTP route** without first disabling
      Socket Mode and re-establishing a verified-caller + workspace-binding
      owner for it.
    - **MCP:** `src/lib/mcp/auth.ts` verifies the bearer signature, workspace,
      tool scope, expiry and signed acting identity. Agent tools cannot select
      their actor from arguments. The legacy path-key route is a hard reject;
      managed-agent registration is structurally disabled until a verified
      caller and complete invocation path exist.
    - **Structurally disabled:** `src/app/api/toolkit/{dispatch,sow,workback,script}`
      have no authorized caller and return a fixed 404. Each disable is
      structural, not configuration-gated: the route imports only
      `next/server`, so it cannot reach Supabase, an agent/model, or a session
      manager, and it never reads the request body. Re-enabling requires
      establishing a verified caller and a verified-identity workspace
      derivation in the same change.
    - **Frame.io browser OAuth callback is structurally disabled:**
      `src/app/api/auth/callback/route.ts` returns a fixed 404 and never reads
      query parameters or exchanges/stores tokens. Frame.io runtime access
      continues through the existing coordinated refresh-token owner. Any
      future browser bootstrap must add an authorized operator entry point,
      one-time state validation, and a fixed same-origin redirect before token
      exchange is restored.
    - **Deleted rather than authenticated** (no caller, no product
      responsibility, and a live alternative mechanism for each):
      `/api/webhooks/farm`, `/api/webhooks/generic`,
      `/api/webhooks/project-ops/created`.

## How to use these

- **Fixing a bug:** name the invariant it violates first. If none fits, you may
  have found a new invariant — propose it (see maintenance rules in
  `.ai/README.md`).
- **Adding a feature:** check which invariants your change must preserve,
  especially 6–11 for anything event-driven or scheduled.
