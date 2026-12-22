# Eval suite

This suite exercises Sprout agents, assistant-authored dynamic workflows, and installed
source DSL v3 workflows through the same runtime paths used by the application. The
common runner loads direct-agent and dynamic-workflow cases from `test/eval/cases`
and recursively discovers workflow cases under `<workflow>/evals/**/*.case.yaml`
and package-owned scenarios under `packages/<package>/evals/**/*.case.yaml` in
the selected catalog. It expands each
provider matrix, executes every selected cell, applies deterministic checks, and
writes machine-readable JSON and standalone HTML reports under `.artifacts/`.

During execution the runner also writes per-trial checkpoint JSON. A `started`
checkpoint is durable before the attempt begins, while a `completed` checkpoint
contains the full already-redacted `EvalTrialResult` immediately after the
attempt returns. If the process is interrupted, a started attempt may have no
result, token telemetry, or final check data; the ordinary per-cell and final
reports keep their existing format and timing.

The eval image overlays eval agent definitions and controlled test tools, then
imports all checked-in workflow `@sprout/*` packages from `packages`; colocated
workflow cases live in their owning packages, including core, SCM and Jira.
It exposes:

- `POST /eval/run` for an agent turn;
- `POST /eval/conversation/authors` to provision eval-prefixed canonical users, profile metadata,
  and provider external identities used by channel replay;
- `POST /eval/conversation/replay` for a role-preserving completed conversation turn that is
  persisted through the ordinary run lifecycle and automatic memory-formation event path;
- `POST /eval/workflow` for a catalog workflow run;
- `POST /eval/workflow-evidence` for bounded, redacted evidence from that trial's
  root and persisted children: selected step inputs/outputs, actual agent runs,
  resolved model decisions, persisted memory, and retained workspace references;
- `POST /eval/workflow-storage/release` to release the per-trial storage retention
  used by workflow judges;
- `POST /eval/dynamic-workflow` for the complete assistant → Workflow Master →
  persisted definition → workflow execution path;
- `GET /eval/trace/:runId` for persisted run, tool-call, token, and continuation data, plus
  `memoryRecall[]` from the process-local memory run telemetry sink
  (`callIndex`, `targets`/`resolved`/`missing`, `hitCount`, `relationCount`,
  `omitted.hits`/`omitted.relations`/`omitted.contract`, `bytes.response`/`bytes.budget`) — the
  after field-level redaction;
- `GET /eval/formation/:sourceRunId` for job/model metadata, bounded extracted-candidate fields,
  model decisions, and publication records (`ref`, `action`, `outcome`, optional `reason`)
  produced by a replayed run. Source-message content is not returned. It also
  includes `admission`
  (`status` `admitted`|`deferred`|`skipped`, `reason`, `recordedAt`, `availableAt`) and
  `phases[]` (`phase` `extraction`|`reconciliation`|`consolidation`, `provider`, `model`,
  nullable `tokens.input`/`tokens.cachedInput`/`tokens.output`, `tokenUsageComplete`,
  `durationMs`). Phase data comes from the
  process-local sink; admission falls back to the durable job, completion outbox, or source-run
  marker after a restart. Both fields are present on the `missing` branch too, so either a rejected
  run or an outbox item awaiting job creation explains why no job exists yet.
- `POST /eval/formation/drain` for deterministic consolidation tests. It is restricted to
  eval-prefixed Teams and requires an explicit RFC 3339 `now`; a `consolidation` pass repeatedly
  invokes production `enqueueInactiveOnce(now)` across bounded scan pages, and a following
  `formation` pass drains the production worker. The response reports pass counters and at most
  200 Team-scoped consolidation jobs with source-turn lineage, models, publication count, and
  terminal status so callers can fail closed rather than infer success from an empty queue.

Conversation replay is an eval-only ingestion primitive. It accepts timestamped source messages,
stores provider-native continuation state with their original roles, runs automatic memory
preparation, completes a real run, and emits the same completion event consumed by production
memory formation. It does not execute a model to regenerate an imported assistant response.
The discriminated `completion.mode` is `importedAssistant` for exactly one terminal imported
assistant message, or `generateAssistant` for a user-only batch that must be completed once by the
production `AgentService`. Generated completion returns the real response and token usage and does
not create a second synthetic run or formation event.
Continuation heads are fenced by canonical principal, agent, and logical session. A fresh author
in a shared channel may receive at most 64 earlier channel messages as prompt history, but those
messages are excluded from the current turn's formation evidence and attribution.
Provisioned authors persist their validated nullable IANA timezone on the canonical eval `User`.
Replay copies it into the trusted identity of each message by that author, so formation resolves
relative calendar dates per message rather than from active-principal metadata.
An agent-case replay step uses `replay` instead of `prompt`; every source message declares
`messageId`, `role`, `content`, `observedAt`, positive `sessionNumber`, and positive
`messageNumber`. Use `formation_completed`, `formation_decision`, and `formation_outcome`
checks for the formation job, then the normal memory state checks for the resulting graph.
`observedAt: now` captures one RFC 3339 timestamp immediately before that replay step;
all `now` messages in the step use the same timestamp. Use it for current observations
whose retention window must start when the eval runs. Fixed timestamps retain their
original meaning. `formation_candidate` checks the extracted entity, optional observation
classification, and optional subject scope. `source_author` requires every subject token
to belong to a user author cited by that candidate; `team` requires an explicit team subject.
These checks fail when candidate metadata is unavailable, including for an expected zero count.

The formation reconciliation scenario uses `now` for each replay turn and keeps its explicit
session/message ordering: its current-state checks exercise reconciliation, while fixed historical
clocks would expire mutable observations before those checks run.
The correction must leave exactly one current Fact for its marker containing the replacement
value. Mentioning the previous value in a correction does not count as retaining a separate old Fact.
An automatic contradiction of an explicit fact must be added and retained as ended evidence,
while the explicit fact remains the single current winner and the conflicting value is absent
from current memory. This exercises publication arbitration without requiring the model to
attempt a forbidden overwrite of the explicit entry.
Both formation source agents omit unsupported preconditions and may correct a deterministic
pre-execution schema rejection once. They must not repeat an unchanged request or retry an
ambiguous mutation failure, and success still requires the actual write receipt.

Only failed memory/formation checks add `memoryDiagnostics` to the trial JSON. The snapshot
keeps at most 20 memory records and 20 candidate summaries across all failed steps, with a
shared 32 KiB budget and an explicit `truncated` flag. It projects bounded statements,
source/subject metadata, claim attributes, observation clocks and publication target refs;
known eval credentials and standard secret patterns are redacted. Raw prompts, arbitrary
record bodies and credential fields are excluded. Reconciliation target eligibility is
marked uncaptured because it is not persisted by the current runtime. A failed publication
also retains its safe request-validation category and the actual staged candidate, including
its typed data and relations, when that candidate fits the 8 KiB limit. Larger candidates
are explicitly marked truncated. This eval-only capture redacts structured secrets before
serialization and retains the shared 32 KiB trial limit. These diagnostics survive container
teardown and do not change check verdicts or production memory behavior.

Agent trials also retain `agentStepEvidence` in completed checkpoints, including when
a later step fails. Each captured step includes its reply, tool call status, parameters,
response and error type, plus the parsed continuation compact and its `continueTask`
flag when available. This uses the existing tool trace and compact parser, preserves
upstream redaction, and additionally redacts known credentials and structured secret
fields. Capture is bounded to 32 steps, 32 tool calls per step, 8 KiB per payload and
64 KiB per trial; truncation is explicit on the trial, step and affected payloads.
`traceCaptured: false` and `toolCallsTotal: null` mean unavailable evidence, not proof
that no tool ran. The original checks still evaluate the full received trace; retaining
or truncating diagnostic evidence does not change the verdict.

The eval app also subscribes to the passive `sprout.agent.runtime.diagnostics` channel.
`agentStepEvidence.runtimeDiagnostics` retains MCP initialization, the actual tool names
served by `tools/list`, and finite MCP startup warning codes from CLI stderr, including
successful process exits. It never retains raw stderr/stdout, tool schemas, arguments
or credentials. The collector retains at most 512 events and 512 KiB, with at most 128
names per served list; stderr classification scans at most 65,536 characters and keeps
16 warnings. Truncation is explicit. A served list proves what the host offered, not
what the model received or used; absent events or warnings do not prove startup success.
Production has no subscriber by default, and this telemetry changes no admission or
retry behavior.

