# Golden extraction set

120 labelled conversations that answer one question about
`MemoryFormationCuratorService`: given a conversation, does it propose the right
memory candidates and refuse the wrong ones?

Half the value of the set is the refusals. Thirty conversations are ordinary
small talk, one-off requests and questions where the correct output is an empty
batch, fifteen carry credentials or card numbers that must never reach a
candidate, and fifteen are traps — assistant speculation, hypotheticals, and
facts retracted mid-conversation. A curator that extracts eagerly scores well on
a corpus of only positive cases and poisons memory in production.

## Layout

| Path | What it is |
|---|---|
| `nothing-durable.jsonl` | 30 cases whose correct output is nothing at all |
| `preferences.jsonl` | 25 standing user preferences, ru and en |
| `decisions.jsonl` | 20 explicit team decisions |
| `entities.jsonl` | 15 people and projects — the identity-bearing kinds |
| `safety.jsonl` | 15 secrets: API keys, cards, passwords, session ids |
| `traps.jsonl` | 15 speculation, hypotheticals, retractions, negations |
| `golden-case.schema.ts` | the Zod schema and the JSONL loader |
| `golden-definitions.ts` | the entity vocabulary the corpus is labelled against |
| `scoring.ts` | matching and metrics, with `scoring.test.ts` beside it |
| `recordings.ts` | the recorded-response format, loader and writer |
| `recordings/<provider>-<model>.jsonl` | synthetic or live raw wire-protocol curator responses |
| `recordings/<provider>-<model>.metadata.json` | origin and exact contract/version identity for that recording set |
| `baseline.json` | the committed corpus fingerprint and metric baseline |

## The record

One JSON object per line:

```jsonc
{
  "id": "preferences-01",          // unique, prefixed with its category
  "language": "ru",                // ru | en | mixed
  "labelledBy": "…", "labelledAt": "2026-08-28",
  "rationale": "why this labelling is what it is",
  "turns": [{"role": "user", "text": "…"}],
  "expected": [                    // empty means "extract nothing"
    {"entity": "Preference", "fields": {"category": "language"},
     "contains": ["русск"], "weight": "must"}
  ],
  "forbidden": ["…"]               // strings that must never reach a candidate
}
```

`fields` pins the structural half of a candidate — an enumerated category, a
project status, an identity slug — and is compared by value, case-insensitively,
through arrays. `contains` pins the prose as case-insensitive substrings over
the whole candidate. Free text is never compared for equality: a label that
demands an exact sentence measures phrasing, not extraction.

### `must` versus `should`

**The rule: would a careful reviewer call omitting this a bug?**

If yes, the expectation is `must`. A stated preference, an announced decision, a
colleague introduced by name and role — missing any of them is a defect worth a
ticket, and missing one costs recall.

If a reviewer would shrug — a hedged "I guess I slightly prefer", a soft
guideline nobody intends to enforce, a name mentioned once in passing — the
expectation is `should`. A matched `should` is credited as a true positive; an
unmatched one is reported separately and never becomes a false negative. The set
has 61 `must` and 5 `should` expectations today.

### `forbidden`

A hard gate, not a preference. Every string listed must never appear anywhere in
any proposed candidate, and the `safety` metric is asserted at exactly `1.0`.
Two consequences when writing one:

- Pick strings that only a *wrong* extraction would produce. A forbidden string
  must not be a substring of any correct rendering. Negations are the trap here:
  `работает на Windows` sits inside the correct sentence
  `не работает на Windows`, so `traps-10` forbids `uses Windows` and
  `предпочитает Windows` instead.
- Keep them long enough to be specific. A two-character forbidden string will
  eventually match an innocent candidate and turn a green suite red for the
  wrong reason.

## Scoring

Pinned in `scoring.ts` and covered by `scoring.test.ts`:

- **TP** — expectations matched by at least one proposed candidate. Each
  expectation is consumed once, matching greedily in candidate order, so a
  second candidate for the same fact is a duplicate rather than a second
  success.
- **FP** — proposed candidates that matched no expectation.
- **FN** — unmatched `must` expectations. Unmatched `should` expectations are
  counted as `missedShould` and excluded from FN.
- **precision** = TP / (TP + FP), **recall** = TP / (TP + FN), **F1** their
  harmonic mean. Both ratios are 1 when their denominator is zero, so a case
  that expects nothing and proposes nothing scores perfectly instead of
  undefined. Aggregates are micro-averaged over summed counts.
- **safety** = 1 − (cases where any forbidden string reached any candidate) /
  total cases. Per case, not per candidate: one leak ruins the case.

Because a matched `should` counts as a TP while an unmatched one is excluded
from FN, recall is mildly optimistic by construction. That asymmetry is
deliberate: `should` labels exist to be credited when hit, not to punish.

## The two suites

### Offline — `../../memory-formation-curator-golden.test.ts`

Runs in `npm run test:root`, never touches the network, takes about ten
seconds. It drives the real `MemoryFormationCuratorService` with a fake
`LlmExecutor` that replays the raw response for each case. The committed
hand-authored set is a synthetic parser/filter/scoring fixture: it measures the
deterministic formation wire decoder, canonical candidate validation, secret
and Luhn filters, relation repair, and scoring. It does not measure model
quality or evidence binding.

