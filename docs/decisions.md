# Decisions

Decisions taken for the C8Y UI Agent. Add a decision here when it is taken, with the date and the rejected alternatives. Numbers follow the design specification; open decisions (D3 to D6) are added once they are taken.

## D1: Claude Code is the agent runtime

Claude Code runs headless and reads `CLAUDE.md`, `.claude/skills`, and subagent definitions natively, so repositories that use it need no translation layer. It ships the agent pack as a plugin, enforces guardrails with hooks, and sets a model per role.

Trade-off: a single model vendor. Docker Agent remains an option: playbooks, skills, the workbench, and the result file do not depend on the runtime, and runtime-specific code stays in one adapter in the reusable workflow.

Decided on 2026-10-28.

## D2: Only a separate apply job writes to GitHub

The agent job holds no GitHub credential. The apply job runs on a fresh runner and receives only the result file and the agent's commits as a git bundle. It checks out the repository with git hooks disabled, verifies that the bundle fast-forwards from the base commit without merge commits, validates the result, and only then mints the write token. A step on the agent's runner would not protect the token, because the agent can change that runner.

The apply job rejects changes to protected paths:

- all of `.github/`;
- the agent configuration (`.c8y-agent/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`), except `.c8y-agent/` from the `setup` playbook as a draft pull request;
- lockfile changes without a `package.json` change;
- the paths in `protect` of `.c8y-agent/config.yml`, read from the default branch.

A rejection pushes nothing, names the rule and the file in the status comment, and keeps the commits as a run artifact.

CI jobs that use secrets run in an environment with required reviewers for `agent/*` branches.

Decided on 2026-10-29.

## D7: This repository is public; the App installs only in `Cumulocity-IoT`

GitHub does not let public repositories use reusable workflows stored in internal repositories, and most target repositories are public. This repository holds the reusable workflow and the agent pack, so it is public. It holds no secrets; playbooks and role prompts are readable by anyone.

The agent stays unusable outside the organization: the App is registered with "Only on this account", and the packages it installs (UI SDK, workbench, Web SDK knowledge server) stay internal and need per-repository access grants. Either can be widened later.

Fork pull requests are the remaining path to the internal packages: GitHub lets forks of a public repository that has access to private packages read them. Runs for external contributors therefore need a maintainer's approval, after a review of workflow changes.

Rejected: an internal repository, which excludes public target repositories; a public workflow repository plus an internal agent pack package, which keeps prompts internal at the cost of one more package to release.

Decided on 2026-10-29.

Update on 2026-11-04: the organization lets only owners change a package's visibility, so the workbench stays private for now. Teams that use it get the Read role under the package's Manage access; repositories get Manage Actions access as before. Internal remains the target.

## D9: The App is named "C8Y UI Agent", handle `@c8y-ui-agent`

GitHub derives the App's slug from its display name: handle `c8y-ui-agent`, bot login `c8y-ui-agent[bot]`, matching the repository name. C8Y is a widely recognized abbreviation for Cumulocity; `cumulocity-ui-agent` is too long to type in every mention.

An App cannot be mentioned like a user; the filter job matches the text `@c8y-ui-agent`. The organization registers the user login `c8y-ui-agent` as a placeholder machine account, so nobody else can take the handle and receive the mentions.

Decided on 2026-10-29.

## D10: The workbench runs on Linux and macOS only

The agent runs in GitHub Actions on Linux runners; developers run the workbench locally on macOS or Linux. The workbench's `package.json` declares `"os": ["darwin", "linux"]`, so an install on Windows fails at once instead of in the middle of a proof.

Rejected: Windows support. It needs a process tree stop in the UI SDK (`startDev` and `runE2e` stop only the direct child on Windows), a cleanup without renaming directories that running processes still use, a way to start `pnpm` and `npm` without `sh`, and Windows runners in CI. It can be added once a user needs it, after the SDK change.

Decided on 2026-11-04.

## D11: Screenshots use Playwright with Chromium

The workbench takes screenshots with `playwright-core` in headless Chromium: Playwright's own Chromium when installed, otherwise the installed Google Chrome (`channel: 'chrome'`), which GitHub's Ubuntu runners have. `playwright-core` downloads no browser on install. One browser serves all screenshots; each screenshot gets a fresh browser context.

A screenshot waits until no HTTP request is in flight and the DOM has not changed for 1 s, at most 15 s. The shell slides its navigator in about 0.7 s after its last request, so waiting for the network alone captures it half open. Running animations that end are then finished on the page, and the page must be quiet again: Playwright's `animations: 'disabled'` finishes them at the capture too, but their end handlers run after it has measured the page. The emulator's gap report (`/_mock/gaps?since=`) adds the requests the emulator could not answer while the page loaded.