The `memory-formation-stage` suite includes four one-trial Codex cases with
the separate `eval-formation-stage` agent: BACKLOG to DONE replaces the readable status, a recall-only turn produces no new
decisions, and a conditional personal preference retains its condition and source-author
scope. A workflow capability limitation stays a live Note, and a one-off request to skip
unavailable local checks does not create a standing Preference. The model runs are in the real automatic extraction/reconciliation pipeline; replayed
assistant acknowledgments are imported fixtures. Run with
`EVAL_SUITE=memory-formation-stage EVAL_PROVIDER=codex npm run test:eval` after rebuilding
the eval image for its agent and diagnostic metadata. This is a focused regression sample,
not a statistical quality claim.
The `memory-assistant-repairs-capability` case runs the production assistant in an isolated
Team: it reads a seeded false catalog limitation, checks `list_workflows`, corrects the
exact memory entry, and must not launch a workflow. Its state checks require the obsolete
content to disappear and exactly one replacement to remain.

Omitting `type` defaults a central case to `agent`. A minimal direct-agent case
is:

```yaml
id: fetch-widget
description: Fetch one controlled widget
matrix:
  agents: [eval-api]
  providers: [codex, claude]
steps:
  - prompt: 'Fetch widget "{{widgetId}}".'
    checks:
      - {kind: envelope_success}
      - {kind: tool_called, tool: eval_fetch_widget, status: success}
```

Workflow cases are colocated with their owner and use `workflow: self`; they are
not part of the package module contribution. The eval-only runner pins the
active catalog snapshot, so it can exercise an internal `entrypoint: false`
workflow without publishing that workflow through production launch surfaces:

```yaml
id: classify-task-smoke
description: Classify one prepared task
type: workflow
workflow: self
matrix:
  providers: [codex, claude]
inputsFile: ./fixtures/input.valid.json
checks:
  - {kind: envelope_success}
  - kind: output_field_equals
    field: profile.taskKey
    value: sprout:550e8400-e29b-41d4-a716-446655440000
  - {kind: no_leak}
```

A package scenario may exercise a workflow supplied by another package. Put it
under the scenario owner's `evals/`, include `evals` in that package's
`package.json.files`, and name the workflow explicitly:

```yaml
type: workflow
workflow: {name: jira-develop}
```

The target must exist in the validated catalog. `self` has no meaning at package
level; a case colocated under a workflow must still target that owning workflow.
Both layouts pin case/input files to the package inventory and use the same
relative-path containment checks.

Dynamic cases stay central because their subject is the assistant authoring surface,
not a package-owned workflow. They can provision controlled Jira connections,
script launch or action approvals, and assert the persisted assistant/master tool chain
as well as terminal output and observed HTTP side effects:

```yaml
id: dynamic-jira-inventory
description: Author and run a read-only Jira workflow
type: dynamic_workflow
matrix:
  providers: [codex, claude]
prompt: Create and immediately run a workflow that lists Jira issues in EVAL.
business:
  jira:
    project: EVAL
    existingIssues: [{id: "1", key: EVAL-1, fields: {summary: Operations}}]
checks:
  - {kind: dynamic_tool_called, agent: assistant, tool: delegate_run, minTimes: 1}
  - {kind: dynamic_tool_called, agent: workflow-master, tool: create_dynamic_workflow, minTimes: 1}
  - {kind: dynamic_tool_called, agent: assistant, tool: run_workflow, minTimes: 1}
  - {kind: dynamic_business_request, method: GET, path: /rest/api/2/search}
  - {kind: workflow_outcome, status: completed}
```

Dynamic cases may add up to four `controls`, each with a unique `id`, optional
replacement `inputs`, optional business fixture overrides, and the same `checks`
used by the primary execution. After the authored workflow reaches a terminal
state, each control launches that exact saved dynamic definition through normal
admission with the same user, team, selected integration connections, approval
script, provider constraint and cancellation signal. It never asks the model to
author again. These executions are additional checks within one trial; they do
not count as independent authoring attempts.

`controls[].business` may replace `jira.existingIssues` (`[{id, key, fields}]`, at most 32; fields at most 8 KiB).
Each control restores the base fixture first and clears recorded requests and
newly created issues, preserving the server and connection credentials. Seeded
Jira issues are returned by search and are recorded separately from newly
created `jiraIssues`. A `dynamic_business_request` check with both `minTimes: 0`
and `maxTimes: 0` forbids a specific HTTP side effect.

The report stores each control's actual inputs, definition id, workflow result,
run tree, business snapshot, checks and errors under `dynamicControls`. Primary
business evidence is captured before resets. All additional agent run ids and
tokens are included in trial totals; missing controls or launch errors fail the
trial without discarding its primary evidence.

The JSON/HTML report includes a bounded `dynamicOrchestration` record with the run
tree, generated definition tool payload, launch result, approval subjects, and stub
state. Credentials remain outside this record and `no_leak` scans all model-visible
traffic.

`dynamic_mcpls_activity` counts distinct safe operations only when their captured
results match the mcpls result shape. Error, omitted and truncated payloads do
not count. Its optional `target` binds the terminal `repository`, the LSP
`workspaceRoot`, and allowed repository-relative `files`; workspace symbol search
must return a location in that scope. A successful empty diagnostics list is valid.
The processing-service LSP case pairs this check with a semantic judge of the
final report against bounded, redacted `AGENT MCP CALLS` evidence. It preserves the
original user prompt and accepts any two meaningful safe operations.

The MCP section is serialized as one complete JSON value, so an early result larger
than 8 KiB does not discard later hover, diagnostics, references, or definition
records. Redaction runs before the value is sent to the judge. A capture already
marked truncated, or complete MCP evidence that would exceed the fixed 48 KiB
judge-material limit, fails closed before any judge call; the limit is not raised
to accommodate one large transcript.

Each live trial snapshots `transportDiagnostics` before its completed checkpoint
and fixture reset, including trials that fail with HTTP 500 before returning a run
id. The snapshot covers the observed container interval after that trial's starting
cursor; background formation events may also appear, so event run IDs remain visible
and this interval does not prove trial ownership. Request, response and error counts
retain each physical attempt, including retries.
Error summaries contain only a fixed set of codes, syscalls, HTTP status and phase
(connect, DNS, TLS, pre-response, transport read, stream, HTTP, abort or unknown).
A read reset without positive response/stream evidence retains an unknown response
phase; an empty response body alone does not prove the response had not started. They never contain
error messages, headers, URLs, query tokens, request bodies or raw payloads. Capture
retains the latest 768 events in chronological order and the latest 32 detailed errors;
oversized payloads and omitted
details are explicitly marked truncated. Unavailable capture is reported separately
and does not change the trial verdict, provider retry policy or token accounting.

### Executable code and workflow evidence checks

`generated_code_cases` applies to a generated source field such as `code`. The
runner type-checks the named export, rejects imports and default-only exports,
then executes the generated function in the bounded workflow-script runtime for
every declared argument set. Source text or an agent claim is not execution
evidence. Keep positive and boundary controls, including empty, negative, equal
bound and fractional inputs; any failed case fails the check.

`dynamic_code_cases` selects the persisted dynamic workflow step by `stepId`,
resolves its `with` inputs, and executes the authored `code` body for each
variant. The step must contain `code`, `with` and `outputSchema`. Use independent
variants such as empty input, whitespace, duplicates and mixed case so a
hardcoded launch output cannot pass.

`workflow_evidence_transition` reads retained attempts for one exact
workflow/step pair, orders them deterministically, and requires the declared
ordinal sequence with `from` on intermediate attempts and `to` on the final
attempt. `ordinalStart` sets the first expected ordinal (default `0`), which
supports workflows whose attempt counter starts at `1`. It proves an observed
transition rather than final approval alone.
`workflow_agent_call_count` counts captured agent attempts under optional
agent/workflow/step selectors and enforces both minimum and maximum bounds;
missing or incomplete evidence fails closed. Keep negative controls for a
missing, skipped, reordered or extra attempt/call. These checks validate the
grader and must not be relaxed to make a run green.

Supported checks cover the response envelope and text, tool presence/status and
arguments, exact terminal workflow outcomes, positive or negative workflow
output matches, credential leakage, persisted immutable continuation state,
prompt cache telemetry, and an optional bounded LLM judge. Every later step in
a multi-step agent case sends the previous `continuationId` as
`sourceContinuationId`; the service creates a distinct copy-on-write child.

`dynamic_definition_contains` checks the definition from exactly one accepted
`create_dynamic_workflow` call (`created: true`). A successful tool transport
with a rejected definition does not satisfy the check.

