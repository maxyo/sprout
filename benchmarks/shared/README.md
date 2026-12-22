# benchmarks/shared

Adapter code shared by the benchmarks under `benchmarks/`. It is benchmark code under the
rule stated in [../README.md](../README.md): nothing here enters production source or the
ordinary test suite.

This is a plain directory, not an npm workspace. It resolves `zod` and `typescript` from
the repository root (`../../node_modules`) exactly the way `benchmarks/longmemeval` does.
Consumers compile it into their own `dist` instead of depending on a built artifact:
`benchmarks/sprout-memory/tsconfig.json` sets `rootDir: ".."` and includes
`../shared/src/**/*.ts`, so `../../shared/src/<module>` resolves identically in source and
in emitted JavaScript. The local `package.json`/`tsconfig.json` exist so the unit tests
here can run standalone.

## Modules

| Module | Purpose |
|---|---|
| `paths.ts` | `resolveContainedPath` (canonical copy), `ensureDirectory`, `makeStateDirectory` |
| `process.ts` | `runCommand` / `commandOutput` over `child_process.spawn`, with a timeout and bounded capture |
| `docker.ts` | two-stage image build (`buildEvalBaseImage` → `buildDerivedImage`), image id resolution, container removal and logs, localhost port checks |
| `managed-server.ts` | `startManagedServer`: `docker run -d --network host`, readiness polling with container-liveness checks, log capture on failure, `restart()` preserving the state directory |
| `sprout-contracts.ts` | zod schemas for every parsed `/eval/*` and `/bench/*` response |
| `sprout-client.ts` | `SproutHttpClient`, one class over both HTTP surfaces |
| `snapshot.ts` | `diffMemorySnapshots` / `snapshotDigest` over the `/bench/memory/snapshot` shape |
| `formation.ts` | `FormationJobWatcher`, polling `GET /eval/formation/:sourceRunId` |
| `fingerprint.ts` | canonical JSON, sha256, run-identity fingerprints |
| `credentials.ts` | `loadCodexCredentialSeed` (`OPENAI_API_KEY`) |
| `tokens.ts` | token accumulators that record incomplete usage reports instead of hiding them |
| `report-scaffold.ts` | HTML escaping, a theme-aware document shell, tables, pagination |

## Conventions

- Strict TypeScript, CommonJS output, no `any`, no Nest, no native dependencies.
- Every HTTP response is parsed with a zod schema. The schemas are non-strict: unknown
  keys are tolerated so a newer server does not break an older adapter, while every field
  a benchmark asserts on is required. Fields that exist only in a derived image — the
  formation response's `admission`/`phases` and the trace's `memoryRecall` — are optional
  with defaults, so attaching to a plain `sprout:eval` server parses cleanly and the
  benchmark's check layer can report the telemetry as unavailable.
- `startManagedServer` supplies **no** env, mount or port defaults of its own. The caller
  passes the whole env block, the mounts and the readiness probe, which is what makes the
  module reusable across benchmarks with different runtime configuration.
- `resolveContainedPath` here is canonical. `benchmarks/sprout-memory/src/artifacts.ts`
  still carries its own older copy; de-duplicating it is a follow-up, and
  `benchmarks/sprout-memory/src/index.ts` must never re-export this package (that would
  make the name an ambiguous export from the barrel).

## Commands

```bash
cd benchmarks/shared
npm run typecheck
npm run test      # builds, then node --test 'dist/test/**/*.test.js'
```

No test here needs Docker, a network or provider credentials. The `docker run` argv is
built by the pure `buildDockerRunArgs` helper precisely so it can be asserted without a
Docker daemon.

`benchmarks/longmemeval` still carries its own copies of this behaviour; migrating it onto
this package is an explicit follow-up and no file under it is touched here.