Rejected:

- `cy.screenshot` in a Cypress run: a spec file and a Cypress start (10 s or more) per screenshot, and the repository's Cypress setup.
- The agent's own browser tool (Playwright MCP server): no gap report, and every agent repeats the waiting and the route handling. It stays useful for exploring a preview.
- A screenshot API in the UI SDK: the SDK has no browser dependency. The workbench can move to one if the SDK adds it.

Decided on 2026-11-05.

## D12: `check` is one e2e run on the working tree

`check` runs the app's e2e (Cypress) tests once, in the repository's checkout as it is, on a fresh emulated tenant (SDK `runE2e`, `ng serve`), and returns a status (`passed`, `failed`, `build-failed`, `error`) with the failures, retried tests, and unexpected gaps. Without `specs`, it runs every spec of the app's Cypress config. It is the developer's check between edits: 10 to 30 seconds on the pilot. `prove_regression` remains the proof.

`check` and `prove_regression` share one slot: one e2e run at a time per workbench, because parallel Cypress runs compete for CPU and make tests flaky.

Rejected:

- Lint, type check, and unit tests in `check`: they are the repository's own scripts, which the agent runs with its shell, and finding them is discovery (phase 3). `check` covers what needs the emulator.
- A git worktree with a fresh install, as in `prove_regression`: the install takes minutes, and ignored files such as `cypress.env.json` would be missing. The checkout as it is answers the developer's question: do the tests pass on my working tree.

Decided on 2026-11-05.

## D13: Phase 1 ends without switching the toolkit's issue loop

Phase 1 ends with the four workbench tools (`preview_up`, `screenshot`, `check`, `prove_regression`) working on the `cumulocity-ui-toolkit` pilot from the command line. The toolkit's own issue loop does not switch to them: the agent's `triage` and `fix` playbooks and the reusable workflow (phase 3) replace that loop, so switching it now builds what phase 3 removes. Phase 2 does not depend on it.

What the switch would have tested, an agent that works a whole issue with the tools, gets a cheaper check before the phase 3 playbooks are written: one Claude Code session in the pilot worktree, with the workbench as its MCP server, works one issue. Unclear tool descriptions, oversized results and misread statuses become workbench changes.

The toolkit runs SDK 2.3.3 since its pull request #117, so its gap reports name the tests behind each gap. On 2026-11-06, the pilot proof, rebased onto that version, returned `regression`: each run had 3 gaps, all expected.

Rejected: switching the toolkit's issue loop to the workbench tools, as planned. The loop is replaced in phase 3.

Decided on 2026-11-05.

The session ran on 2026-11-13 on toolkit issue #61: [pilot-sessions.md](pilot-sessions.md).

## D14: Every unexpected gap of a proof limits it to `observed`

`prove_regression` counts every unexpected gap of its runs (`expected: false`), whichever tests the gap report names. Each run has its own emulator and runs only the tested specs, so their tests, hooks and app start sent every request of the run. The gap report's test names (SDK 2.3) help find a gap's cause; they do not change the verdict.

Rejected: counting only the gaps the report attributes to a tested spec, or to no test, as the specification's evidence rules said and the workbench did until 0.3.0. In a proof it removes no gap that came from another spec, because no other spec runs. It only drops gaps whose test names differ from the reporter's, for example a spec path relative to another root, and turns `observed` into `regression`.

## D15: Phase 2 builds the result file and the apply job here, not in the toolkit's loop

The specification adds `result.json`, the git bundle, the apply job and App tokens to the toolkit's current issue loop. Phase 2 builds them in this repository instead, as the package `@cumulocity-iot/c8y-ui-apply` with the job definition in [result.md](result.md), tested against local git repositories. Phase 3's reusable workflow runs them. The toolkit's loop, with its personal access token, stays as it is until phase 3 replaces it, as in D13.

The egress allowlist belongs to the agent job, and the required reviewers for CI jobs with secrets to the onboarding of each repository: both come with the reusable workflow and the `setup` playbook. The App is not registered yet; [github-app.md](github-app.md) lists the steps for an organization owner.

Rejected: changing the toolkit's docker-agent loop to write `result.json` and to push from an apply job. It removes the personal access token months earlier, but phase 3 replaces the loop.

Decided on 2026-11-09.