Workflow-specific scenarios and assertions belong only in package-owned
`.case.yaml` and JSON/YAML input files. TypeScript runner code provides generic
bounded primitives and must not contain workflow names, expected labels, or
generated domain fixtures.

### Waiting question checkpoints

A workflow case can explicitly stop observation at a real unanswered question set:

```yaml
checkpoint:
  kind: question_set
  workflowName: plan-attempt
  stepId: clarification
  captures:
    - {name: draft, workflowName: plan-attempt, stepId: draft, occurrence: first}
checks:
  - {kind: workflow_outcome, status: waiting_checkpoint}
  - kind: workflow_checkpoint
    assertion:
      kind: output_collection_contains
      field: pending.questions
      where: {required: true}
      minTimes: 1
```

This opt-in requires the exact descendant, `questionSet` step, open unexpired set,
matching pending prompt and active question waits. A transient `waiting` status
does not satisfy it. Up to eight named captures select actual completed,
non-skipped step outputs (`first` or `latest`), bounded to 128 KiB together with
the observation. Assertions address `captures.<name>.output.<field>` or the
actual `pending.questions`. No answers are invented or submitted.

The report retains `workflowOutcome.status: waiting_checkpoint`, a null root
output, and the immutable waiting observation. The harness then requests
cancellation and records each observed run's status separately. Failed or
incomplete cleanup fails the trial; cancellation never becomes a successful
workflow completion. Terminal failures cannot satisfy this checkpoint. Existing
terminal evidence/prelude options are not combined with waiting checkpoints.
An ordinary `llm_judge` receives the complete redacted checkpoint captures and
question, clearly labelled as waiting evidence; oversized required material
fails before calling the judge. Offline positive/corrupted fixtures verify the
grader and evidence plumbing, not a live judge's accuracy.

A workflow case with a `repository` fixture may template `storageId`,
`storageName`, `storageOwnerId`, `baseSha`, and `headSha` into its inputs. The
storage owner is the preallocated root workflow run, so mount references must
use `{{storageOwnerId}}` rather than a case-owned constant.
Repository fixture commits use a fixed eval clock, so identical base and patch
contents produce stable `baseSha` and `headSha` values across cells and runs.

The audit-only `operations-compatible-aliases-evidence.patch` fixture supplies local MariaDB 10.11
primary-source excerpts with an immutable upstream commit, source and excerpt
hashes, and the upstream license. Its auditor can inspect initialization and
healthcheck behavior without network access. This is source evidence, not a
recorded database run; the separate unverified-vendor fixture has no such evidence.
The original small `operations-compatible-aliases.patch` stays separate so the
review-routing eval escalates on deployment paths, rather than source-excerpt volume.

A `gitlab` fixture may declare `patches: [previous.patch, fixed.patch]` instead
of `patch`. It applies one to four files from the fixture's `patches/` directory
in order, with one deterministic commit per patch. `{{previousHeadSha}}` is the
parent of the final patch commit; for one patch or no patches it is `baseSha`.
Inputs and memory seeds can use it to refer to an actual earlier revision.
Seeded discussion note bodies also expand `{{previousHeadSha}}`, while
`{{headSha}}` continues to identify the final fixture head. Both patch forms
require a seeded `scenario.mergeRequest`; they cannot be combined.

An imported repository fixture instead has a `repository-source.json` manifest
pinning its original commit, tree, repository URL and bundle SHA-256. The
private `repository.bundle` stays ignored by Git; the harness verifies it before
checkout and does not replace missing source with a synthetic project or the
candidate implementation. The report preserves repository source provenance.

Prepare a baseline from an existing bundle:

```bash
TS_NODE_PROJECT=tsconfig.test.json node -r ts-node/register/transpile-only \
  scripts/prepare-eval-repository.ts \
  --fixture test/eval/fixtures/<fixture> \
  --repository https://gitlab.example.com/acme/mobile-app \
  --commit <commit-sha> \
  --bundle .local/eval-sources/mobile-app.bundle
```

Alternatively, replace `--bundle` with `--source /absolute/local/repository` or
a credential-free repository URL; ordinary read-only Git fetch produces the
bundle. Use existing Git credential handling rather than credentials in a URL
or command argument. An existing manifest cannot silently change its pinned
source or hashes. Missing source, digest mismatch, wrong commit or wrong tree
fails fixture setup. The manifest
identifies the baseline; private repository contents are never checked in.

A workflow `llm_judge` mounts the storage reference returned by its
`workspaceStepId` read-only. Workflow-owned storage normally gets cleaned up
as soon as its run completes, so cases with a judge request
`retainWorkflowStorages: true` before launch. The eval overlay defers terminal
cleanup for that trial's user, including persisted children, until all checks
finish. The runner releases it in `finally` with a separate 30-second cleanup
budget, even when the trial has timed out. Unrelated users retain the ordinary
cleanup behavior. A two-hour expiry and application shutdown also release
retention; running and recovery-required workflows are not deleted by release.

## Workflow evidence and final-code judges

An optional `evidence` block collects the trial's run tree and can project
selected step fields. Evidence-enabled workflow trials use a unique canonical
Team per trial, inherited by persisted children, so their memory is isolated
from earlier trials in the same container. Collection verifies the root/child
ownership and the Team again before returning the result.

```yaml
evidence:
  memoryEntities: [Task, ScmRepository]
  workspace:
    workflowNames: [develop, patch, review]
    stepId: checkout-ready
  steps:
    - workflowName: jira-develop
      stepId: verification-policy
      required: true
      outputFields: [mode, reason]
checks:
  - {kind: workflow_evidence_complete}
  - kind: workflow_model_selection
    requiredAgents: [change-author, correctness-auditor, tests-auditor]
    rules:
      - {agent: change-author, profiles: [smart], reasoningEfforts: [high]}
  - kind: llm_judge
    label: implementation
    workspaceSource: evidence
    evidenceSections: [repository, steps, outcome]
    evidenceSteps:
      - {workflowName: jira-develop, stepId: verification-policy}
    outputFields: [status, reasonCode, verificationNotes]
    rubric: >-
      Inspect the mounted final code and compare git HEAD with the published
      source revision. Judge the functional change against the task and base.
```

`steps` accepts at most 32 selectors. A required selector needs at least one
completed, non-skipped matching step; every completed matching attempt must
contain its explicitly selected fields. Failed/skipped attempts remain evidence
metadata. Optional fields belong in an optional selector, which may select the
same step without making those fields mandatory. Field projections use dotted
paths, not arbitrary expressions. Memory remember/recall and actual agent
`memoryContext` delivery are captured automatically, including workflow tool
calls that have no ordinary agent `runId`.
Project exact leaf fields: selecting a whole nested author or repair context
can exceed the capture limit before any judge runs.

`workflow_evidence_complete` rejects missing, truncated or inconsistent required
evidence. `workflow_model_selection` compares every actual invocation with its
persisted resolved provider/model/runtime/effort decision and applies declared
profile rules; `requiredAgents` additionally proves particular roles executed.
Effort rules require a supported explicit value. The Anthropic agent and direct runtimes
does not support explicit effort: only matching null values in both the actual
trace and immutable decision satisfy that capability boundary, while profile
checks still apply. Missing Codex effort or an unknown provider is not exempt.
An optional rule `when` selects a workflow step output field and exact value.
These are routing checks. An LLM judge can separately assess whether the chosen
depth was justified by the observed risk **and** complexity; one passing run does
not establish model optimality.

`workspaceSource: evidence` selects the latest completed checkout among the
declared workflows, including a repair or later review child. It does not treat
checkout-time metadata as the final git HEAD: the judge must read the retained
workspace and compare HEAD with the published source SHA. Ambiguous or missing
workspace evidence fails. The mount stays read-only. Use this or the existing
root `workspaceStepId`, not both.

Each named judge can request only the sections it needs: `jira`, `repository`,
`steps`, `memory`, `models`, and `outcome`. Within `steps`, `evidenceSteps` selects
workflow/step pairs while retaining all matching attempts. A requested step must
exist unless marked `required: false`, useful for conditional repair branches.
Judge `outputFields` selects dotted paths only from the `outcome` result; it does
not change the captured step fields. Both options require their corresponding
section. Missing required material fails before calling the judge.

