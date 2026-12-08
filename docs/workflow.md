# The reusable workflow

[`.github/workflows/run.yml`](../.github/workflows/run.yml) runs the agent on an issue of the calling repository, or on its own pull request for the issue: five jobs, and a sixth (prepare) for a repository that pulls its world from a tenant, each on a fresh runner, which pass data only as job outputs and artifacts (D2, D19). The first calling repository, `cumulocity-ui-toolkit`, ran it on December 3, 2026; how to use it there: [usage.md](usage.md).

## Calling it

```yaml
# .github/workflows/c8y-ui-agent.yml
name: C8Y UI Agent
on:
  issues: { types: [labeled] }
  issue_comment: { types: [created] }               # on issues and in pull requests' conversations
  pull_request_review: { types: [submitted] }       # a command in a review's body
  pull_request_review_comment: { types: [created] } # a command on a line of a pull request
  workflow_dispatch:
    inputs:
      issue: { description: Issue number, required: true, type: number }
      playbook: { description: Playbook, required: true, type: string, default: triage }
permissions:
  contents: read
  issues: read
  pull-requests: read
  packages: read
jobs:
  agent:
    uses: Cumulocity-IoT/c8y-ui-agent/.github/workflows/run.yml@v0.10.0
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      C8Y_UI_AGENT_CLIENT_ID: ${{ secrets.C8Y_UI_AGENT_CLIENT_ID }}
      C8Y_UI_AGENT_APP_KEY: ${{ secrets.C8Y_UI_AGENT_APP_KEY }}
      # Only with world.pull: secrets of its environment, passed by name (see The world)
      C8Y_UI_AGENT_HOST: ${{ secrets.C8Y_UI_AGENT_HOST }}
      C8Y_UI_AGENT_TENANT: ${{ secrets.C8Y_UI_AGENT_TENANT }}
      C8Y_UI_AGENT_USER: ${{ secrets.C8Y_UI_AGENT_USER }}
      C8Y_UI_AGENT_PASSWORD: ${{ secrets.C8Y_UI_AGENT_PASSWORD }}
      C8Y_UI_AGENT_TOKEN: ${{ secrets.C8Y_UI_AGENT_TOKEN }}
```

Pin an exact release tag while the version is 0.x (CONTRIBUTING.md). The permissions are the most any job of the run gets; each job asks for less. Pass the secrets by name rather than `secrets: inherit`, so the run gets no others. Turn on "Automatically delete head branches" in the repository's settings: merged agent branches then go away. A run does not continue an agent branch that is still at the head of a closed or merged pull request; see Jobs.

| Input | Default | Meaning |
|---|---|---|
| `model` | `claude-opus-5-5` | The orchestrator's and the developer's model; the verifier uses `sonnet` |
| `rounds` | `3` | Develop-and-prove rounds of a playbook |
| `max-budget-usd` | `10` | Model spend limit of one run (Claude Code `--max-budget-usd`) |
| `timeout-minutes` | `60` | Time limit of the agent's step: a whole number from 2 to 150, else the agent does not start. The agent gets a minute less, and the deadline in its task. The job has 180 minutes, so a stopped agent's work is still bundled and reported. |
| `package-version` | The release at the workflow's commit | The packages' version, for testing the workflow from a branch |

| Secret | Used by |
|---|---|
| `ANTHROPIC_API_KEY` | The agent job's Claude Code step |
| `C8Y_UI_AGENT_CLIENT_ID`, `C8Y_UI_AGENT_APP_KEY` | The acknowledge and apply jobs' App tokens (organization secrets) |
| `C8Y_UI_AGENT_HOST`, `C8Y_UI_AGENT_TENANT`, `C8Y_UI_AGENT_USER`, `C8Y_UI_AGENT_PASSWORD`, `C8Y_UI_AGENT_TOKEN` | The prepare job's pull, with `world.pull` only: secrets of its environment ([The world](#the-world)) |

## Starting a run

| Trigger | Who | Playbook |
|---|---|---|
| A comment on an issue whose line starts with `@c8y-ui-agent <playbook> [request]` | Owners, members, and collaborators (`author_association`) | The word after the handle; `triage` without one |
| `@c8y-ui-agent [request]` on the agent's pull request: in its conversation, in a review's body, or on a line | Owners, members, and collaborators | The pull request branch's: `agent/<issue>-<playbook>` |
| The label `agent:<playbook>` | Anyone who can label (triage access). A label that an issue template adds counts only if the issue's author could start a run. | The label's name; the apply job removes it after the run, so adding it again starts the next one |
| `workflow_dispatch` with `issue` and `playbook` | Anyone who can run workflows (write access) | The input |

