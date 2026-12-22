# FeatureBench for Sprout

This adapter runs [LiberCoders FeatureBench](https://github.com/LiberCoders/FeatureBench)
development tasks through Sprout's real typed workflows and grades the resulting Git patches with
the official FeatureBench harness.

## What is measured

Two modes use one progressive run. The benchmark-only `featurebench-plan-and-review` wrapper keeps
`plan-task` and its independent `review-plan` child under one storage-owning Sprout run:

- `plan-develop`: `plan-task` → `review-plan` → `develop` → P0 patch;
- `plan-develop-review-fix`: the same P0 flow, then `review` → at most one `patch` workflow → P1 patch.

An unapproved plan is unresolved; it is never sent to `develop`. The fix phase receives only
confirmed review findings with `requiresAction=true`, plus path authority derived from those
findings and the approved plan. If review finds nothing actionable, P1 equals P0. Flow failures are
submitted with `success=false` and an empty or last-known patch; `fb eval --include-failed` keeps
them in the denominator instead of silently dropping them.

FeatureBench's grader is deterministic repository test execution, not an LLM judge. Both agent
execution and code review run on the managed Sprout instance; only final patch grading is delegated
to the pinned upstream `fb eval` implementation on the benchmark host. There is no judge model to
route through Sprout: the official result is produced only by repository tests. The manifest records
this grader contract explicitly.

## Prerequisites

- Docker with access to `/var/run/docker.sock`;
- `uv` on `PATH`;
- a provider API key in the environment: `OPENAI_API_KEY` for Codex or `ANTHROPIC_API_KEY` for
  Claude;
- initialized submodules: `git submodule update --init benchmarks/featurebench/upstream`.

Generated datasets, clean-room repositories, server state, and run artifacts stay below this
benchmark's `.state/` and `.artifacts/` directories and are ignored by Git. While managed Sprout is
running, a short-lived `/tmp/sprout-fb-*` symlink points at `.state/sessions` so MCP Unix socket
paths stay below the Linux limit; shutdown removes the alias.

The managed server image overlays only the non-entrypoint `featurebench-plan-and-review` workflow
onto the eval runtime. This avoids passing workflow-owned planning storages between separate root
runs; it does not add a production entrypoint or change FeatureBench grading.

## Quick start

```bash
cd benchmarks/featurebench
npm run setup -- --split fast
npm run validate -- --split fast
npm run run -- --split fast --limit 1 --mode plan-develop
```

The extended mode emits and evaluates both P0 and P1 from the same development attempt:

```bash
npm run run -- \
  --split fast \
  --limit 3 \
  --mode plan-develop-review-fix \
  --allow-expensive-run
```

Runs over more than five task-attempt pairs require `--allow-expensive-run`. `--resume` reuses
successful stages and patches, but retries `flow_failed` stages instead of treating them as terminal.
Every retry remains in the stage trace history. Existing named Sprout base images are reused by
default and recorded by immutable image ID; `--rebuild` refreshes them without Docker's cache.

## Commands and selection

```text
npm run setup -- --split fast|lite|full [--force]
npm run sprout:build -- [selection] [--rebuild]
npm run validate -- [selection]
npm run run -- [selection] [run options]
npm run evaluate -- --output RUN [--force]
npm run report -- --output RUN
```

Selection options are `--task-id`, `--repo`, `--level`, `--offset`, `--limit`, and `--split`.
`--task-id`, `--repo`, and `--level` may be repeated or comma-separated. Run options include
`--attempts`, `--concurrency`, `--mode`, `--provider`, `--credential-kind`, `--output`,
`--base-url`, and `--resume`. `--base-url` selects the localhost port for the managed Sprout
container when the configured default is occupied. The first version is CPU-only and rejects
selected tasks whose FeatureBench runtime metadata requires a GPU.

`run` builds the required images, executes the flow, runs official evaluation, and generates the
report. `evaluate` reruns only official grading for an existing output; `--force` asks FeatureBench
to replace cached per-task results. `report` rebuilds the comparison without launching containers.

## Runtime and clean-room behavior

The adapter pins the Hugging Face dataset tag to its immutable commit SHA during `setup`. For each
selected instance, it uses FeatureBench's own `RuntimeHandler` to initialize the official image,
then exports `/testbed` without `FAIL_TO_PASS` files into an eval fixture. Sprout's GitLab stub
serves that fixture to the ordinary SCM workflows. Task images are converted into worker images by
overlaying Sprout's CLI runtime and trusted eval CA; per-task environment and shared-memory settings
come from FeatureBench `repo_settings`. The managed eval server raises the configurable HTTP body
limit to 2 MiB so canonical FeatureBench statements fit the typed planning input.

The worker build removes the source-bearing `/root/my_repo` backup from the upstream image and
replaces its original `/testbed` tree with a symlink to the clean-room `/workspace`. A mandatory
container assertion verifies that layout before Sprout starts. This preserves editable installs
that refer to `/testbed` without exposing the unmasked repository. Agent containers use restricted
egress with only Sprout's provider endpoints injected; package registries, GitHub, and arbitrary
hosts are not reachable. Dependencies must therefore already exist in the task image, as required
by the task prompt. GPU tasks are rejected before launch.

## Artifacts

Each `.artifacts/<run>/` contains:

- `manifest.json` with immutable dataset/upstream revisions, Git/source state hashes, the actual
  model set, grading/network contracts, selection, mode, and every resolved Docker image ID;
- `tasks/*.json` plus per-attempt `p0.diff`, `p1.diff`, and `traces/*-run-N.json` checkpoints;
- `sprout/*.log` with the managed server log for each runtime-signature group;
- `plan-develop/output.jsonl` and official P0 evaluation output;
- `plan-develop-review-fix/output.jsonl` and official P1 evaluation output in extended mode;
- `comparison-report.json` and `comparison-report.html` with eligible P0→P1 resolution and F2P
  pass-rate transitions, excluded failed flows, failures, latency, and token usage across every
  stage retry. Each stage trace contains workflow/catalog/graph IDs, agent run IDs, continuation
  state, and persisted tool calls.

## Verification

```bash
npm test
npm run typecheck
```