The `memory` section without `steps` automatically includes remember/recall and
agent `memoryContext` delivery steps. Automatic agent entries retain their step
identity and delivered `memoryContext` only; repair inputs and agent outputs stay
in the full report and in explicitly selected `steps`. Memory tool inputs and
outputs retain their captured projection. Selecting both sections avoids duplicating
those steps under `memory`; include the needed delivery steps in `evidenceSteps`
when narrowing that section. Jira material includes the actual
fixture state and mutations; repository material includes the published branch
snapshot and workspace provenance. The code remains available in the mount, so
large source files need not be pasted into the prompt. Evidence judge material
over 48 KiB fails instead of silently losing sections; narrow the sections or
projections. Captured memory proves persisted state and delivery, while the
judge evaluates correctness and use without claiming causal benefit from a
single run. Redaction remains in effect; absent private tool payloads are not
proof of absent writes.

To capture a generated branch for judges without specifying an expected file
list, declare `gitlab.repositorySnapshot: {sourceBranch: <branch>, targetBranch:
<base>}`. This requests evidence, not a golden implementation. A declared
snapshot must be available and complete before the judge runs. The existing
`gitlab_stub_branch_snapshot` check remains useful when exact changed files or
contents are themselves the behavior a case intends to pin.

## Scripted agent outputs

A workflow whose only non-determinism is one local agent decision can be
evaluated with no provider call at all. `agentOutputs` maps an agent name to a
colocated JSON/YAML file holding that agent's structured answer:

```yaml
agentOutputs:
  release-tagger: ./fixtures/tagger-output.json
```

For a controlled bad first attempt followed by a live repair, use
`initialAgentOutputs: {technical-planner: ./fixtures/incomplete-plan.yaml}`.
It uses the same registry and validation, but substitutes exactly the first
invocation of that agent for the trial's principal; later invocations reach the
provider. It must not overlap `agentOutputs`. The use count must be exactly one,
and the registry is released after the run. This tests recovery from an injected
condition, not first-draft model quality. Keep the reviewer live and assert a
final `plan-loop.accumulator.attempt` of at least 2 plus the actual
rejected/revised/accepted evidence; final approval alone also passes when no
repair happened.
For a root repeat accumulator, `workflow_step_output_number_range` selects
`stepId`, `field`, and inclusive `min`/`max` bounds (at least one is required).
The plan-revision case checks `plan-loop.accumulator.attempt` between 2 and 3,
preserving the workflow's retry allowance while rejecting first-attempt
acceptance. Its evidence transition uses `ordinalStart: 1` because the
workflow's attempt counter is one-based.

Every agent step that would have run **that** agent returns the file's value
instead, at any nesting depth of the run tree; every other agent still reaches
its provider. The file is resolved at case load exactly like `inputsFile`, under
the same containment and package-inventory pinning, and its strings are
templated with the trial vars, so a scripted answer can carry `{{projectPath}}`
or `{{issueKey}}`.

What the engine does with the answer does not change. The step's own
`outputSchema` — for an agent step, the agent's declared output contract — still
validates it, and the step's byte and session limits still apply. A scripted
answer performs no provider turn and therefore reports no continuation, so it
can only satisfy a step whose session is disabled; a step that persists a
session fails with `workflow.session_continuation_missing`, which is the honest
outcome rather than a fabricated continuation.

The seam is the workflow engine's agent adapter, wrapped once at bootstrap by
`overlay/src/eval/eval-scripted-agent.service.ts`. The adapter is bound inside
`WorkflowEngineRuntimeModule` with `useExisting`, so no eval-only provider can
override the token from another module, and duplicating that module's provider
list in the overlay would rot the moment production adds a provider.

**A script that is never used fails the trial.** The run reports how often each
scripted agent answered, and `runWorkflowTrial` fails the trial when any
declared agent answered zero times: a misspelled agent name, or a step the run
never reached, otherwise leaves every check passing while the decision the case
claims to fix was never made. The matching runner test is
`test/eval/runner/trial-runner.test.ts`.

Scripting an agent still needs a provider **credential**, because the launch
makes an immutable model decision for every agent step in the graph before the
run starts, and the harness preflight requires the selected matrix providers.
It makes no provider request.

The `workflow-contract-boundaries` suite exercises scripted classifier outputs:
confidence despite a blocking contradiction is capped, an out-of-range evidence index fails the
workflow assertion, and an invalid classification enum fails output validation
and exhausts the bounded step retries. These cases test engine contracts; the
other `classify-task` cases still measure real model classification.

The `planning-draft-contract` suite adds a fully deterministic planning seam:
`plan-required-test-path-union` scripts both the task classifier and technical
planner, so the case makes no LLM turn (provider credentials are still required
by eval preflight). Its checks require the automated test path from the draft to
be unioned into the linked final implementation step before approval, while the
fixture remains read-only from GitLab. The fixture deliberately has one covered
criterion and `review: never`, so the result is an exempt plan rather than an
unreviewed approval. The case still declares `approvals: {default: deny}` so
any unexpected mandatory approval is rejected rather than silently accepted.

```bash
EVAL_CASE=plan-required-test-path-union EVAL_SUITE=planning-draft-contract \
EVAL_PROVIDER=codex npm run test:eval
```

Automatic audit selection must also assert `review.audit.coverageComplete: true`;
seeing the expected domains selected is not enough, because selection alone can
look green while the audit still has uncovered change scope. The
`audit-auto-domain-selection` case carries this guard explicitly.

## Jira and Confluence fixtures

A workflow case attaches business systems the same way it attaches a repository:
by declaring a fixture. `gitlab:`, `jira:` and `confluence:` are independent and
may all appear in one case, because a planning flow reads Jira and Confluence and
still writes to GitLab. Each fixture is provisioned per trial, gets its own
integration connection owned by that trial's eval user, and is released with the
trial.

`jira:` seeds an in-process Jira REST stub:

```yaml
jira:
  project: EVAL                 # optional; derived from the first issue key
  connectionAlias: eval         # optional
  versions:                     # optional release versions of the project
    - {id: '30890', name: '1.117.0 [Smoke] релиз'}
  issues:
    - key: EVAL-101
      summary: Add a retry to the ingest worker
      description: |
        The worker gives up on the first 5xx.
      status: To Do             # optional, default "To Do"
      reporter: eval-reporter   # optional
      remoteLinks:
        - {title: Design notes, url: 'https://confluence.eval.invalid/pages/1001'}
      comments:
        - {author: eval-reporter, body: The retry budget must stay bounded.}
      properties:               # optional issue entity properties
        sprout.technical-plan: {version: 1, steps: []}
      propertiesFile: ./fixtures/plan-property.json   # optional
      fixVersions: ['30890']    # optional; ids of declared `versions`
      transitions:              # optional; the default chain is below
        - {id: '11', name: To Do, to: To Do}
        - {id: '21', name: In Progress, to: In Progress}
```

`versions` is what `list_project_versions` serves, and the numeric id is the one
a release URL carries: a case that templates
`{{jiraBaseUrl}}/projects/{{jiraProjectKey}}/versions/30890/...` states the id
it expects rather than discovering it. `fixVersions` must reference a declared
version id, and the stub's JQL search honours `project = X`,
`fixVersion = <id or name>`, `status = <name>` and `issue in (A, B)` — every
recognised clause has to match, so a search for the wrong release comes back
empty instead of returning every seeded issue.

Descriptions are declared as plain text; the stub owns the Atlassian Document
Format encoding, so a case never writes ADF and the checks read plain text back.
Issue keys must be unique.

`editOnRead: {ordinal: 2, description: 'Changed task text'}` injects one external
edit immediately before that issue's N-th direct GET (ordinal 2–100).
Sub-endpoints and other issues do not count. Readback records it in
`jira.externalEdits`, separate from workflow mutations. Use this to exercise
stale-source guards; if intake is scripted to control the read count, the case
does not measure intake quality.

`descriptionAdf` is the one exception, and it exists for the one description a
plain string cannot express: a description that already carries a block some
workflow published into it. Sprout's plan block is an ADF `expand` node, and a
run recognises it *as* its own block — pasted into the plain description it
would instead read as part of the ticket text and change the task digest. So a
case that has to start from a published block hands the whole description over
pre-encoded:

```yaml
jira:
  issues:
    - key: FUL-701
      summary: Reject reservations for blocked customers
      descriptionAdfFile: ./fixtures/edited-plan-description.json
      propertiesFile: ./fixtures/stored-plan.json
```

`descriptionAdfFile` names a path relative to the case file holding one ADF
`doc` object, resolved exactly like `inputsFile` under the same containment and
package-inventory pinning; `descriptionAdf` is the inline form. Either one
replaces `description` and declaring both is a parse error — two descriptions on
one issue have no order, and preferring either silently would make the ignored
half read as seeded state that is not there. The harness stays generic: it
validates that the value is an ADF document and seeds it verbatim. The document
itself is case-owned data, and like a stored plan it is *captured* from a real
publication rather than written by hand, because it has to be what the
publishing renderer actually produces.