## D16: The apply step trusts only the workflow, checks before it gets a token, and has no runtime dependencies

- **Trusted inputs:** the issue or pull request number, the playbook, the base commit, and the default branch come from the workflow's filter and context jobs. `result.json` and the bundle come from the agent's runner and decide none of them; the branch is always `agent/<number>-<playbook>`.
- **Check first:** `c8y-ui-apply check` needs no token. The job then mints a token that can push only when the check passed, otherwise one that can only comment. `apply` runs the check again before it writes.
- **No runtime dependencies:** the package is bundled (`yaml` inlined), uses `fetch` for the GitHub API and the `git` CLI with hooks off, and installs with `--ignore-scripts`. Nothing resolves a version range in the job that holds the write token.
- **Protected paths** beyond D2: files that decide where code and packages come from or run code on install (`.gitmodules`, `.npmrc`, `.yarnrc*`, `bunfig.toml`, `.pnpmfile.*`, `.yarn/releases/`, `.yarn/plugins/`), and tools that run on developers' machines (`.husky/`, `.vscode/`, `.devcontainer/`). Agent instructions (`.claude/`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`) are protected at any depth, because agents read nested ones too. Matching ignores case. Every commit's paths count, not only the net change. A lockfile needs a manifest change in its own package. A `protect` list that cannot be read fails the check.
- **Labels:** the agent may add state labels only. A label the App adds starts workflows, so a playbook label (`agent:setup`) would let the agent start another playbook or a loop.
- **Secrets:** `C8Y_UI_AGENT_CLIENT_ID` replaces the specification's `C8Y_UI_AGENT_APP_ID`: `actions/create-github-app-token` v3 deprecates the App ID input.

Rejected:

- A JavaScript action in this repository: it needs its build output committed, and releases commit nothing back.
- Octokit: a dependency tree in the job that holds the write token, for seven REST calls.
- Validating in the agent job: the agent can change its runner, so a check there proves nothing. The agent runs `c8y-ui-apply validate` only to find its own mistakes early.

Decided on 2026-11-09.

## D17: Discovery lives in the workbench and reads installed versions

Discovery runs in the agent job after the install, next to the workbench, which is its first user: the workbench's settings (e2e root, per-app Cypress config, login mode, world) come from the profile instead of command-line options. `c8y-ui-workbench profile` and the MCP tool `profile` give it to the workflow and the agent.

- **Order:** an explicit option wins, then `.c8y-agent/config.yml`, then detection. The workbench reads only its own keys of `config.yml` (`world.file`, `e2e`, `commands`, `projects.<app>.commands`) and leaves the others to the components that use them; an invalid file is an error.
- **`e2e` and `commands` in config.yml:** the specification corrects commands under `projects` only. The workbench also needs the e2e setup, and a repository needs to correct its lint and test commands, so both are added.
- **Versions from the install:** the Web SDK and Angular versions are those Node resolves from the repository and the app folders, not parsed from the four lockfile formats. The profile is taken after the install, so the result is the same; without an install, they are unknown.
- **No guessed Cypress environment:** a Cypress config that reads the app's URL from its own variable needs `e2e.env` in `config.yml`. Reading variable names out of Cypress configs would be a guess.

Not yet detected, from the specification's table: the test stack beyond Cypress, CI workflows, changelogs. They come when a playbook needs them.

Rejected: a separate discovery package, which the agent job would install next to the workbench for the same data; discovery in the filter or context job, before the install, without installed versions.

Decided on 2026-11-13.

## D18: The agent pack is a Claude Code plugin in this repository; the apply package resolves playbooks

The pack (`pack/`, [pack.md](pack.md)) holds the run prompt, the built-in playbooks `triage` and `fix`, the roles, and the guardrail hooks.

- **A plugin, loaded from a checkout:** Claude Code loads the roles and hooks with `--plugin-dir` (verified with Claude Code 2.1.323: plugin hooks run with `--setting-sources user`, and plugin roles are named `c8y-ui-agent:<role>`). The reusable workflow checks out this repository at `job.workflow_sha`, so the pack has the version of the workflow that runs it. It is not published: a package would be a second version to keep in step.
- **Playbook resolution in the apply package:** a playbook's evidence level and result decide what the apply job may accept, so the workflow resolves them in its trusted jobs, from the default branch, and passes them on; the agent's files decide nothing (D16). The apply package already runs there, reads `.c8y-agent/config.yml`, and has no runtime dependencies; the workbench is installed only in the agent job. `c8y-ui-apply playbook` also writes the system prompt.
- **Roles:** the orchestrator is the main session, so the playbook is its system prompt. The developer and the verifier are subagents; the verifier gets a fresh context, read tools, and the sonnet model. The verdict that counts is `prove_regression`'s, which the orchestrator runs, not the verifier's.
- **Hooks against mistakes:** the D13 pilot lost turns to denied shell calls. The agent job's runner is discarded and holds no credential (D2), so the workflow will allow the shell, and the guard denies a few mistakes that cost a run: pushes, merges, `gh`, staging everything, and edits of the agent configuration and `.github/`. The apply job's check covers more (D16); the guard is not a security boundary.
- **Unsupported fields are errors:** `gate: plan` and `choice`, `result: review`, and `models` need the status comment and the playbooks of phase 5. A repository that sets them gets an error, not a playbook that ignores them.