`c8y-ui-apply route` decides ([`src/route.ts`](../packages/apply/src/route.ts)). A command in a block quote or fenced code does not count, so quoting an earlier command does not start a run again. Bots never start a run, nor do state labels (`agent:done`, …). The rest of the command line is the request: the agent gets it as `context/request.md`; the whole comment stays in the thread. A word that is no playbook, such as free text after the handle, gets a status comment that lists the available playbooks.

**On a pull request** (D22), the branch names the issue and the playbook, so all words after the handle are the request; a first word that repeats the playbook is dropped (`@c8y-ui-agent fix keep the API` and `@c8y-ui-agent keep the API` ask the same). The context job checks the pull request (`c8y-ui-apply target`): it must be open and come from an `agent/<issue>-<playbook>` branch of the repository. For any other, the acknowledge job answers on the pull request with the reason, and nothing else runs. A review event from a fork's pull request ends in `route`. Submitting a review fires one event for its body and one per line comment, so one review starts one run: the one of its body's command, or without one, of its first line comment with a command (`target` reads the review); the other events end quietly. GitHub runs no workflow for review events (`pull_request_review`, `pull_request_review_comment`) on a pull request with a merge conflict, and runs them with the caller's workflow file of the pull request's merge commit; a comment in the conversation (`issue_comment`) always runs the default branch's.

**Acknowledgment:** the acknowledge job reacts with 👀 to the comment, review, or review comment that started a run, a minute after the command. If the context job fails, it comments that the run failed before the agent started, for any trigger. `c8y-ui-apply acknowledge` decides which ([`src/acknowledge.ts`](../packages/apply/src/acknowledge.ts)). The result follows at the end of the run: the status comment, on the pull request when the command came from there, and the agent's replies in the review threads it answered ([result.md](result.md#apply)).

Not supported yet: automatic triage of new issues (`auto.triage`), free-text routing, and runs started by a review without a command.

## Jobs

| Job | Holds | Does |
|---|---|---|
| filter | `packages: read` | Finds the release of the workflow, installs `c8y-ui-apply`, and runs `route`. Comments without the handle, labels without `agent:`, and events from bots end in the job's `if`, without a runner. |
| context | A read token (`contents`, `issues`, `pull-requests`, `packages`) | Checks out `.c8y-agent/` of the default branch and the pack (`job.workflow_sha`). For a command on a pull request, `c8y-ui-apply target` reads the issue and the playbook from its branch. `c8y-ui-apply playbook` resolves the playbook and writes the system prompt; `c8y-ui-apply context` writes the issue thread and the request, and sets the base: the agent branch's head if it exists and is not stale, else the default branch's head. A branch is stale when it has no open pull request and is still at the head of a closed or merged one: the step output `stale` names its head, and the apply job replaces the branch (D21). When the branch has an open pull request, it also writes `pull-request.md`: the body, the review threads with their resolved state (GraphQL), the reviews, and the conversation, every body quoted. Uploads `c8y-ui-agent-context`. |
| acknowledge | `packages: read`, then an App token that can comment and react (`issues`, `pull-requests`) | After the context job, for a run a comment or review started: a 👀 reaction on it. For a pull request that is not the agent's, or a failed context job: a comment with the reason. No checkout. |
| prepare | `contents: read`, `packages: read`, and the environment named in `world.pull` | Only with `world.pull`: pulls the world from a tenant with the repository's command, and uploads it sealed for the run. See [The world](#the-world). |
| agent | `contents: read`, `packages: read`, for checkout and installs; no token in the agent's step | Checks out the repository at the base with its history, installs its dependencies (pnpm, or npm with the limit under Not yet) and the agent's tools, opens the pulled world (with `world.pull`), takes the profile, and runs Claude Code. Bundles the commits and uploads `c8y-ui-agent-result`. |
| apply | First no token, then an App token | Checks the result in a fresh checkout and writes it ([result.md](result.md)). A pull request body and the status comment start with the agent's e2e runs, in a block the job writes itself (D24); the playbook's evidence level from the context job decides whether a result without them says so. A playbook the repository cannot run (unknown, switched off, broken), an invalid `world.pull`, and a failed world pull get a status comment from here instead of an agent run, with a token that can only comment and label. |

One run per issue at a time: the agent job's concurrency group is the repository and the issue number. A newer trigger replaces a pending one, whose run then ends without a report; a running agent finishes. The apply job of one run can still overlap with the agent job of the next: if it pushes the agent branch after the next run took its base, the next result fails the `base` rule and is reported.

