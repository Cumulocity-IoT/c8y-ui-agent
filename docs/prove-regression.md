# prove_regression

`prove_regression` decides whether e2e tests (Cypress or Playwright) prove a change. It is the evidence level `regression` of the design: a repository test that fails on the base commit and passes with the change. A change to the tests only gets a repair proof instead ([Repair](#repair)): the suite was broken on the base and works with the change. Implementation: [`packages/workbench/src/regression.ts`](../packages/workbench/src/regression.ts) (runs) and [`evaluate.ts`](../packages/workbench/src/evaluate.ts) (rules).

## Runs

1. **Base and change.** The base is the commit without the change: the `base` argument, by default the merge base of `HEAD` and `origin/HEAD` (then `origin/main`, `origin/master`). The change is the working tree: `HEAD` plus uncommitted and untracked files.
2. **Test files and product files.** Every file that differs between the base and the working tree is a test file if it is under the e2e root (`--e2e-root`), otherwise a product file. With the e2e root at the repository root, test files are `cypress/` and `playwright/` folders, `*.cy.*` specs, `cypress.config.*`, `playwright*.config.*`, `cypress.env.json`, and the configured config file (`--e2e-config`). Untracked files under `dist/` or `.angular/` are build output (a preview writes them), and those under `test-results*/`, `playwright-report*/`, `review-screenshots/`, and `cypress/{screenshots,videos,downloads}/` are e2e output (the UI SDK copies a run's screenshots and reports into the e2e root); they count as neither.
3. **No product change: a repair proof.** If every changed file is a test file, both sides would run the same product code, so a test that fails on one side only proves nothing about the product. The proof becomes a repair proof (`proof: "repair"`, see [Repair](#repair)); otherwise `proof` is `regression`.
4. **Two checkouts, built the same way.** Two git worktrees of the base commit outside the repository (git hooks off): the base with the change's test files copied in (for a repair, none: the base keeps its own tests), the change with all changed files. Each gets a fresh install (`pnpm install --frozen-lockfile --prefer-offline`, or `npm ci`). Files that git ignores (`cypress.env.json`, `.env`, local fixtures) reach neither side, so they cannot make a test fail on one side only. The repository's checkout is not modified.
5. **Specs.** The `specs` argument, by default the changed spec files: `*.cy.*` for Cypress, `*.spec.*` and `*.test.*` for Playwright (`e2e.runner`, [discovery.md](discovery.md)). Cypress runs only specs that match the `specPattern` of its config, Playwright only those under its `testDir` that match `testMatch`, so a new spec may need a config change, which is a test file too.
6. **Three runs** on the emulated tenant of the Cumulocity UI SDK (`runE2e`, `ng serve`), each with its own ports: the base and the first change run at the same time, then a second change run. The second change run is skipped when the first round decides: a run did not complete, or no test failed on the base in its own body (for a repair: the base built and has no failure of any kind).
7. **Results.** A reporter records each test: passed, failed in its body, failed in a hook, pending, or skipped, and the attempts. Cypress: `reporter/index.cjs`, set with `CYPRESS_REPORTER`, which overrides the reporter of the repository's Cypress config. Playwright: `reporter/playwright.cjs`, set with `PW_TEST_REPORTER`, which Playwright adds to the config's reporters (D20); a failure in a fixture's setup or teardown counts as a hook failure (`before each (<fixture>)`), unless the test's body failed first, and tests that did not run (a failed `beforeAll` in serial mode, a stopped run) as skipped. Each test's last attempt counts: Playwright retries a serial group after a failure, also the tests that passed. The emulator's gap report lists the requests it could not answer as a tenant would, with the tests that sent them when the specs report tests (see the rules).
8. **Playwright specifics.** The workbench passes Playwright's config as an absolute path (the root's `playwright.config.*` when none is configured), because `pnpm exec` starts the runner in the nearest directory with a `package.json`. Before its first Playwright run in an e2e root, it installs the repository's Playwright Chromium (`pnpm exec playwright install chromium`); each proof's worktrees are new roots, and the install is a check once the browser is in Playwright's cache. Specs are passed to Playwright as their absolute paths below the e2e root.

One proof runs at a time per workbench. Cancelling it (MCP cancellation, SIGINT, SIGTERM, or the client disconnecting) stops the dev servers and the runner, deregisters both worktrees at once (rename, `git worktree prune`) and deletes their files in a detached process, so that cleanup survives a client that kills the server seconds after disconnecting. The delete covers the temp directory under both names, in case a step that was still running recreated it, and starts before the prune. Setup steps that cannot be cancelled check for cancellation between them. Each proof writes its process id into its temp directory; a later proof removes the worktrees of proofs whose process is gone, and discarded temp directories whose delete never started.

## Verdict

| Verdict | Meaning |
|---|---|
| `regression` | The tests fail on the base in their own body, pass in both change runs on the first attempt, and the emulator answered every request of the runs (no unexpected gap). |
| `repair` | Only for a change to the tests only: the base's own tests fail, the change's pass in both change runs on the first attempt without losing a test of the base, and no unexpected gap ([Repair](#repair)). |
| `observed` | The same outcomes, but the emulator could not answer a request in one of the runs (an unexpected gap), so the gap may explain them. The change is observed, not proven. |
| `not-proven` | The tests do not show the change: see `reasons`. |
| `inconclusive` | A run did not complete: a side does not build, installation failed, or the runner reported no tests. |

Rules, each with a reason in the result:

- A test proves the change only if it **fails on the base in its own body** and **passes in every change run on the first attempt**. A failure in any hook, including the test's own `beforeEach` and `afterEach` (Cypress reports them as hook failures) and Playwright fixtures, proves nothing, nor does a test that a failed hook skipped.
- A test that **passes on the base** proves nothing.
- **Every test of the specs must pass in every change run.** A test that fails in one change run and passes in the other, or passes only on a retry, is flaky.
- **Every spec must report tests in every change run**, and the runner's exit code must be explained by failed tests: Cypress' (its count of failures) must not exceed them, and Playwright's (1 for any failure) must be 0 without one. A spec that does not load reports no tests but counts as a failure.
- With `tests`, **every named test** must prove the change; without, at least one test of the specs must.
- **Every unexpected gap** of the base run or a change run gives `observed`. A proof runs only the tested specs, so their tests, hooks and app start sent every request of the runs. The gap report lists the tests that sent each gap (`gaps[].tests`) when the Cypress support file imports `@cumulocity-iot/ui-sdk/cypress` from SDK 2.3 and `Cypress.env('C8Y_MOCK_URL')` is set, or the Playwright specs use the fixtures of `@cumulocity-iot/ui-sdk/playwright`; the list helps find the cause and does not change the verdict.
- **Expected gaps** (`expected: true`: requests a fresh tenant answers with 404 too) are ignored.

## Repair

A change that touches only test files (a broken spec, support file, runner config, or script that starts the runner) cannot prove a product fix: both sides run the same product code. What it can show is that the suite was broken and works again. Implementation: `evaluateRepair()` in [`evaluate.ts`](../packages/workbench/src/evaluate.ts).

- **Base:** the base commit with its own tests, not the change's: otherwise the change would be compared with itself. It runs the specs of the proof that exist on the base; when none does (only new specs), the verdict is `not-proven` without a run. A new spec has nothing to repair.
- **Change:** the working tree, twice, as for `regression`.
- **Specs:** the changed specs. When only support, config, or script files changed, name the specs that show the repair (`specs`); without changed specs and without `specs`, the proof stops with an error, as for `regression`.

Rules, each with a reason in the result:

- **Both sides build**, and every change run completes; otherwise `inconclusive`. A base run that fails in another way (the runner crashed, reported no tests) is a base failure, not `inconclusive`: a broken setup is what a repair fixes.
- **The base fails** (`baseFailures` lists how): a failed test, in its body or in a hook (unlike `regression`); a spec without results (it did not load, or the run ended before it); failures the runner counted without a failed test; or a run that ended without results. Without any: `not-proven`, nothing to repair.
- **Every test of the specs passes in every change run** on the first attempt, every spec reports tests, and the runner's exit code is explained, as for `regression`.
- **No coverage lost:** every test the base reported runs in every change run, and a test that ran on the base (passed or failed) is not pending or skipped on the change. A renamed test counts as removed, and the reason says so. No change run has more pending or skipped tests than the base.
- With `tests`, **every named test** must run and pass on the change.
- **Every unexpected gap** gives `observed`, and expected gaps are ignored, as for `regression`.

`proving` lists the tests that failed on the base and pass on the change; a repair of a spec that did not load has none, and `baseFailures` names it instead.

## What the runs do not load

`unexercised` lists the changed test files that a run of the specs does not load, for both proofs: no spec, runner config (the app's configured config, else `cypress.config.*` or `playwright.config.*` in the e2e root), or Cypress support file (the config's `supportFile`, else `cypress/support/e2e.*` and `component.*`) imports them, following relative imports. A script that starts the runner, such as a repository's own `e2e` script, is the typical case: the workbench runs the specs through the UI SDK's `runE2e`, never through the repository's scripts, so the proof says nothing about it. The scan follows relative imports only: a file reached only through a path alias or a package is listed although it ran.

## Test names

Tests are named `<spec> › <suite> › … › <test>`, with the spec relative to the e2e root, as the gap report names Cypress tests: `cypress/e2e/favorites-manager-plugin.cy.ts › Favorites Manager › shows the empty state`. For Playwright, the suites are the `describe` blocks; the gap report names the spec relative to the config's `testDir` instead.

## Limits

- Build failures are recognized from the dev server's output (`Failed to compile`, `Application bundle generation failed`, `✘ [ERROR]`, `ERROR in`) until the app is served. An unrecognized failure ends after the SDK's 5-minute wait for the app.
- The lockfile at the repository root is a product file. A change to the e2e root's dependencies (`test/package.json`) therefore fails the base's frozen install: `inconclusive`.
- A repository whose `setupNodeEvents` sets its own reporter overrides `CYPRESS_REPORTER`: Cypress reports no tests to the workbench, and the verdict is `inconclusive`.
- `PW_TEST_REPORTER` is not documented by Playwright (D20). If a Playwright version drops it, Playwright reports no tests to the workbench: `inconclusive`.
- Playwright runs only the Chromium the workbench installs; a config whose projects use Firefox or WebKit needs those browsers installed beforehand. With several projects, a test that runs in each is reported once per project under the same name.
- Both sides use the same world file and the change's context path. A change to either is not part of the comparison.
- Files that git ignores are missing on both sides, for the build too: a test that needs a local `cypress.env.json` fails on both sides, and an app that needs an ignored generated file does not build (`inconclusive`).
- "No product change" means no changed file outside the tests. A change that only touches files the build does not use (a README, untracked junk that is not ignored) runs the same code on both sides; such a proof only passes if a test fails on the base by chance, which the second change run makes unlikely but does not rule out.
- Submodules are not supported: a changed submodule gives `inconclusive`.

## Security

The workbench runs the repository's code: installs (with their lifecycle scripts), the dev server, and the e2e runner. Child processes inherit the workbench's environment. Run it only where that code may run, as the agent's own shell commands do: in the agent job, which holds no write credentials (D2).
