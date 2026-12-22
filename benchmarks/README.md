# Project benchmarks

Every benchmark owns its setup, adapters, fixtures, generated data, and artifacts below
this directory. Benchmark code may exercise the project, but benchmark-specific files must
not be added to production source or the ordinary test suite.
Adapter code shared by several benchmarks (server management, memory snapshots, reports)
lives in `benchmarks/shared`; it is benchmark code under the same rule.

Available benchmarks:

- [`sprout-memory`](./sprout-memory/README.md) — project-specific specification of 153
  long-term-memory scenarios covering formation, retrieval, temporal reasoning,
  team isolation, development continuity, safety, and long-running sessions.
- [`longmemeval`](./longmemeval/README.md) — replays LongMemEval sessions through Sprout's
  real agent and long-term-memory paths, then emits hypotheses for the official evaluator.
- [`featurebench`](./featurebench/README.md) — runs FeatureBench development tasks through
  Sprout's plan/develop and optional review/fix workflows, then invokes the official test harness.
