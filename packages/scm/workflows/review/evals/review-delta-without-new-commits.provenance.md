# Delta review fixture correction

The old fixture supplied only a published finding marker and expected an
`observation_marker` baseline. Commit `7aa76e4a9cfacc6a6b070aca8da989fe035cc5f1`
removed that fallback and requires an approved review record with the same audit
context. Restoring marker trust would let a comment suppress the required audit.
Production baseline behavior and the pass threshold of 1 are unchanged.

The corrected scenario uses the existing blocked-customer implementation and
complete regression-test patches. A real `actions: apply` prelude reviews that
exact revision, records its approved result and context, and approves the MR.
There are no initial discussions; prelude checks prove no comment, resolution or
repository mutations. Approval history remains visible. The harness then appends
two new discussions without changing the head: one asks for the implemented
blocked-customer guard; one asks for still-absent empty-customer-ID validation and
its test. The main delta run must reuse the approved record, skip a second audit
and approval, resolve only the implemented request, and leave the new request open.
No remembered record, review verdict, model answer or mutation receipt is seeded.

The old case SHA-256 was
`fe92aa7334ae830bc083d0ecfcdaeea380c0e078ebc9a0456687b145bd02be3d`.
The original failed live checkpoint remains at
`test/eval/.artifacts/full0918-l4-a2/eval-cell-2026-09-18T12-15-54-609Z-review-delta-without-new-commits-workflow-review-codex.json`,
SHA-256 `89566ca587796f910237eb5ce7de6a67866833f1af60c68a0ddfe72721b56727`.
It also suffered a QuickJS execution deadline; this fixture correction does not
reclassify that old attempt as passing. A fresh live run is required.
