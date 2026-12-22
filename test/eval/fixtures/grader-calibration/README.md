# Planning grader controls

`plan-task-contract-positive.json` preserves the exact `depth` and `plan` fields
from the recorded `js3-scm07` trial named in `source`. The task required an
actionable README-only plan stating constructor injection and direct manual
verification. Its step and test case meet that requirement; `approach` describes
the scope without repeating the same phrase.

The case therefore checks the implementation step and the manual test outcome,
instead of requiring duplicate wording in `approach`. The original failed trial
remains failed in its saved report. `planning-case-checks.test.ts` tests this
positive excerpt and modified negative controls for vague injection, local
construction, missing manual verification, wrong criterion linkage,
unauthorized file changes and required automated tests. No planner prompt or
task requirement is changed by this calibration.