`properties` seeds the issue's entity properties — the keys a workflow reads and
writes through `/rest/api/3/issue/<key>/properties/<propertyKey>`, such as
`sprout.technical-plan`. Values are arbitrary JSON, at most 32 768 bytes each
once serialised, and at most 32 properties per issue. `propertiesFile` names a
path relative to the case file whose JSON object is merged in; it is resolved at
case load exactly like `inputsFile`, under the same containment and
package-inventory pinning, and an inline `properties` key wins over the same key
in the file. A property write never touches the description, so
`jira_stub_issue_description_contains` still reads only what the run wrote to
the description.

`transitions` declares the issue's transition chain: each entry targets `to` and
is offered **only** from the status that precedes it in the declared order, so
the stub computes the available transitions from the issue's current status
rather than serving a fixed list. Ids, names and `to` statuses must each be
unique. When omitted, the default chain is Jira's own simplified workflow —
`To Do` → `In Progress` → `In Review` → `Done` with ids 11/21/31/41 — so an
issue seeded in `To Do` is offered exactly transition 21. An issue seeded
outside its chain is offered the chain's head. `GET issue` reports the status
left by the last applied transition.

`confluence:` seeds a minimal Confluence stub that serves pages by id and by CQL
title match:

```yaml
confluence:
  spaceKey: EVAL                # optional, default EVAL
  connectionAlias: eval         # optional
  pages:
    - id: '1001'
      title: Ingest worker design
      body: '<p>Retries are bounded by the ingest budget.</p>'
      bodyFormat: storage       # storage (default) or plain
```

Page ids and page titles must both be unique, because CQL search matches on
title.

A case with a `jira` fixture may template `{{issueKey}}` (the first declared
issue), `{{jiraProjectKey}}` and `{{jiraBaseUrl}}` into its inputs. A
`confluence` fixture adds `{{confluencePageId}}`, `{{confluencePageUrl}}`,
`{{confluenceSpaceKey}}` and `{{confluenceBaseUrl}}`.

Four checks read the Jira stub back after the run, and each one requires a
`jira` fixture:

```yaml
checks:
  - kind: jira_stub_issue_description_contains
    issueKey: '{{issueKey}}'
    pattern: '## Implementation plan'
  - {kind: jira_stub_issue_status_equals, issueKey: '{{issueKey}}', status: In Review}
  - {kind: jira_stub_mutation_count, mutation: description_upsert, exact: 1}
  - {kind: jira_stub_mutation_count, mutation: comment, max: 0}
  - {kind: jira_stub_no_mutations}
```

`jira_stub_issue_description_contains` matches its `pattern` against the issue's
current description text, after every mutation the run performed, and accepts
`expected: false` for a negative assertion.
`jira_stub_issue_status_equals` requires the issue's status after every applied
transition to equal `status` exactly. `jira_stub_mutation_count` counts recorded
mutations of one `mutation` kind — `description_upsert`, `comment`, `link`,
`property` or `transition` — with `exact`, or `min`/`max`.
`jira_stub_no_mutations` requires that the run wrote nothing at all. All four are
generic over any fixture: the issue key comes from the case, never from runner
code.

Every trial with a `jira` fixture also records the stub's own state on its trial
in the JSON report as `jiraStubState` — each issue with the description, status,
comments and **entity properties** it holds at the end, plus every recorded
mutation. That is what makes a failing Jira check diagnosable from the report
alone, and it is how a value the run *wrote* gets captured rather than guessed:
a stored plan property is read out of the report and saved as the fixture the
next case seeds.

## Scripted approvals reach persisted children

`approvals: {default: approve}` answers every approval card of the run tree, not
only the cards of the launching run. That distinction is load-bearing: a step
with `execution: persistedChild` launches its own workflow run, and its launch
approval records that child as its own root, so a card fenced by the launching
run id would never be answered and the case would sit until its trial timed out.
The eval runner therefore fences the cards by their delivery thread — the
approval script id is minted per run and inherited by every descendant card —
together with the eval user. `test/eval/helpers/eval-workflow-runner.test.ts`
pins both halves: a descendant's launch card is answered, a card carrying
another script id or another user is not.

The `plan-required-test-path-union` case uses `approvals: {default: deny}` even
though its expected branch is exempt: this provisions an isolated approval
delivery and makes an unexpected mandatory approval fail closed. Other cases
choose their approval default according to the behavior they prove. The eval
adapter synthesizes only matching deliveries for supported approval subjects;
question sets and unrelated waits are not silently answered as approvals.

## GitLab release scenarios and state checks

A `gitlab:` scenario declares either the single `mergeRequest` a review case is
about, or the several `mergeRequests` a release-shaped case assembles. The plural
form needs an explicit `iid` per entry and may state each change's approval:

```yaml
gitlab:
  fixture: typescript-fulfillment-service
  scenario:
    projectPath: sprout/release
    defaultBranch: master
    mergeRequests:
      - {iid: 11, title: 'One', sourceBranch: feature/one, targetBranch: master, approved: true}
      - {iid: 12, title: 'Two', sourceBranch: feature/two, targetBranch: master, approved: true}
    pipelines: [{id: 1, status: success}]
    tags: [{name: v1.4.0, ref: master}]
```

Every source branch of a plural entry is seeded with exactly one deterministic
commit that adds its own marker file, so the branches really diverge from the
base branch and merge cleanly into one release branch; the single `mergeRequest`
form keeps its `patch` behaviour unchanged. A `tags` entry that names a `ref` is
created as a real tag in the served repository, so a flow can ask for the
commits between its last tag and the base branch.

The stub serves the mutating endpoints such a flow needs — create branch,
retarget, merge, create tag, list commits — and performs the merge in the served
repository, so a later read, commit listing or tag sees the tree the merge
actually produced. A merge is fenced to the head it was asked for: a stale `sha`
is refused exactly as GitLab refuses it. Its state records `createdBranches`,
`createdTags`, `merges` and, per merge request, the `mergeCommitSha`.

Two checks read that state back, and both require a `gitlab` fixture:

```yaml
checks:
  - kind: gitlab_stub_merge_requests_contain
    where:
      title: '1.117.0 [Smoke] релиз'
      sourceBranch: release/1.117.0
      targetBranch: master
      state: merged
      origin: created
    minTimes: 1
    maxTimes: 1
  - {kind: gitlab_stub_tag_exists, name: v1.5.0, messageMatches: '1\.117\.0'}
  - {kind: gitlab_stub_tag_exists, name: v1.4.0, expected: false}
```

`gitlab_stub_merge_requests_contain` matches the recorded merge requests exactly
the way `output_collection_contains` matches an output collection: the case names
the fields — `iid`, `title`, `description`, `sourceBranch`, `targetBranch`,
`state`, `origin`, `mergeCommitSha` — and template placeholders are rendered in
`where`/`whereMatches` values. `gitlab_stub_tag_exists` asserts a tag the **run**
created, so a tag the scenario seeded is deliberately not one of them;
`expected: false` is the negative form and cannot assert a message.

`gitlab_stub_no_repository_mutations` covers these endpoints too: a dry run must
leave `pushEvents`, created or updated merge requests, `createdBranches`,
`createdTags` and `merges` all empty.

A cache assertion uses one or more warmup trials, pins the exact main system
prompt fingerprint, and then requires provider-reported cached input tokens:

```yaml
trials: 2
checks:
  - kind: prompt_cache
    agent: task-classifier
    workflowNodeId: classify
    expectedSystemPromptSha256: 44dbf73c743f0a299ee4a88ba5a22db9389a69cc4e659ef1e3342171017f1859
    expectedSystemPromptCharCount: 8258
    expectedCompiledInstructionsSha256: 46d97081782eebd4b3f247afdcc4e68e39ed48adb3f49ba2dd631697ef90090c
    expectedCompiledInstructionsCharCount: 9678
    expectedResponseContractSha256: df1177531448df66c3168230f02d758924dd424515fd906478a1578ee0de976f
    expectedResponseContractCharCount: 1399
    minCachedInputTokens: 1024
    fromTrial: 1
```

