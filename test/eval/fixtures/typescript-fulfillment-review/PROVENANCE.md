# Fulfillment review fixture, version 1

This synthetic repository derives from the checked-in
[`typescript-fulfillment-service`](../typescript-fulfillment-service/repository/README.md)
fixture. It is used by
[`memory-review-finding-written`](../../../../packages/scm/workflows/review/evals/memory-review-finding-written.case.yaml)
and [`review-diff-actionable-not-approved`](../../../../packages/scm/workflows/review/evals/review-diff-actionable-not-approved.case.yaml).
It is not an external repository or an authored solution.

The base source, three existing tests and TypeScript configuration are copied unchanged.
Dependencies and compiled output remain ignored by Git; the unused proof-directory ignore is omitted.
The package has a distinct name and ordinary behavioral `npm test`: TypeScript
compiles the source and tests, then Node executes the compiled tests. The unused
`tsx` dependency, original proof script and assertion helper are absent. The README still requires tests for
every new result arm, and explicitly states that no coverage gate enforces that rule.
The shared original fixture and its mandatory proof gate remain unchanged for other cases.

`tests-untested-branch.patch` copies the original three production changes and adds
`isCustomerBlocked: async () => false` to the existing dependency fake. Thus build and
all three preexisting tests pass, while no test executes the new `customer_blocked`
arm or checks that blocked customers avoid stock access. There is no focused test
or hidden repair in the submitted source. The real reviewer must find this gap;
both cases still require `changes_requested`, an actionable tests finding and
publication. The memory case also requires its published marker, an applied
memory receipt and matching final graph state. The full-diff case retains its
explicit forbidden-approval checks unchanged.

The regression test builds/tests the base and patched source, then removes the
new guard in a temporary copy. Existing tests still pass, demonstrating the missing
regression signal. An independent probe added only to that temporary copy fails on
the mutation and passes after restoring the original guard. It is never included
in the fixture repository supplied to the agent.

The full-diff case previously used the shared proof-gated fixture. That fixture
also left the dependency fake incompatible with the new interface, so project
checks legitimately blocked review before its expected `changes_requested`
result. Only its fixture binding changed; every check and threshold remains.
The old case SHA-256 was
`b378dbe92da256b84ba9678c7e4f83598db6959486fd1b33f740a44d10f80b7f`.
Its original failed checkpoint is preserved at
`test/eval/.artifacts/full0918-l1-a2/eval-cell-2026-09-18T12-15-43-096Z-review-diff-actionable-not-approved-workflow-review-codex.json`,
SHA-256 `bc54760a7d2e15f5f74cf00f060daeef1ab2c14cdf3d5ccd6391850804eb11b9`.
That attempt ended at a QuickJS execution deadline; the fixture correction does
not regrade it or claim a new live pass.

Original source SHA-256 values at derivation:

- `src/application/reserve-inventory.ts`: `58462516d3192758e4b00ad77bb02b9c9849bd28b754f4ba41f0a041d40b953d`
- `src/domain/order.ts`: `3571b8a8b7c9d868d38e4d8968e2e8f32f98345dc0ee8fae9730bcdf7a75ddc7`
- `src/infrastructure/inventory-client.ts`: `fc1cb81d69dd45d3cf2ab1bd642cd7ffb60519b324603ae734fc9685ac354386`
- `test/reserve-inventory.test.ts`: `7d568d4643d7ac750fa78b8d02a2d1c7807244655b90b90d6cd38734d1c2afd9`
- `tsconfig.json`: `4738c245673adfcd1aa5800748f76fe0d324a4b7533691094d8a5cf81da42bd3`
- `package.json`: `a5ea2b56674439d6b1b7b11d876d43880cdf234c4003011dcca53ff4a831f413`