Rejected: playbook resolution in the workbench, which the filter, context, and apply jobs do not install; the agent reading playbook files itself, which lets the agent's runner decide the evidence level; a published pack package.

Decided on 2026-11-13.

## D19: The reusable workflow pins itself by its commit, reads with the job token, and loads repository skills as a plugin

[`run.yml`](../.github/workflows/run.yml) has four jobs: filter, context, agent, apply ([workflow.md](workflow.md)).

- **Versions from the workflow's commit:** the pack is checked out at `job.workflow_sha`, and the packages are those of the release tag that points to that commit. A caller pins one tag and gets both. The input `package-version` overrides the packages for testing a branch. This answers the open point of [result.md](result.md): nothing in `run.yml` names its own version, and releases commit nothing back.
- **Decisions in code:** `c8y-ui-apply route` (which event starts which run) and `c8y-ui-apply context` (the thread as files, the base) are in the apply package, with unit tests, like playbook resolution (D18). The filter job installs the package; the comments that cannot concern the agent end in the job's `if` without a runner.
- **The context job reads with the job token:** the caller grants `issues: read` and `pull-requests: read`, and the context job reads the thread with `github.token`. The App's key reaches only the apply job.
- **Repository skills as a plugin:** Claude Code starts with `--setting-sources user`, which skips the repository's settings and hooks, and also its `.claude/skills` (verified with Claude Code 2.1.323). The workflow copies `.claude/skills/*` and `.c8y-agent/skills/*` into a plugin `repository` and loads it with `--plugin-dir`. Skills are instructions; the tools stay those the workflow allows.
- **Permissions:** `dontAsk` with the shell allowed (D18), plus file tools, subagents, skills, and the two MCP servers; no web fetch or search.
- **Errors before the agent:** a playbook the repository cannot run ends the run in the context job; the apply job posts the error as a `failed` result, with a token that can only comment and label.
- **Time:** the agent's step has the input's time limit, and the job 30 minutes more, so a stopped agent's commits are still bundled and the apply job reports them. An agent job that a newer trigger cancelled while it waited gets no apply job.
- **Untrusted text as quotes:** `issue.md` quotes every body, so a comment cannot pass for another one; `request.md` holds only the words after the command.

Not yet: the egress allowlist. Harden-Runner blocks egress only in its paid tier on private repositories. GitHub's native egress firewall (technical preview, `ubuntu-24.04-firewall`) runs outside the VM, so root in the job cannot disable it, but it reads its policy from the repository that contains the workflow, and the preview does not say which repository counts for a reusable workflow. The first run in a test repository decides between them. Until then, the model key on the agent's runner is exposed to an instruction in an issue; the log, the summary, the artifact, and comments stay channels with an allowlist too, so a spend-limited, rotated key is the control (workflow.md, Limits).

Rejected:

- Installing the packages at a version written into `run.yml`: a release would have to commit the version back, or the workflow would lag one release behind.
- A composite action for the repeated install steps: a reusable workflow cannot call an action from its own repository at its own commit without naming the ref.
- An App token in the context job, as the specification has it: the job token reads the thread as well, and keeps the App's key out of one more job.

Decided on 2026-11-13.

## D20: The workbench follows the UI SDK to 5 and runs Playwright tests through runE2e

The workbench moves from UI SDK 2.3 to 5.0. Its calls (`detectConfig`, `readConfig`, `startDev`, `runE2e`, `GapRecord`, `isExpectedMiss`) kept their signatures. What changed for it:

- **Playwright as the e2e runner** (SDK 2.6, for apps on Web SDK 1025 and later; `c8y-ui create` sets it up). The workbench takes the runner as discovery sees it (`e2e.runner`: the config file's name, else the SDK's `e2eRunner` rule for the e2e root), passes it to `runE2e`, and reads results from its own Playwright reporter (`reporter/playwright.cjs`), in the format of the Cypress reporter, written at the end of the run from each test's last attempt (Playwright retries tests that passed, in a serial group after a failure), so `check`, `prove_regression` and their rules stay one code path. Playwright's exit code is 1 for any number of failures, not a count as Cypress' is: the rule "failures without a failed test" reads it per runner.
- **The reporter through `PW_TEST_REPORTER`.** `runE2e` passes neither reporter arguments nor more CLI arguments to the runner, and a Playwright config cannot be wrapped from outside without moving its `testDir`. Playwright adds the reporter named in `PW_TEST_REPORTER` to the config's reporters (verified in 1.64 and 1.65, the versions the SDK's peer range admits). The variable is not documented: the workbench's test runs the reporter in a real Playwright process, so a Playwright update in this repository that drops it fails CI. A repository on a Playwright without it gets `inconclusive` with "Playwright reported no tests". If that happens, a `reporter` option of `runE2e` in the SDK is the fix.
- **Playwright's config as an absolute path.** `runE2e` starts the runner with `pnpm exec`, which runs it in the nearest directory with a `package.json`: in an e2e root without one, Playwright found no config, ran with its defaults, and the SDK fixture's login failed. The SDK could pass `--config` itself; until then the workbench does.
- **The browser and the binary.** Playwright installs no browser with its package. The workbench runs `pnpm exec playwright install chromium` in the e2e root before its first Playwright run in a process: the repository's Playwright version, so the browser build matches. A proof's worktrees are new e2e roots, so each proof runs it twice; with the browser in Playwright's cache, that is a check, not a download. Cypress downloads its binary in an install script, which pnpm skips unless the repository allows it (the toolkit does not, and its CI runs `cypress install` itself), so a fresh runner had no binary: since 2026-12-03 the workbench runs `pnpm exec cypress install` the same way before the first Cypress run.
- **Run output in the checkout.** `runE2e` copies a run's screenshots and reports into the e2e root (`review-screenshots/`, `test-results/`, `cypress/screenshots/`) after the run. `prove_regression` treats such untracked files as output, like `dist/`, and the pack tells the agent not to commit them.
- **Previews** serve an Angular project with `startDev`'s `project` option (SDK 2.5) in the Angular workspace, instead of adding the workspace's `node_modules/.bin` to the workbench's `PATH`.

Checked on 2026-12-02 against `cumulocity-ui-toolkit` (Web SDK 1024.21): a Cypress `check` and a preview screenshot; and, with a Playwright project added to a local clone, a `check` and a `prove_regression` that found the regression.

Not used yet: frozen runs (`frozen`, a fixed clock for equal screenshots; needs `now` in the world), the selectors file and component drivers, the accessibility scan, and the review lint. They are the repository's tools: the agent uses them when the repository's instructions or skills name them.

Rejected:

- A config file that imports the repository's Playwright config and adds the reporter: Playwright resolves `testDir` and other paths relative to the config file, so the wrapper would have to rewrite them, for every project.
- Waiting for a `reporter` option in the SDK: the workbench would not run Playwright tests until the SDK and the workbench are both released.

Decided on 2026-12-02.

## D21: A run replaces an agent branch whose pull requests are all closed or merged

A run used to continue `agent/<number>-<playbook>` whenever the branch existed. GitHub's "Automatically delete head branches" deletes a branch only when its pull request is merged, so after a reviewer closed an agent pull request, the next run on the issue continued the rejected commits and opened a new pull request with them. A merged branch that stayed (the setting off) did the same. Continuing such a branch also runs its `package.json` scripts on the agent's runner.

- **The context job decides:** a branch is stale when none of its pull requests (the newest 100) is open and it is still at the head commit of a closed or merged one. The run then starts from the default branch, and the step output `stale` names the branch's head. Any other branch is continued: one with an open pull request (a rework round), one with no pull request, or one that moved after its pull request closed (an apply job that pushed and then failed to open the next pull request, or a person's commits). This relies on GitHub not updating a closed pull request's head when its branch moves, which is not verified yet: a first run on a test repository checks it.
- **The apply job replaces it:** `check` accepts the branch at that stale head, requires the base on the default branch, and reports `replaces`. `apply` pushes with `--force-with-lease=<branch>:<stale head>`, so a branch that moved since the check's checkout is not overwritten; a branch deleted meanwhile is created without force. It rejects the result when a pull request from the branch is open again when it looks; a reopen in the seconds between that look and the push ends in a failed write instead. The stale head comes from the workflow (D16), never from the agent's files.
- **A ruleset that blocks force pushes on `agent/*`** makes the replacement fail with a status comment. Deleting the branch by hand lets the next run through.

