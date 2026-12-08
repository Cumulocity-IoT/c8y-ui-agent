# Using the agent

This guide is for developers and maintainers of a repository where the C8Y UI Agent is set up. It shows how to hand an issue to the agent, what the agent does with it, and how its pull request gets to the default branch. To set the agent up in a repository, see [workflow.md](workflow.md).

The agent works on one issue per run. It reads the issue thread, reproduces the problem on an emulated Cumulocity tenant (the UI SDK's emulator, with the repository's world data), and answers with a comment or a pull request. It never merges: a person reviews and merges every change.

## Playbooks

A playbook is the task the agent runs on an issue.

| Playbook | Use it for | Result | Evidence it aims for |
|---|---|---|---|
| `triage` | A new or unclear issue: find the affected app, reproduce a bug, find the cause, and list what is missing | A comment, no code change | `observed`: screenshots or a test run on the emulator |
| `fix` | A reported bug: a regression test that fails on the default branch and passes with the fix | A pull request | `regression`: `prove_regression` shows the test fails without the fix and passes with it |

A repository can add rules to a built-in playbook, or add playbooks of its own, in `.c8y-agent/playbooks/`, and switch playbooks off in `.c8y-agent/config.yml` ([pack.md](pack.md#playbooks)). The playbooks `feature`, `propose`, `review`, `migrate`, and `setup` are planned (README, phase 5).

## Start a run

Each of these starts a run on an issue:

| How | Example | Who can |
|---|---|---|
| A comment on the issue | `@c8y-ui-agent fix` | Owners, organization members, and collaborators |
| A comment with a request | `@c8y-ui-agent fix keep the old API; add a deprecation warning` | The same |
| A comment or review on the agent's pull request | `@c8y-ui-agent address the review` | The same; see [Ask for changes](#ask-for-changes) |
| A label | Add `agent:fix` to the issue | Anyone with triage access |
| By hand | Actions > C8Y UI Agent > Run workflow, with the issue number and the playbook | Anyone with write access |

- The command must start a line, and only the first command in a comment counts. A command inside a quote or a code block does not count.
- `@c8y-ui-agent` without a playbook runs `triage`. A word that looks like a playbook name but is none gets a comment that lists the available playbooks; other text after the handle starts nothing.
- The words after the playbook, on the same line, are the request. The agent reads them with the issue thread (the rest of the comment is part of the thread), so a short sentence is enough: "only the list view", "use the existing date pipe".
- The apply job removes the playbook label after the run. Add it again to start another run. If the run ends before the apply job, the label stays: remove it and add it again.
- The agent reacts with 👀 to the comment or review that started a run, about a minute after it. No reaction within a few minutes means no run started: see [When a run fails](#when-a-run-fails).
- One agent per issue at a time, whatever the playbook. A newer trigger replaces a run that is still waiting, and that run ends without a status comment; a running agent finishes first. Start the next run after the status comment of the last one is updated: a run that starts earlier can be rejected, because the branch moved under it.

## What a run does

1. **Prepare.** The workflow reads the issue thread and the repository's settings from the default branch. With `world.pull`, it pulls the world data from a tenant in a separate job and hands it to the agent encrypted ([workflow.md](workflow.md#the-world)).
2. **Agent.** Claude Code runs the playbook in GitHub Actions. It starts the affected app on the emulator, takes screenshots, runs the e2e tests, and, for `fix`, writes a regression test and the fix. In `fix`, a second agent, the verifier, reviews the change against the acceptance criteria after the regression proof. The agent's step gets no GitHub token: the agent only commits locally and writes `result.json`.
3. **Apply.** A separate job checks the agent's commits against the repository's rules (no changes to `.github/`, `.c8y-agent/`, agent instructions, package sources, or protected paths, among others; [result.md](result.md#checks)). Only then does it get a token to push the branch `agent/<issue>-<playbook>`, open the pull request, set the labels, and write the status comment.

In `cumulocity-ui-toolkit`, a `triage` run took about 12 minutes and a `fix` run about 60 minutes, most of it in the agent job. The defaults are a time limit of 60 minutes for the agent and a spend limit of 10 US dollars per run; the calling workflow can change both ([workflow.md](workflow.md#calling-it)).

## Read the result

**The status comment.** The agent keeps one comment per playbook on the issue and edits it in place on every run of that playbook, so a `fix` run does not replace the `triage` answer; a run started on its pull request keeps one there. It says what the agent did, what it found, and what evidence it has, and it links the run and the pull request.

**The e2e block.** A pull request and its status comment start with the same block: whether the e2e tests passed, failed, or did not run on the agent's runner, one row per app, with the commit they are about. Read it first. Failed or not run is always the first thing in the pull request, in red or yellow, and such a pull request opens as a draft with the label `agent:e2e-failed` or `agent:e2e-not-run`. The rows are the agent's own runs, as it reports them, not CI: a green block with a red check means the test passes on the agent's runner and fails in CI, which is a finding for the next round ([result.md](result.md#the-e2e-block)).

**The labels** record what the agent's runs reached. `agent:done` and `agent:failed` exclude each other, and the last run's stays. A command whose agent never started, such as a mistyped playbook, changes no labels: its answer is in a separate comment. `agent:needs-info` and `agent:not-runtime-verified` stay until you remove them.

| Label | Meaning |
|---|---|
| `agent:done` | The run reached its result: a triage comment, or a pull request |
| `agent:needs-info` | The agent asked for information in the status comment. Answer in the thread, then start the run again |
| `agent:not-runtime-verified` | The pull request has no `regression` proof. It is a draft, and its body says which evidence is missing and why |
| `agent:failed` | The run did not reach a result, or the apply job rejected it. The status comment names the reason |
| `agent:e2e-failed`, `agent:e2e-not-run` | On the pull request, not the issue: its e2e tests failed on the agent's runner, or did not run there. The next run that passes them removes the label |

**The pull request** of a `fix` run has the title `fix(<app>): <summary> (#<issue>)`. The playbook asks for this content in the body; #150 in the [example](#example-issue-to-pull-request) used these headings:

- **Cause:** why the bug happens, with files and lines: confirmed, with the evidence, or a hypothesis, with what would confirm it. Code comments and commit messages state only confirmed causes.
- **Change:** what changed, file by file.
- **Acceptance criteria:** a table that maps each criterion from the issue to the test that proves it.
- **Evidence:** the `prove_regression` verdict with its counts. #150 also listed its `check` runs and the emulator gaps (requests the emulator does not answer).
- **CI:** the workflow and job that will run the changed tests and code, or "none". A path filter can leave a change untested by CI.
- **Open verifier findings**, if any.
- **Changed existing tests:** every assertion the change modified or removed, with the reason, and every setup change that changes what a test covers (another object, level, or type; data chosen at runtime), before and after. Read this section closely: a fix should not weaken a test.
- **For a maintainer**, if any: files the change makes out of date that the agent may not change, such as an `AGENTS.md`, with the text to change.
- `Closes #<issue>`, so the issue closes when the pull request merges.

The pull request is a draft when the proof is not `regression`, the verifier has open findings, or the e2e tests of an app failed or did not run on the agent's runner. A draft is a finished proposal with weaker evidence, not unfinished work: read the Evidence section to decide whether the evidence is enough.

## Ask for changes

Review the agent's pull request as any other: comment on lines, submit a review. Then start a rework round on the pull request, in one of three places:

- **In the review's body**, when you submit it: `@c8y-ui-agent` on a line of its own, or with a request.
- **In the conversation:** `@c8y-ui-agent address the review from @reviewer`.
- **On a line:** `@c8y-ui-agent use the date pipe here` as a review comment.

The pull request's branch names the issue and the playbook, so the words after the handle are all request; `@c8y-ui-agent fix …` works too. Comments that do not start with the handle start nothing, so you can review in several passes and start the run once.

The run:

1. reacts with 👀 to your command;
2. reads the pull request: its body, the unresolved review threads, the reviews, the conversation, and the issue thread;
3. checks each point against the code before it acts on it, and decides: change, answer without a change, or ask back. A point about the pull request itself, such as "superseded by #127", is yours to decide: the agent answers with what it finds and changes nothing for it;
4. continues the agent branch with new commits, proves and verifies them as in the first run, and updates the title and body of the pull request, with a **Review** section: each point, with the commit or the reason;
5. answers in each review thread it handled, and posts the status comment on the pull request.

Resolve the threads you consider done; the next round reads only the unresolved ones as open work. A run started from the issue (`@c8y-ui-agent fix` on the issue) reads the pull request's reviews too, and reports on the issue.

A command on a pull request the agent did not open, or on a closed one, gets a comment with the reason, and nothing runs. GitHub starts no workflow for reviews and line comments on a pull request with a merge conflict: write the command in the conversation then.

You can also push commits to the agent branch yourself. The next run continues from them. Do not push while a run on the issue is in progress: the apply job pushes without force, so the run's result is then rejected.

A run never changes the draft state: it does not mark a draft ready for review, and it does not turn a ready pull request back into a draft. When the evidence is enough, mark it ready yourself.

## Merge

The agent's pull request goes through the same steps as any other pull request:

1. **CI** runs on it, because the App's pushes start workflows. Jobs that hold secrets must not trust `agent/*` branches: use an environment with required reviewers for them ([result.md](result.md#limits)).
2. **Review.** A person reviews it. If the repository requires code owner review, a code owner must approve. Check the lockfile diff if one changed, and any change to `package.json` scripts or the e2e configuration: the apply job lets these through.
3. **Ready for review.** Mark a draft ready when you accept its evidence.
4. **Merge** with the repository's usual method. `Closes #<issue>` closes the issue.
5. **The branch.** With "Automatically delete head branches" on, GitHub deletes `agent/<issue>-fix` on merge. A later `fix` run on the same issue starts again from the default branch. If the branch still exists at the head of a merged or closed pull request, the next run replaces it ([workflow.md](workflow.md#limits)).

To reject the change, close the pull request. A later run on the issue starts from the default branch.

## Example: issue to pull request

This sequence is from `cumulocity-ui-toolkit`, the first repository with the agent: issue [#147](https://github.com/Cumulocity-IoT/cumulocity-ui-toolkit/issues/147) and pull request [#150](https://github.com/Cumulocity-IoT/cumulocity-ui-toolkit/pull/150), on December 3, 2026.

1. **The issue.** A CI workflow opened #147: the e2e tests of the plugin `navigation-and-search` failed on the emulator. A maintainer added a comment with the failing tests, the error messages, links to two failing runs, and a first guess at the cause (`c8y_Availability` in the world data). This made the issue specific enough to work on.
2. **Triage.** A maintainer started `triage` by hand (Actions > C8Y UI Agent > Run workflow, issue `147`, playbook `triage`). The agent answered in the status comment and added `agent:done`.
3. **Fix.** The maintainer commented `@c8y-ui-agent fix`. The run took about 60 minutes. The agent:
   - found that the emulator drops `c8y_Availability` on a write, as the platform does, so the tests never made a device unavailable;
   - found that Cypress crashed when a second spec file started in the same run;
   - found three more tests that depended on the world data or on the order of the tests;
   - changed the test setup and the e2e runner script, without changing an assertion or the plugin's code;
   - ran the suite before and after: 44 passed and 6 failed on the default branch, 50 passed and 0 failed with the change.
4. **The result.** The apply job pushed `agent/147-fix`, opened #150 as a draft, added `agent:not-runtime-verified`, and updated the status comment. The pull request is a draft because `prove_regression` returned `not-proven`: every changed file is a test file, so the default branch and the change run the same product code, and no `regression` verdict is possible. The body says this, and it lists two low-severity verifier findings.

The remaining steps for #150 follow [Ask for changes](#ask-for-changes) and [Merge](#merge):

5. **Review.** The reviewer reads the Evidence section. The before and after `check` runs show the fix, so the missing `regression` verdict need not block it. To have a verifier finding or a review point fixed, the reviewer writes `@c8y-ui-agent` in the review, or comments on #150, for example `@c8y-ui-agent fail with a clear message when a plugin config has no spec pattern`. The next run then adds a commit to #150 and answers in the review threads.
6. **Merge.** The reviewer marks #150 ready for review. After CI passes and a code owner approves, the reviewer merges it. Then #147 closes, and GitHub deletes `agent/147-fix`.

## Write an issue the agent can work on

The agent reproduces what the issue describes, on the emulator, with the repository's world data. It does better with:

- **The app or plugin**, by its folder or project name: `kpi-widget`, not "the KPI thing".
- **Steps** from a start the agent can reach: the route, the widget configuration, the device.
- **Expected and actual behavior**, each in one sentence.
- **The data** the bug needs: a device with a given fragment, an alarm of a given severity, an empty list. The agent finds it in the world data or stubs it in a test.
- **Evidence you have:** a screenshot, an error message from the console, a failing CI run.

If something is missing, `triage` asks for it and adds `agent:needs-info`. Answer in the thread, then run `@c8y-ui-agent fix`.

## When a run fails

| What you see | What to do |
|---|---|
| `agent:failed`, and the status comment lists rules and files | The agent's commits broke a rule of the apply job (for example a change under `.github/`). Nothing was pushed. Start the run again with a request that excludes the change, or make it yourself |
| "The world could not be pulled from the tenant" | The prepare job's log names the reason. For missing credentials, check the environment's secrets and that the caller passes them by name ([workflow.md](workflow.md#the-world)) |
| `agent:failed`, and "the agent was stopped at the time limit" or "reached the budget" | The task did not fit one run. Split it (one package or app per issue or per request), or raise `timeout-minutes` or `max-budget-usd` in the calling workflow. The agent's commits and its uncommitted changes are in the run's artifact `c8y-ui-agent-result` |
| `agent:failed`, and the run wrote no result | The agent stopped early for another reason. The run's log and job summary show where it stopped. Its commits are in the run's artifact |
| A comment that the playbook does not exist, or is switched off in `.c8y-agent/config.yml` | Use a playbook from the list in the comment, or one that is not switched off |
| A gap in the evidence (a request the emulator does not answer) | The emulator lacks a feature the app uses. This is a limit of the UI SDK, not of the app: report it in the SDK repository |
| No 👀 on your command, and no run starts | Bots, quoted commands, people who are not owners, organization members, or collaborators, and review events on a pull request with a merge conflict start no run. Check the Actions tab: the filter job's log names the reason |

## Limits

- **No changes to protected files:** the agent cannot change `.github/`, `.c8y-agent/`, agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`), or package sources, and it cannot change a lockfile without its `package.json`. Make these changes yourself.
- **Issues and the agent's pull requests only:** runs start from issues and from the agent's own pull requests. Reviews of other pull requests (the `review` playbook), automatic triage of new issues, and the other playbooks of phase 5 are not available yet.
- **The emulator:** the agent proves a fix only as far as the emulator reaches. A feature the emulator does not support shows up as a gap, and the pull request is a draft.
- **Open network:** the agent job's network is not restricted yet (no egress allowlist).
- **Data reaches the model:** the agent sends what it reads, the world data included, to the model. Do not put secrets or customer data in issues.