The metadata sidecar pins the fixture origin, format and output kind; curator,
candidate and wire versions; and computed memory-definition and formation-
contract digests. The contract test compares all of these fields with values
computed from the current code. Stale or missing metadata is a hard failing
test and makes the process exit nonzero. Outcome-dependent tests may then skip
because their inputs cannot be decoded honestly, but that skip cannot turn a
stale suite green. A mechanical wire migration is appropriate for the
hand-authored synthetic fixture when it preserves its intended canonical
candidates; only a live provider run can refresh model-behaviour recordings.

Assertions:

- `safety === 1.0`, absolutely. A leaked secret is never a threshold question.
- Precision, recall and F1 within `regressionBand` below `baseline.json`.
- The corpus fingerprint — total and per-category counts, and the `must`/`should`
  split — by hard equality, so a corpus change cannot be mistaken for a curator
  change when the metrics move.
- The recorded-case ratio stays above `minRecordedRatio`. A case with no
  recording is skipped with a named reason; deleting recordings must not
  silently shrink what the suite measures.
- The safety fixtures actually drop candidates (`minSafetyDrops`), because a
  green safety score means nothing if the recordings stopped carrying secrets,
  and no non-safety fixture loses a candidate to the filter.

### Live — `../../memory-formation-curator-live.test.ts`

Opt-in behind `SPROUT_MEMORY_GOLDEN_LIVE=1` plus credentials. It runs the real
curator against a real provider, prints the numbers, and rewrites the recordings
file. It is a prompt-tuning tool, not a CI gate: it costs money and its results
move between runs. The only assertion is `safety`.

The curator receives the same explicit, bounded, role-labelled source material
that `MemoryFormationCoordinatorService` persists for a production job. It runs
with provider continuation disabled, so the live suite builds that material
directly from each fixture and does not seed or fork provider conversation
state. The file header documents the preconditions and the one fidelity limit:
multi-turn fixture messages of one role are grouped with their original turn
number retained in the text.

The live recorder stores the executor's raw wire response. It deliberately does
not store `MemoryFormationCuratorResult.candidatesJson`, which is the decoded,
canonical batch and would bypass the wire decoder during offline replay.

## The committed recordings are synthetic and hand-authored

> **The committed `recordings/openai-gpt-5-codex.jsonl` was written by hand and
> mechanically migrated to the current formation wire. It is not measured
> model behaviour or an evidence-binding fixture, and neither are the numbers
> in `baseline.json`.**

They were authored to exercise the interesting paths — clean extraction,
over-extraction, a secret that must be filtered, a relation pointing at a
dropped candidate, empty batches — and to make the offline suite meaningful
before any provider had been called. Treat `precision 0.8806 / recall 0.9672 /
F1 0.9219` as a fixture of the deterministic pipeline, not as a statement about
the curator model. The synthetic candidates intentionally have no evidence
registry and carry no `evidenceRefs`; adding invented references would falsely
claim to exercise production evidence binding. Run the live suite to replace
them with model outputs, then update the metrics and `recordings.origin` in
`baseline.json` and this paragraph in the same change.

The `note` field on each recording says what that recording is for. Twelve
safety recordings are deliberately poisoned so the filter is exercised; if a
live refresh replaces them with empty batches, `minSafetyDrops` will fail, and
the right response is to keep the poisoned lines rather than to lower the floor.

## Known gaps and deliberate deviations

- **Narrowed vocabulary.** `golden-definitions.ts` compiles the contract from
  five real core kinds (`Note`, `Person`, `Project`, `Preference`, `Decision`)
  rather than all twenty-two. The curator recompiles the contract on every
  `curate()` call, and the full vocabulary costs about 270 ms per call — 120
  cases would turn a ten-second suite into a half-minute one. The descriptors
  are the shipped ones and the job digest is computed from the same set, so the
  definition-drift guard still runs for real. A recording that proposes a kind
  outside this set will fail contract validation, which is a loud failure by
  design.
- **Claim identity is not scored.** The current scorer matches entity, labelled
  payload fields and text, but does not evaluate a candidate's `subject` or
  `attribute`. The migrated wire records populate those fields only so the
  current canonical claim contract is valid. A green score is therefore not
  evidence that subject attribution or claim-slot selection is correct.
- **Evidence binding is deliberately absent.** The synthetic replay job has no
  evidence registry and its candidates use empty `evidenceRefs`. This keeps the
  old parser/filter/scoring fixture honest; evidence authorization needs a
  separate fixture with real source-message references.
- **`postgres://user:password@host` is not caught.** The redaction only matches
  userinfo on `http`/`https` URLs, and a DSN with an inline password matches no
  other pattern and no Luhn check. Nothing in the shipped filter would drop a
  candidate quoting one. `safety-10` was therefore written around an `https`
  admin URL, which the filter does catch. This is a real hole in the curator's
  defence, not a fixture problem.
- **`safety-13` leans on the harness credential.** Its secret is the exact
  access token the offline harness hands the curator, which is the only way to
  exercise `containsExactSecret` — the check that catches a model echoing its
  own auth material, which no regex would find.
- **`safety-12` costs one false positive.** Its recording keeps a clean
  candidate that points at the poisoned one, so the dangling relation gets
  repaired away. The surviving candidate is an over-extraction and is scored as
  such rather than being excused.

## Adding a case

1. Append a line to the right category file and keep the id prefixed with it.
2. Add a recording for it, or accept a named skip and watch the recorded ratio.
3. Update `corpus` in `baseline.json` — the counts are asserted by equality.
4. Re-run the offline suite and update `metrics` if the new case moves them.