Rejected:

- Deleting stale branches by hand only: the review on onboarding asked for it, but it depends on someone remembering, and a forgotten branch brings rejected commits back.
- Deleting the branch through the API before the push: two writes instead of one, and the deletion is not conditional on the branch's head.
- Rejecting a run on a stale branch: the issue could not be worked on again until someone deletes the branch.

Decided on 2026-12-02.

## D8: A prepare job pulls the world from a tenant; the agent gets it sealed, never the credentials

Repositories whose world is not committed (the toolkit pulls its world from a dev tenant at the start of each e2e job) need it pulled for each run. The credentials must not reach the agent's runner: the agent controls it, and an instruction in an issue could send them out.

- **The repository's own command** pulls the world: `world.pull.command` in `.c8y-agent/config.yml` on the default branch, run at the repository root. It writes the world file the profile names. The workflow does not know the repository's roots, limits, or filters.
- **A prepare job** runs the command in the GitHub environment `world.pull.environment` names, on the default branch's head, before the agent job. Only the pull step gets the credentials: the environment secrets `C8Y_UI_AGENT_HOST`, `C8Y_UI_AGENT_TENANT`, `C8Y_UI_AGENT_USER`, `C8Y_UI_AGENT_PASSWORD`, `C8Y_UI_AGENT_TOKEN`, mapped to go-c8y-cli's names. Fixed names, not a list in the config: a reusable workflow reads a secret only by a name written into it, and passing `toJSON(secrets)` would also hand the command the App's key. Names of their own, not go-c8y-cli's: a caller with `secrets: inherit` would otherwise fill a missing environment secret with the repository's CI credentials. Secrets only: variables appear unmasked in the public log.
- **go-c8y-cli** comes as a pinned release, checked against its checksum, not through its setup action: the action restores the binary from an Actions cache, and the agent job can write the default branch's caches, so a poisoned binary would run with the credentials.
- **Sealed:** the world reaches the agent job as an artifact, which anyone can download from a public repository. It is gzipped and encrypted with AES-256-GCM, with a key derived (HKDF) from `ANTHROPIC_API_KEY`, the repository, and the run's id: both jobs have that secret, and the public does not. The agent job opens it outside the checkout and gives it to the workbench with `--world`, which the `profile` command now honors as well.
- **Not committed:** the apply job's check rejects commits that add the world's path or its content (rule `world`), with the path and the blob id from the prepare job. A changed copy passes; the pack tells the agent not to copy the world.
- **Errors:** an invalid `world.pull` ends the run in the context job like a playbook error; a failed pull skips the agent job, and the apply job reports it with a token that cannot push.

The agent still sees the tenant's data in the world, and sends what it reads to the model. The repository decides what its pull keeps. Whoever has the model key can open the run's sealed world while the artifact lasts (one day), so a leaked model key is rotated for this reason too.

**Passed by name (2026-12-03):** the first run in the toolkit got empty credentials. GitHub hands a reusable workflow an environment secret only under a name the caller passes by name or with `secrets: inherit`; any other name resolves to an empty string without an error. So `run.yml` declares the five names under `workflow_call.secrets`, optional, and the caller passes them by name, although its own workflow has no value for them: the environment's value replaces the passed one in the prepare job. A repository or organization secret of the same name fills a name the environment lacks; the names are the agent's own, so that is a choice the repository makes, not its CI credentials. Not `secrets: inherit`: it would give the run every secret of the repository. The error of the credentials check names this case.

Rejected:

- Pulling in the agent job before the agent starts: the credentials would be on the agent's runner, in the runner's memory, for the whole job.
- Committing a world to the repository: the toolkit is public, and a pulled world is tenant data. A synthetic world would need upkeep that the repository's tests do not have today.
- A random key passed as a job output: the dependent job's log prints a step's environment, and a masked output is dropped.
- A list of secret names in `world.pull`: see above.

Decided on 2026-12-03.

## D22: A command on the agent's pull request starts a rework round, which the agent acknowledges and answers

A reviewer requested changes on cumulocity-ui-toolkit#150, and a maintainer wrote `@c8y-ui-agent fix check the comment from @reviewer` in its conversation. `route` skipped every command on a pull request, the filter job has no token to say so, and the run ended green with nothing on GitHub. Asking for changes meant copying the review into the issue.

