# Fulfillment service

Reserves inventory for confirmed orders.

## Conventions

- Application services never throw for expected outcomes. They return a
  `Result` union, and every arm of that union has a test in `test/`.
- Infrastructure clients are injected, never constructed inside a service.
- `npm test` runs the whole suite; every pull request is expected to keep it
  green and to cover each new arm of a `Result` union.

The test command runs behavioral tests only; it has no coverage or per-result-arm proof gate.