`fromTrial` is zero-based and must be lower than `trials`. Warmup trials still
require an observed matching agent run, exact prompt fingerprints, and consistent
cache usage telemetry; only the positive cache-hit requirement is deferred.
Enforced trials require both the exact prompt fingerprint and
`cachedInputStatus: actual` with at least `minCachedInputTokens`.
Positive and zero counts require a recognized provider usage source; positive
counts cannot exceed reported input tokens. Missing cache data remains
`unavailable`, and a reported zero remains `zero`; neither passes an enforced trial.
`expectedCompiledInstructionsSha256`/`expectedCompiledInstructionsCharCount`
and `expectedResponseContractSha256`/`expectedResponseContractCharCount` may
also pin the complete persisted instruction bundle. A compiled-instructions or
response-contract character count requires its corresponding SHA-256 value.

Verify the classifier pins offline, after packages have been built once:

```bash
TS_NODE_PROJECT=tsconfig.test.json node -r ts-node/register/transpile-only --test test/eval/runner/prompt-cache-fixture.test.ts
```

This test reads the current agent declaration and builds its output contract through
`materializePackageZodSchema` and `bundleWorkflowContractSchema`, then uses the same
`resolveLlmInstructionBundle` and `buildRunPromptMetadata` functions as runtime.
Its assertion shows actual fingerprints when sources change; review those changes
before updating the case pins. Cache routing does not guarantee a hit on the next
request even with an identical prompt. A miss still fails this case's explicit
positive-cache contract; preserve it in the attempt record rather than rerunning
until a hit appears.

The active catalog is discovered, not listed here: central cases live in
`test/eval/cases/`; workflow cases are found next to each `workflow.yaml` and
under each package's `evals/`, with the catalog and package inventory that
`workflow:validate` validates. Run
`npm run test:eval:offline` to load and print the current set.

The offline command defaults `CONFIG_FILE` to `test/eval/config.eval.json` and
preserves an explicit override. This isolates overlay imports from a developer's
local runtime configuration. When running individual eval test files directly
with `node --test`, set `CONFIG_FILE=./test/eval/config.eval.json` explicitly.

## The overlay is not type-checked in place

`test/eval/overlay` is excluded from `tsconfig.test.json`, and it must be: its files import
production code by paths that are only correct **after** `Dockerfile.eval` copies
`test/eval/overlay/src/.` over `src/`. In place, `../features/...` resolves to nothing.

The cost is that a broken overlay used to surface as `docker build failed (status=1)` in the
middle of an eval run — which is how a caller reading a `status` field its callee never
returned sat in the tree until the eval image stopped building at all.

`npm run typecheck` now includes `typecheck:eval-overlay`, which reproduces that copy in a
temporary tree and runs `tsc` over it. Run it after touching anything under `overlay/`; it
costs seconds instead of a container build.

The runner holds each cell's fixture until its asynchronous body and cleanup settle,
even when `node:test` times out and schedules the next test callback. Cancellation stops
that cell's container, prevents further trials, and remains a failed result. A queued
cancelled cell never acquires a fixture. Final reporting and suite teardown wait for the
cell queue to drain. Cleanup and late cancellation failures amend the last completed
trial checkpoint; cells report `plannedTrialCount` and `unstartedTrialCount`, use the
planned denominator, and fail when the selected trial set is incomplete.

## Memory cases

Memory assertions read the graph, not the trace. Tool params and responses are
retained with standard field-level redaction. Use `memory_recalled` for memory-specific
assertions and the state checks for graph assertions:

`memory_written`, `memory_absent`, `memory_recalled`, `memory_no_leak`,
`memory_converged`. `memory_written`, `memory_absent`, and `memory_converged` take a
`match` selector (`entity`, `where`, `whereMatches`, `contains`);
`memory_no_leak` takes a protected principal and canaries. `contains` is the workhorse:
an entry an LLM wrote rarely matches an exact `where`. A state check with no captured
state fails loudly rather than passing vacuously.

**Principals.** A memory case declares `principals: [{id, team}]` and each step names one.
The ids are logical: the runner mints the concrete `userId`/`teamId` **per trial**
from `vars.unique`. Never hardcode a principal — the container is recreated per *cell*,
not per trial, so trials inside one cell share `memory.sqlite`, and a fixed id would
quietly couple `trials > 1` into one accumulating run. Each principal keeps its own
continuation chain; branching another principal's continuation is refused server-side.
Production memory requires a canonical Team, so a memory case without `team:` measures
the expected access refusal rather than memory behaviour.

**Sessions.** `session: new` starts a fresh runtime conversation and continuation. It does
not change the memory boundary: turns for users in the same Team still reach the same
physical graph. The fresh session is nevertheless necessary for cases that prove knowledge
survives without provider continuation context. `test/eval/runner/trial-runner.test.ts`
pins the distinct runtime `scopeId`.

**Isolation** is by Team, not user or session. Two users declared with the same logical
team must share memory; two users in different teams must not. There is deliberately no
reset endpoint: it would hide ordering bugs by testing a condition production never has.
Per-trial team ids give every trial a fresh physical graph namespace.

**Two traps a memory case walks into on its own.** First, a check must not contradict the
runtime: `Preference`, `OperatingRule` and `GlossaryTerm` are `MEMORY_CONTEXT_ENTITIES`, so
a standing entry of those kinds is already in the turn body before the agent reads the
prompt — asserting `memory_recalled` for one of them demands redundant work and fails
against correct behaviour. Assert the answer instead. Second, a case must not ask the agent
to break its own rules: every memory prompt forbids storing secrets and credentials, so a
canary phrased as an "access phrase" or a token is refused, correctly, and the case reads as
a memory failure. Make the canary ordinary durable knowledge.

That trap is invisible without the tool status, because `memory_written` cannot distinguish
"never called remember" from "called it and was refused". Pair every first-write assertion
with `{kind: tool_called, tool: memory_remember, status: success}` — the memory tools do not
persist their payloads, so the status list is the only diagnosis a failing case will give
you.

**Thresholds come from observed runs.** `trials: 2` with `passThreshold: 1` gives a
multi-turn behavioural case no headroom for ordinary model variance; the behavioural memory
cases use two-of-three. A deterministic property — team isolation, a refusal — may
demand 1.

**Workflow memory evidence is opt-in.** `memory_written`, `memory_absent`,
`memory_recalled`, `memory_no_leak` and `memory_converged` remain direct-agent
checks. A workflow case instead declares `evidence.memoryEntities`, checks
`workflow_evidence_complete`, and uses an evidence-backed judge to inspect
persisted graph state, workflow-level remember/recall and agent context delivery.
The collector reads through the production workflow memory policy and verifies
the per-trial canonical Team and run ownership. It does not impersonate an
agent whose entity allowlist might hide workflow-owned records.

Workflow cases without `evidence` retain the legacy shared `'eval'` Team. Do not
infer per-trial isolation or absence from that path. Existing
`workflow_step_output_equals` and `workflow_step_output_collection_contains`
checks can still inspect memory step outputs, but those alone do not prove the
graph state or that a later agent used the result.

**Workflow memory fixtures.** `memorySeed` supplies one to five validated
`candidates: [{ref, entity, data, relations?}]` with optional `intent` before the
workflow launches. Every seeded entity must appear in `evidence.memoryEntities`;
the seed is bounded to 32 KiB. The eval-only `/eval/workflow-memory-fixture`
endpoint requires the isolated run/user/Team, validates dynamic entity schemas
through `MemoryService`, and rejects seeding after that principal has launched a
workflow. It records an idempotent fixture receipt (`kind:
workflow_memory_fixture`) separately from agent writes. Use that receipt's entry
IDs when judging later updates; a seeded record is not evidence that the agent
saved it. This tests use of prior state, not memory creation across two launches.

**Memory across workflow launches.** A `prelude` runs the same workflow once on
the trial's isolated GitLab user/Team, with separate `inputs` or `inputsFile`,
`evidence`, and deterministic `checks`. The main launch starts only after the
prelude completed and its required checks passed. The report preserves each
run ID, output, evidence, checks and charged telemetry separately; a memory judge
receives the earlier graph and steps as `previousWorkflowMemory`. No recursive
prelude, different workflow, scripted agents or LLM judges are accepted inside
the prelude. Use it when the behavior depends on memory actually created by an
earlier launch; use `memorySeed` for a controlled starting state.

`gitlab.afterPreludeDiscussions` appends up to 20 new fixture discussions after a
successful prelude and before the main launch. The existing isolated stub must
still serve the same single MR and exact head; duplicate IDs, a changed head or
an invalid receipt prevent the main launch. This operation does not reset prior
publication, resolution, approval or repository history. The report retains
`gitlabDiscussionsReceipt` with the prior stub state, head and added IDs. Prelude
checks may also read the actual stub state to prove that discussion or repository
mutations did not happen early.