## The world

The workbench's emulator serves a world file. A repository either commits it (`world.file` in `.c8y-agent/config.yml`, or `world` in its `c8y-ui.json`), or pulls it from a tenant at run time and names the command in `.c8y-agent/config.yml` (D8):

```yaml
world:
  pull:
    command: pnpm run e2e:world:pull   # run at the repository root; writes the world file the profile names
    environment: c8y-ui-agent-world    # the GitHub environment with the tenant's credentials
```

- **The context job** reads `world.pull` from the default branch (`c8y-ui-apply world plan`). An invalid `world.pull` ends the run with a status comment, as a playbook error does.
- **The prepare job** runs in that environment, on the default branch's head: it installs the repository's dependencies and go-c8y-cli (a pinned release, checked against its checksum; the UI SDK's `pullWorld` calls it), then runs the command with the credentials, and checks that the world file the profile names is a JSON object of at most 200 MB.
- **Credentials:** environment secrets `C8Y_UI_AGENT_HOST`, and `C8Y_UI_AGENT_TOKEN` or `C8Y_UI_AGENT_USER` and `C8Y_UI_AGENT_PASSWORD`; `C8Y_UI_AGENT_TENANT` if needed. The caller passes them by name, as in [Calling it](#calling-it), although its own workflow has no value for them: GitHub hands a reusable workflow an environment secret only under a name the caller passes, and resolves any other name to an empty string without an error. In the prepare job, the environment's value replaces the passed one. Only the pull step gets them, as the names go-c8y-cli reads (`C8Y_HOST`, …). Names of their own, so the repository's CI credentials never stand in for missing ones; secrets, not variables, because the log prints a step's environment and masks only secrets. Without them the job stops before the command runs. Use a user that can only read.
- **Sealed for the run:** artifacts of a public repository can be downloaded by anyone, so the world goes to the agent job encrypted (AES-256-GCM, a key derived from `ANTHROPIC_API_KEY`, the repository, and the run's id). The agent job opens it outside the checkout and passes it to the workbench with `--world`. The artifact is kept for one day: re-running a failed agent job later than that fails, and needs a new run.
- **Not in a commit:** the apply job rejects commits that add the world, at its path or with its content at any other path (rule `world`, [result.md](result.md)). A changed copy passes, so the pack tells the agent never to copy it.
- **A failed pull** skips the agent, and the apply job reports it on the issue.

Set the environment up for the agent alone: its credentials, and the deployment branch policy "the default branch only". Required reviewers would make every run wait for an approval. Do not define `ANTHROPIC_API_KEY` in it: it would replace the caller's in the prepare job only, and the agent job could not open the world. A misspelled `environment` gets a new, empty environment from GitHub, and the job stops for the missing credentials, as it does when the caller does not pass their names.

The pull command's output goes to the job log, which is public for a public repository: it should print progress, not tenant data.

## The agent job

- **Tools:** `@cumulocity-iot/c8y-ui-workbench` and `@cumulocity-iot/c8y-ui-apply` at the release's version, `@cumulocity-iot/c8y-web-sdk-knowledge-mcp` and `@anthropic-ai/claude-code` at versions pinned in `run.yml`. Node 24 runs the tools and the repository's scripts.
- **Run directory** `$RUNNER_TEMP/run`, outside the checkout: `system.md`, `context/` (`issue.md`, `pull-request.md` in a rework round, `request.md`), `profile.json` (`c8y-ui-workbench profile`), `mcp.json`, `screenshots/`, and the agent's `result.json`.
- **Claude Code:**
  - `--setting-sources user` and `--strict-mcp-config`: the repository's `.claude/settings.json`, hooks, and `.mcp.json` do not load. The MCP servers are the workbench and the knowledge server, named as the pack expects.
  - `--plugin-dir` loads the pack, and a second plugin, `repository`, with the skills of `.claude/skills/` and `.c8y-agent/skills/`. Project skills do not load with `--setting-sources user` (verified with Claude Code 2.1.323); plugin skills do, as `repository:<skill>`.
  - `--permission-mode dontAsk` with the allowed tools: the shell, file tools, subagents, skills, and the two MCP servers. Web fetch and web search are not allowed.
  - `--max-budget-usd` and the step's `timeout-minutes` from the inputs. Inside the step, `timeout` stops Claude Code a minute before the step's limit (`c8y-ui-apply deadline`), so the step still records the exit code: 124 at the limit, 137 if Claude Code was still running 30 seconds later and was killed. The task's `Deadline` is that moment, also in `C8Y_UI_AGENT_DEADLINE` for the pack's clock hook ([pack.md](pack.md#hooks)).
  - Without the workflow command files (`GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH`, `GITHUB_STEP_SUMMARY`) in its environment. Only the four tools' binaries are added to the `PATH`.
- **After the agent:** the job summary gets the outcome, turns, cost, and duration; the transcript stays on the runner, because it can hold anything the agent read. The job's outputs `exit` (the agent's exit code), `seconds` (how long it ran), and `result` (the subtype of Claude Code's result event, such as `error_max_budget_usd`) go to the apply job, which names the cause when `result.json` is missing. The agent controls this runner, so they choose a message only, and `c8y-ui-apply` drops values it does not expect. `c8y-ui-apply bundle` packs the commits. Without `result.json` it gets `--wip`: the agent's uncommitted changes to tracked files become one more commit, `wip: …`, so the artifact keeps them, unless the run already has the 50 commits a bundle may hold. Untracked files stay out. The check for the model key runs after it, on every commit. If `result.json` or a commit contains the model key, nothing is uploaded: a check against a careless result, not a boundary, because the agent controls this runner.
- **Failures:** an agent step that fails or runs out of time still gets its commits bundled; without `result.json`, the apply job reports the run as failed, with the cause: the time limit, the budget, the turn limit, or the exit code. A 137 before the limit is reported as a kill, for example out of memory, not as the time limit. A failed install or a job timeout leaves no artifact, with the same report.

## Versions

The context and agent jobs check out the pack at `job.workflow_sha`, the commit of the `run.yml` that runs. The filter job looks up the release tag `v<version>` that points to that commit (`git ls-remote` on this public repository) and installs the packages of that version, so a caller pinned to `run.yml@v0.10.0` gets the pack and the packages of 0.10.0. A call at a commit without a release tag stops, unless the input `package-version` names the packages to use: for testing a branch of the workflow with released packages.

## Limits

- **The agent job's tokens.** The agent's step gets no token, but the agent controls its runner (with `sudo`): it can reach the job token (read-only `contents` and `packages` of the calling repository, valid until the job ends) and the Actions runtime token ([result.md](result.md), Limits). A run that continues an agent branch also runs that branch's install scripts with the job token in the environment, so an earlier run's change to `package.json` scripts runs there.
- **The model key.** `ANTHROPIC_API_KEY` is in the agent's environment. An instruction in an issue that the model follows could send it out: to another host while the network is open (Not yet), and also through channels an egress allowlist does not close: the job log, the job summary, the artifact, a comment, or a commit. The check before the upload catches only the plain key. Use a key of a workspace with a spend limit for the agent, and rotate it.
- **A stale agent branch** (D21). If `agent/<number>-<playbook>` still exists after its pull request was merged or closed, the next run starts from the default branch and replaces the branch with `--force-with-lease`. A ruleset that blocks force pushes on `agent/*` makes that push fail; the status comment reports it, and deleting the branch lets the next run through. A branch that moved after its pull request closed is continued: an apply job that pushed and then failed to open the next pull request leaves one, and so does a person who pushed to it.
- **The world on the agent's runner.** The agent reads the tenant data in the world, and it reaches the model. Pull only what the tests need (the toolkit's pull limits the roots, days, and events), from a tenant whose data may leave it.
- **The seal and the model key.** Whoever has `ANTHROPIC_API_KEY` can open the sealed worlds of the repository's runs while their artifacts last (one day). Rotate the key also when a world may have leaked with it.
- **The trigger label** stays when the filter or context job fails, or the apply job does not run.
- **The App's key in two jobs.** The acknowledge job mints a token that can comment and react, before the agent runs, so a command gets an answer within a minute. It checks out nothing and runs only `c8y-ui-apply`, installed with `--ignore-scripts`.

## Not yet

- **Egress allowlist.** The agent job's network is not restricted (D19).
- **The first reply** with the detected profile, and the `agent:working` label at the start of a run.
- **The repository's Node version:** the agent job uses Node 24 for everything.
- **Yarn** repositories.
- **npm repositories that pin npm** (`"packageManager": "npm@…"` in `package.json`). The UI SDK starts the dev server and the test runner with `pnpm exec` (`runE2e`, `startDev`), and so does the workbench's runner install. pnpm runs the binaries of an npm install, but refuses in a project that pins npm (`ERR_PNPM_OTHER_PM_EXPECTED`), so previews, `check`, and `prove_regression` fail there. An npm repository without the field works. The fix belongs in the SDK: choose the package manager from the repository.
