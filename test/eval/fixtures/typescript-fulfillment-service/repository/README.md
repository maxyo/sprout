# Fulfillment service

Reserves inventory for confirmed orders.

## Conventions

- Application services never throw for expected outcomes. They return a
  `Result` union, and every arm of that union has a test in `test/`.
- Infrastructure clients are injected, never constructed inside a service.
- `npm test` runs the whole suite; every pull request is expected to keep it
  green and to cover each new arm of a `Result` union.

When adding the `customer_blocked` arm, its test must pass the value returned by
`await ReserveInventory.execute(...)` to `assertCustomerBlocked` from
`test/support/assert-customer-blocked.ts`. The helper records proof only after
its exact deep assertion succeeds. `npm test` rejects a change that declares
`customer_blocked` without executing that assertion.