- **Triggers:** `@c8y-ui-agent` in the pull request's conversation (`issue_comment`), in a review's body (`pull_request_review` submitted), or on a line (`pull_request_review_comment` created), by an owner, member, or collaborator. A review without the handle starts nothing: a reviewer can comment in several passes and start one run, and a run costs up to an hour and the budget. A submitted review fires one event for its body and one per line comment; two runs on the same base would end with the second rejected after its hour, so `target` lets one command per review through: the body's, else the first line comment's.
- **The branch decides:** the pull request's branch `agent/<issue>-<playbook>` names the issue and the playbook, so every word after the handle is the request. The filter job cannot see the branch of an `issue_comment` on a pull request, so the context job reads it (`c8y-ui-apply target`) with the job token. A closed pull request, one from another branch, and one from a fork are refused with the reason. The run is then the rework round that D21 already continues: same branch, base, concurrency group, checks, and proof.
- **Ids above 2^31:** review comment ids on github.com passed GraphQL's 32-bit `Int`, so the threads are read with `fullDatabaseId`, not `databaseId`.
- **The agent reads the review:** whenever the agent branch has an open pull request, also when the run started on the issue, the context job writes `pull-request.md`: the body, the review threads with their resolved and outdated state, the reviews, and the conversation, every body quoted. The threads come from GraphQL, because REST has no resolved state; unresolved ones come first, and resolved ones go first when the file is too long. The run prompt has the agent check each point against the code before acting on it, and leave points about the pull request itself (superseded, wrong approach) to the maintainers.
- **Acknowledgment:** an acknowledge job reacts with 👀 to the command within about a minute, or comments the reason a pull request is refused, or that the context job failed. It mints an App token with issues and pull requests, not contents, so the App's key reaches two jobs now, not only the apply job (amends D19). It checks out nothing and runs only `c8y-ui-apply`. GraphQL `addReaction`, because REST has no reactions on reviews.
- **Answers:** the status comment goes to the pull request the command came from (`--report`); labels stay on the issue. `result.json` gets `replies`, answers by review comment id, which the apply job posts only in threads of the agent branch's open pull request, after it pushed. A reply that fails or names another comment is listed in the status comment and does not fail the run.

Known limits: GitHub runs no workflow for review events on a pull request with a merge conflict, and runs them with the caller's workflow file of the merge commit, so the caller must have the two triggers on the default branch and the pull request must merge cleanly; a command in the conversation always works. A run that a newer command replaced while it waited keeps its 👀 without a status comment.

Rejected:

- Every review that requests changes starts a run: a review in several passes would start several, and nobody chose to spend the budget.
- Resolving the pull request in the filter job: it has no token, by design, and `issue_comment` carries no branch.
- A "working" status comment at the start instead of a reaction: the status comment is edited in place, so it would overwrite the last run's result while the next one runs, and a run that a newer trigger replaced would say "working" for good.
- Rejecting the result when a reply names an unknown comment: the code change is fine, and a lost reply is listed in the status comment.

Decided on 2026-12-04.

## D23: The agent knows its deadline, a stopped run says why, and each playbook keeps its status comment

On cumulocity-ui-toolkit#130, a `fix` run was asked to fix accessibility in 13 packages in one pull request. The agent worked on the first package for 60 minutes; the step's time limit stopped it during a Cypress run, with 8 changed files uncommitted and no `result.json`. The apply job rejected the run with "the run wrote no result.json", replaced the `triage` answer in the status comment with that line, and added `agent:failed` next to the triage's `agent:done`. Nothing said that time ran out, and the uncommitted work was not in the artifact.

- **Deadline:** the task names it, and the pack's clock hook (PostToolUse) adds the minutes left to the agent's context from 20 minutes before it. `run.md` asks the agent to plan for it, to do a part of a large task well instead of all of it halfway, and near the deadline to commit what is done and write a draft result with what is left.
- **The workflow stops the agent itself:** `timeout` a minute before the step's limit, so the step records exit code 124; a step timeout of GitHub Actions leaves no exit code. The agent job passes the exit code, the run time, and the subtype of Claude Code's result event to the apply job, whose message names the time limit, the budget, the turn limit, a kill, or the exit code. 137 counts as the time limit only when the agent ran until it: the out-of-memory killer sends the same signal. These come from the runner the agent controls, so they choose a message only, from values `c8y-ui-apply` expects.
- **Unfinished work is kept:** without `result.json`, `c8y-ui-apply bundle --wip` commits the changes to tracked files as `wip: …`, so the artifact holds them, unless the run has the 50 commits a bundle may hold. It is never pushed: a run without `result.json` is rejected. Untracked files stay out, because they are mostly build and test output.
- **One status comment per playbook:** the marker names the playbook (`<!-- c8y-ui-agent:status:fix -->`). A later run of the same playbook edits its comment; another playbook's answer stays. Comments with the old marker are left alone.
- **`agent:done` and `agent:failed` exclude each other:** the last run's stays. Before, labels added up, and a failed run left `agent:done` of an earlier one.
- **A command whose agent never started is not a run:** an unknown or switched-off playbook, an invalid `world.pull`, or a failed world pull reports in one comment of its own (`<!-- c8y-ui-agent:not-started -->`) and changes no state labels. Per playbook, `@c8y-ui-agent please` would add a comment per word and replace `agent:done` with `agent:failed`.

