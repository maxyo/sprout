# `@sprout/calendar`

The package exposes Google Calendar reads and mutations through the same `@Tool`
surface. The host executes mutating tools through its durable action journal,
using the tool's intrinsic approval floor and idempotency contract.

| Tool | Approval floor |
| --- | --- |
| `create_event` | `normal` |
| `update_event` | `normal` |
| `delete_event` | `critical` |
| `rsvp_event` | `normal` |

Every mutation requires the durable invocation `idempotencyKey`, performs its
provider read before writing, and returns the declared output contract. A
matching pre-read is a successful no-op. Mutation tools do not expose a
package-level reconcile phase; uncertain outcomes remain owned by the host
action journal.
