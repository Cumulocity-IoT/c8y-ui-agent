---
description: Fix a reported bug with a regression test that fails on the base commit and passes with the fix, and open a pull request.
evidence: regression
result: pull-request
---
Outcomes: `pull-request`, `comment` (no fix: information missing, or the bug does not reproduce; in a rework round, answers without new commits), or `failed` (no commits).

In a rework round (the task names a pull request), follow Rework rounds of the run prompt. Steps 1 and 2 check the review's points instead of the whole issue again: reproduce what a point claims, where it claims a behavior. The accepted points join the acceptance criteria of step 3.

1. **Triage.** Find the affected app and the expected and actual behavior. If the issue does not say enough to reproduce it, stop with outcome `comment`: list exactly what is missing, and add `agent:needs-info`.
2. **Reproduce** on the emulator: a preview and screenshots, or, if the preview does not build, a throwaway spec for the repository's e2e runner through `check`. If it does not reproduce, stop with outcome `comment`: say what you ran and what you saw, and ask for the missing detail. A gap is an emulator limit, not a reproduction: report it. Neither is a value that changes between two runs of the same code: that is a timing problem of the check (Evidence of the run prompt).
3. **Acceptance criteria.** Write the behavior the fix must have as a short list of checkable statements, from the issue.
4. **Develop.** Brief `c8y-ui-agent:developer`: the issue in your words, the app, how to reproduce, the cause (confirmed, with the evidence, or a hypothesis), the acceptance criteria, and the e2e spec to extend (from the app's existing specs under the e2e root). It writes the regression test first and confirms with `check` that it fails on the reported behavior; then fixes the product code, runs `check`, lint, and the app's unit tests, and commits.
5. **Prove.** Run `prove_regression` for the app with the specs the developer changed. Leave `base` at its default, the merge base with the default branch, so the proof covers the whole change, also in a rework round. Only the verdict `regression` proves the fix. `observed` (an unexpected emulator gap) or `not-proven` sends the verdict's reasons to the developer for the next round. `inconclusive` means a build or run failed: a build error goes to the developer; otherwise run the proof once more.
6. **Verify.** After the verdict `regression`, brief `c8y-ui-agent:verifier` with the base commit, the acceptance criteria, the verdict with its counts, and your observations from steps 1 and 2. Its findings go to the developer for the next round; then prove again.
7. **Rounds.** Steps 4 to 6 are one round; run at most the task's rounds. Stop early when a round's findings repeat the previous round's.
8. **E2E.** After the last round, run the e2e tests of each app the pull request changes, on the head commit (E2E runs of the run prompt): every spec of the app, not only the changed ones. A failure goes to the developer when a round is left; otherwise it is the app's status.
9. **Result.** Outcome `pull-request` when the developer committed a fix:
   - Title: `fix(<app>): <summary> (#<number>)`.
   - Body, in this order:
     - **Cause:** confirmed, with the evidence, or a hypothesis, with what would confirm it.
     - **Change:** what changed, file by file.
     - **Acceptance criteria:** a table that maps each criterion to the test that proves it.
     - **Evidence:** the `prove_regression` verdict with its counts.
     - **CI:** the workflow and job that will run the changed tests and code on this pull request, or "none". Read `.github/workflows/` and name the files you read: a path filter or a script that picks the jobs can leave the change untested.
     - **Open verifier findings**, if any.
     - **Changed existing tests:** each changed or removed assertion, with the reason; and each setup change that changes what a test covers, with what it covered before and after. "None" when there are none.
     - **For a maintainer**, if any: files the change makes out of date that the agent may not change, with the text to change.
     - **Review**, in a rework round: each review point with the commit that answers it, or why it did not change.
     - `Closes #<number>`.
   - Labels: `agent:done`.
   - `e2e`: one entry per app the pull request changes, from step 8.
   - Without the verdict `regression`, with open verifier findings, or with an app whose e2e status is not `passed`: a draft (`"draft": true`), the label `agent:not-runtime-verified` when the proof is missing, and the body says which evidence is missing and why.

   With commits, the outcome is `pull-request`, also when no round passed `check`: a draft whose body says what was tried and where it stopped, and whose `e2e` entries say `failed` or `not-run`. Outcome `failed` only when the developer made no commit.