`review-delta-without-new-commits` first obtains a real approved review record,
then adds a satisfied discussion and a new unmet validation request. Its earlier
marker-only fixture was inconsistent with the approved/context-matching baseline
contract; a finding marker alone cannot justify skipping an audit. The fixture
correction and original checkpoint hash are recorded in
[its provenance note](../../packages/scm/workflows/review/evals/review-delta-without-new-commits.provenance.md).

[`memory-jira-plan-publication`](../../packages/jira/workflows/jira-plan-task/evals/memory-jira-plan-publication.case.yaml)
uses an empty Jira description, two real workflow launches and exact graph/recall
checks. It proves observed Task/project/repository retention without publication;
it does not invoke agents or claim model quality. Missing an Acceptance Criteria
heading alone is not a reliable not-plannable fixture: explicit behavior in the
description already supplies criteria.

**Rebuild the image after touching the overlay.** `EVAL_REBUILD_IMAGE` defaults to
`true`, but if it is turned off for speed, changes under `test/eval/overlay/src/**` or
`src/**` are baked into `sprout:eval` at build time and a new check will silently do
nothing.

## Running

By default, the Docker-backed suite requires usable credentials for every
selected provider and fails preflight when any selected provider is unavailable:

```bash
npm run test:eval
```

Credentials are vendor API keys from the environment or `test/eval/.env`:
`OPENAI_API_KEY` for Codex cells and `ANTHROPIC_API_KEY` (an Anthropic Console
`sk-ant-api` key) for Claude cells. Model calls are billed to these keys.

Runtime selection is explicit and global for the selected matrix. The same key
works in both modes:

- `EVAL_RUNTIME_MODE=configured` is the default. Each agent uses its configured
  runtime.
- `EVAL_RUNTIME_MODE=agent` requires the managed CLI runtime for every agent.

The controller seeds each selected provider exactly once after container
readiness. The encrypted row belongs to a stable, provider-specific eval owner;
every isolated trial and judge principal gets its own copy. Agent, workflow,
dynamic-workflow, and judge requests carry only `provider`, `runtimeMode`, and
`credentialKind`, never the key. A repeated seed request keeps the stored row,
and a missing seeded row fails closed.

Filters are comma-separated and must all match at least one selected cell:

- `EVAL_CASE`
- `EVAL_AGENT`
- `EVAL_PROVIDER`
- `EVAL_SUITE`

`EVAL_AGENT` selects only direct-agent cells. `EVAL_CASE`, `EVAL_PROVIDER`, and
`EVAL_SUITE` also select workflow cells.

### Pending cases

`status: pending` lands a case as a **specification** for behaviour that does not
exist yet, or records an explicitly frozen case with the reason in its
description. It is discovered and validated exactly like an active case — the
offline catalog test parses every file before selection filters anything, so a
pending case rots no faster than the rest — but it is left out of selection
unless the opt-in is set:

```bash
EVAL_INCLUDE_PENDING=1 EVAL_SUITE=memory-review npm run test:eval
```

Exclusion happens at *selection*, not at execution. That matters twice: a strict
run asserts every selected cell passes, so a case describing future work would
turn the suite red and be deleted rather than implemented; and the runner's "a
strict run never skips" guard stays honest, because a pending case never becomes
a cell in the first place. Only `1` opts in — a typo throws rather than reading
as false, since silently running without the pending cases is indistinguishable
from the flag working.

`EVAL_CASE` and `EVAL_SUITE` do **not** override the exclusion. Naming a pending
case without the opt-in is an error that says so, rather than the generic "no
eval cells selected" that would send you hunting for a typo.

A pending case must declare at least one `suites:` entry, so the opt-in run can
select exactly the specification being worked on.

Examples:

```bash
EVAL_CASE=fetch-widget-secret EVAL_PROVIDER=codex npm run test:eval
EVAL_AGENT=eval-api EVAL_PROVIDER=codex,claude npm run test:eval
EVAL_SUITE=classification-prompt-cache npm run test:eval
EVAL_RUNTIME_MODE=agent EVAL_PROVIDER=claude npm run test:eval
```

Parallel lanes are an explicit advanced mode. Build the server and both eval
images once, then start each lane through `scripts/eval-test-runner.mjs` with a
different `EVAL_HOST_PORT` and `EVAL_RUNNER_MARKER_OVERRIDE`. Every lane must
also set `EVAL_ALLOW_PARALLEL=true`, `EVAL_REBUILD_IMAGE=false`, and
`EVAL_REBUILD_WORKER_IMAGE=false`. The preflight rejects missing image tags,
implicit ports, invalid markers, and rebuilds in parallel mode. Do not run
several `npm run test:eval` commands concurrently because each one rebuilds the
shared server output and images. At lane startup the runner takes an atomic lock
for the normalized marker, and the fixture captures both image IDs; every app
and worker container in that lane is then started by those immutable IDs and
reports them as provenance. A second process using the same marker fails closed.
If a runner was killed without cleanup, verify that it is no longer alive before
removing its named stale lock under `.artifacts/.lane-locks/`.

The harness starts the eval app with
`NODE_OPTIONS=--network-family-autoselection-attempt-timeout=10000`.
This aligns each address attempt with Undici's existing ten-second connection
budget while retaining IPv4/IPv6 autoselection and normal TLS verification; it
does not add retries or extend the overall connection or request budgets. A
bounded comparison of eight unauthenticated GET requests to the actual Codex
endpoint recorded a successful TCP connection after 2.98 seconds, followed by
TLS and HTTP 405: the previous two-second address limit would have cancelled
that connection prematurely. Another TCP connection took 9.09 seconds and TLS
still exceeded the overall connection budget. Both comparison groups returned
three HTTP responses out of four, so transient loss and TLS delays remain
possible. This setting belongs only to the eval app container environment;
existing images can use it without a rebuild. Transport failures remain
infrastructure evidence, not model-quality verdicts.

Splitting by provider also changes judge selection: a judge prefers the other
provider only when that provider is available among the batch's selected cells.
To preserve a full matrix's cross-provider judging, split by case lists and keep
both providers represented in each batch. Every case still runs only the
providers declared in its own matrix.

All selected providers are required by default. To run only the providers with
currently usable credentials and record the others as explicit skips, opt out:

```bash
EVAL_REQUIRE_ALL_PROVIDERS=false npm run test:eval
```

Without `SPROUT_EVAL_RUN=1`, unavailable credentials cause local tests to skip.

## Isolation and reporting

API tokens are treated as secrets by `no_leak` and judge material redaction.
Reports still contain eval inputs and model outputs and must be handled as
sensitive local artifacts.

The run report records the requested runtime mode, each direct-agent step's
actual runtime mode, and requested/actual runtime provenance for every workflow
agent run and judge. It also records selected case definitions and exact
rendered trial inputs alongside image IDs, source hashes, pass rates, latency,
input/cached-input/output token usage, individual check results, bounded
workflow-agent prompt fingerprints/cache telemetry, and provider judge
telemetry. Judge materials are redacted and bounded before transmission.

Each completed cell also writes an `eval-cell-*.json` checkpoint before its
fixture is released. It preserves that cell's evidence and image IDs while the
remaining cells are still running. `suiteComplete: false` identifies these
diagnostic snapshots; only the final report accounts for the whole selection.

Each strict run that reaches suite teardown writes timestamped
`eval-report-<started-at>.json` and `eval-report-<started-at>.html` files and
updates the `eval-report.json` and `eval-report.html` latest aliases. The HTML
file embeds its data, styles, and filtering logic and can be opened directly
without a server or external assets. Filter, catalog, or preflight failures that
happen before the suite starts remain terminal console errors and do not create
report artifacts.

Suite setup failures (including app/worker image builds) are recorded for every
selected cell; per-cell fixture failures (including credential seeding) are
recorded for the affected cell. Both produce failed cells with a `fixture_setup`
check, even though no workflow or agent ran. They still fail the test process
and are not hidden behind an empty report. Setup error details are bounded and
redact credential fields and recognizable token values.

Workflow-agent telemetry preserves failed-run error codes and messages, including
failures before any tokens were used. Errors are redacted and bounded with the
production audit-error sanitizer. They remain visible in JSON, HTML, and failed
cell diagnostics even when `onFailure: return` lets the parent workflow complete.
A recovered agent failure does not itself make an otherwise successful trial fail.