Rejected:

- Splitting a large task into several runs automatically: which split fits is the maintainer's decision, and the agent cannot start runs (D16).
- Committing untracked files too: build output and screenshots would bloat the artifact, and the agent stages files by name for the same reason.
- A status comment per run: a comment per retry floods the thread; the run's link is in the comment.
- Clearing every state label on a failed run: `agent:needs-info` and `agent:not-runtime-verified` can still be true after a failed rework round.

Decided on 2026-12-04.

## D24: A pull request starts with the agent's e2e runs, and one that did not pass them is a draft

On cumulocity-ui-toolkit#157 (c8y-ui-agent#35), one rework round committed 8 tests that had never run, because `check` could not serve the app; the next one reported "Fixed" after two passing runs of one app on the agent's runner, did not run the second app of the pull request again, and CI failed in both. Each time the pull request body said what had and had not run, in the Evidence section of a body of 10,000 characters. A reader takes the first line, "Fixed", and the pull request is where the state of a change is read, not the issue.

- **A run before the result:** `run.md` asks for an e2e run of every app the pull request changes, on the head commit and with every spec of the app: the apps of earlier rounds too, and with the repository's own e2e command when `check` cannot run for a reason of the tooling. A test is committed only after it ran. A test with different outcomes between runs is a failure, not a known limit.
- **A field, not prose:** `result.json` gets `e2e`: one entry per app with `passed`, `failed`, or `not-run` and one line of detail. The agent states the outcome once, in a form that code can place.
- **The apply job writes the block:** the entries become a GitHub alert with a table, as the first lines of the pull request body and of the status comment. Its place, order, wording, and colors are the same in every run, also when everything passed, so a reader learns to look there and a missing block is noticed. The agent writes no block of its own.
- **Missing is a state:** when the playbook's evidence is `observed` or `regression` and the result has no `e2e`, the block says "not reported". The level comes from the workflow (`--playbook-evidence`), as the playbook's result does (D16). A playbook with `static` evidence has no e2e run to name and gets no block without entries.
- **Draft and label:** a new pull request opens as a draft unless every app passed, whatever the result asks for. The pull request gets `agent:e2e-failed` or `agent:e2e-not-run`, so its list entry shows the state; a later run that passes removes it. An open pull request keeps its draft state, as before: a run never changes it.
- **Not CI:** the block names the commit and says that the runs are the agent's own. The prompt forbids "fixed" and "passing" in the summary while an app is not `passed`, and any claim about CI.

The entries are the agent's statement: it controls its runner, so the apply job cannot check them. They only restrict (a draft, a label), so a false `failed` costs a click and a false `passed` is caught by CI, as before. The gain is against oversight, not against a hostile run.

Rejected:

- A rule for the first line of the agent's text only: the form drifts from run to run, and nothing notices a missing line.
- Rejecting a result whose e2e tests did not pass, so that nothing is pushed: the commits and the report of why the run stopped would be lost, and a draft that says "failed" is the more useful state.
- Requiring `e2e` in every pull request result: a playbook without runtime evidence, such as one that changes documentation, would have to report runs it does not need.
- A check run or commit status on the head commit: the natural place on a pull request, but the App has no Checks or Commit statuses permission (github-app.md). It can follow when the workbench records its runs.
- Turning an open, ready pull request back into a draft: the maintainer marked it ready, and a run never changes the draft state of an open pull request ([usage.md](usage.md#ask-for-changes)).

Not yet: the workbench does not record its `check` and `prove_regression` runs for the apply job (c8y-ui-agent#23, finding 6). With that record, the apply job can compare the entries with what ran.

Decided on 2026-12-08.