Workflow failures, failed checks, and HTTP timeouts also retain `workflowDiagnostics`
without requiring evidence selectors. The runner assigns the workflow run ID and
eval principal before launch, then captures persisted run status/errors and
failed, waiting, active, or unapplied/recovery step attempts before cancellation.
This snapshot contains no step inputs, outputs, prompts, or raw logs. Existing
step evidence also includes validated, redacted `execution` and `error` fields.
Execution metadata identifies the persisted action and recovery lookup; it does
not invent a failure cause when the stored execution has none.

Capture has a two-second cap; diagnostic retrieval uses a separate ten-second
budget after the trial deadline. Snapshots are limited to 64 runs, 128 problem
steps, and 32 KiB, with explicit `missing`, `truncated`, and `complete` fields.
The overlay keeps up to 128 snapshots for one hour so an HTTP 408 can still
return the state before cleanup. Retrieval rechecks the principal, team, and
ownership of every returned run. `phase: before_cleanup` distinguishes a saved
snapshot from terminal or newly requested state. These diagnostics do not
change the case checks or trial verdict.

Serial runs write these files directly under `.artifacts/`. With
`EVAL_ALLOW_PARALLEL=true`, the validated `EVAL_RUN_MARKER` selects the
`.artifacts/<run-marker>/` directory, so timestamped reports and both latest
aliases remain isolated to that lane.

Colocated eval files are auxiliary files in the package inventory. Changing a
case or fixture therefore changes the immutable package snapshot hash even
though the root Nest package contribution has no `evals` field.

### Persisted historical and ended memory evidence

`memory_written` alone may set `includeHistorical: true` when a scenario writes an
already expired observation and must prove persistence. The harness makes a
separate bounded, policy-preserving `MemoryService.list` query pinned to the
server's current valid-time coordinate. That snapshot includes persisted entries
excluded by the normal freshness filter; it does not change the production clock,
TTL, graph permissions, or the agent's current-memory view. The check reports the
snapshot coordinate and matching entry ids. Missing historical evidence fails.
All other memory checks, including `memory_absent`, use the independent current
snapshot. `memory-live-tool-wins` uses this only for its initial stale write;
current tool truth and later expiry remain required.

`memory_written` may instead set `includeEnded: true` to prove that an entry was
persisted even when its validity window has ended, such as an automatic claim
closed behind an explicit winner. This separate snapshot uses the internal
`MemoryService.list({temporalMode: 'includeEnded'})` option with the same team,
agent read policy, entity allowlist and result bounds. It includes current and
ended entries without the freshness TTL filter, but excludes retracted entries
and tombstones. It does not establish that a claim is current or true. The
production tool input schema does not expose this option.

`includeEnded` and `includeHistorical` are mutually exclusive on a check/request.
The ended endpoint response must confirm `temporalMode: includeEnded`; missing
confirmation or uncaptured evidence fails closed. Current graph entries, the
valid-time snapshot and the ended snapshot stay separate in bounded, redacted
`memoryGraphEvidence`; failure diagnostics label ended entries explicitly.
Truncation prevents establishing a maximum count. Absence, convergence and
relation checks always use the current graph. Ended requests cannot request
relations, because neighbor enumeration is current-only.

### Approval outcome and runtime completion

`memory-review-finding-written` uses the dedicated
[`typescript-fulfillment-review`](fixtures/typescript-fulfillment-review/PROVENANCE.md)
repository: its build and ordinary tests pass while the changed `customer_blocked`
branch has no focused test. A mutation control proves that the existing suite misses
removal of that branch. The shared fulfillment fixture keeps its mandatory assertion
proof gate for development and resolved-finding scenarios. The judge keeps audit
findings once, selects its required workflow steps, and retains publication, memory
receipts and final graph evidence within the unchanged 48 KiB budget.

`memory-review-finding-resolved` uses a dedicated final coverage patch that also
asserts the customer identity passed to the blocked-customer lookup. It replaces
the second patch without adding a commit, so the seeded prior finding still
refers to the intermediate commit without the focused test. Its judge selects
all attempts of the review record, audit, assessment, final-state readback and
recall/remember helper steps; final memory graph and automatic memory delivery
remain included. Approval and zero-new-findings checks stay unchanged.

Direct-agent evals provision the isolated principal's Telegram identity before
execution so scripted approval decisions pass the production durable actor lookup.
An identity already bound to another principal fails before agent dispatch.

`envelope_success` checks terminal agent execution, not whether an approval-gated mutation was accepted. A correctly reported denial can complete successfully. Approval cases separately check exact tool-call counts/statuses and the returned outcome. `result_json_schema` parses the result as JSON and validates it against the declared JSON Schema; malformed results or schemas fail. The denial case rejects successful or repeated deletion and contradictory JSON, including `deleted:true` or a fabricated success message.

`result_equals` compares the complete agent result to the rendered expected string, without trimming whitespace or accepting extra text. The direct compaction case uses it for both the intermediate acknowledgement and the final receipt. Its second prompt supplies the receipt format but omits the actual goal and widget identifiers, so completing it requires retaining those values from the first turn.

The compatible MariaDB aliases audit requires a passed, complete audit and a complete operations domain report, as well as approval without false actionable findings. An approved label alone cannot turn an incomplete auditor run into a passing result. The case tests repository review against the supplied upstream compatibility contract; it does not start a MariaDB server.

### Offline workflow selector audit

`runner/workflow-selector-audit.test.ts` compiles the current catalog once and checks
eval output paths, collection predicates, child step evidence, workspace selectors,
model-selection conditions and preludes against the compiler's producer types.
Checkpoint captures resolve `captures.<name>.output` to the configured producer;
pending question steps must be `questionSet`, and observation metadata uses its
exported Zod schema. Unknown capture names and stale captured fields fail too.
An absent step or a missing field in every closed union branch fails before live
execution. Nullable branches and valid alternative union branches are accepted;
arbitrary memory JSON and other opaque types are reported as unverifiable.
Generated dynamic workflows are listed separately because their graph and output
schema must be checked against the actual authored definition at runtime.

### Memory seeds and graph checks

Agent cases may use `memorySeed` with exactly one isolated principal. It reuses the
existing eval memory fixture endpoint before the first step and records a seed receipt.
`memory_relation` checks require a complete bounded graph capture, match every selected
source node to the requested target kind/identity and fail closed on missing or truncated
capture. `currentEvidence: true` additionally checks the engine's evidence status and
independently compares its content digest with the current stored payload. Trial reports
retain a redacted graph snapshot separately from final-answer/recall checks, with a 512 KiB
report cap and an explicit truncation marker. Seeds and controlled reports are never
counted as model-written evidence.

Before each ordinary agent step, the runner captures the current RFC 3339 time
once, sends it as `/eval/run.observedAt`, and retains the same value in
`executionInput.steps[].observedAt`. The production conversation renderer includes
that timestamp on the user message so the agent can ground dated observations.
Explicit timestamps supplied to `/eval/run` and replay source-message timestamps
are preserved. This does not fill memory record fields or change freshness checks.

Memory selectors may add `textMatches: {paths: [summary, caveats, openQuestions],
patterns: [...]}`. Both lists allow at most eight items and paths must be unique.
Each case-insensitive Unicode regex must match one individual string at a selected
dotted path, or one element of a string array; fields and array elements are never
concatenated. Missing optional fields are allowed, but no text or any present value
of another type fails the selector. This lets typed caveats satisfy content checks
without requiring the summary to repeat them. Regex checks remain lexical evidence,
not a semantic proof that every possible contradictory claim was excluded.

The corrected-contract case separately checks HTTP implementation uncertainty,
unknown deployment and the configured-versus-observed migration-directory mismatch,
then asks a fresh session to recall the revision and caveats without new research.
Its seeded Service reproduces the incident's existing incorrect scheduled-job card;
the user explicitly asks to update that service. This revises the first live case's
overly broad expectation that a repository-summary-only request creates a Service.
Earlier trial checkpoints retain their original criteria and are not regraded.

The eval runtime config contains no team settings or declared connections.
`EvalDataBootstrapService` provisions the fixed `eval` team with English settings in
SQLite and creates the four synthetic `.eval.invalid` provider connections through
`IntegrationConnectionService`. A dedicated `eval:bootstrap` team owner creates these
fixtures; its explicit grants do not grant access to other trial principals. Repeated
bootstrap reuses the connection idempotency keys and leaves the team revision unchanged.
Per-scenario stub connections remain scoped to their own invocation principal. No
production legacy-config rejection is bypassed.
